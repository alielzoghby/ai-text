import dotenv from 'dotenv';

dotenv.config();

const API_KEY = process.env.GEMINI_API_KEY;
// gemini-3.5-flash-lite: stable, has a free tier, built for translation / simple text work.
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const VISION_MODEL = process.env.GEMINI_VISION_MODEL || MODEL;
const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

// Rewriting / translating needs little reasoning; keep thinking near-off for speed and tokens.
const thinkingConfig = () =>
  process.env.GEMINI_THINKING_LEVEL === 'default'
    ? {}
    : { thinkingConfig: { thinkingLevel: process.env.GEMINI_THINKING_LEVEL || 'MINIMAL' } };

// Models tried, in order, when the previous one is overloaded / rate limited / timing out.
// Comma-separated, e.g. GEMINI_FALLBACK_MODELS=gemini-3.5-flash. Each model has its own free-tier quota.
const FALLBACK_MODELS = (process.env.GEMINI_FALLBACK_MODELS || '')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);

const unique = (list) => [...new Set(list.filter(Boolean))];
// Models a client may pick per request (tray "Text model" / "Image model" menus).
// Default: the configured models plus their fallbacks, so nobody can spend the key on other models.
const ALLOWED_MODELS = unique([
  ...(process.env.GEMINI_ALLOWED_MODELS || '').split(',').map((m) => m.trim()),
  MODEL,
  VISION_MODEL,
  ...FALLBACK_MODELS
]);

const num = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
// Attempts per model on a transient error (503 overloaded, 500, 429, timeout, network).
const ATTEMPTS_PER_MODEL = num(process.env.GEMINI_ATTEMPTS_PER_MODEL, 2);
// Whole request budget across retries and fallbacks; keep it under the host's function timeout.
const TOTAL_BUDGET_MS = num(process.env.GEMINI_TOTAL_BUDGET_MS, 55000);
// One call that runs longer than this is cut and retried (a stuck call rarely recovers).
const TEXT_TIMEOUT_MS = num(process.env.GEMINI_TEXT_TIMEOUT_MS, 15000);
const IMAGE_TIMEOUT_MS = num(process.env.GEMINI_IMAGE_TIMEOUT_MS, 40000);

const UNAVAILABLE = 'Gemini service is temporarily unavailable. Please try again later.';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** An error that another attempt (or another model) may get past. */
const transient = (message, retryAfterMs) =>
  Object.assign(new Error(message), { transient: true, retryAfterMs });

/** Gemini puts the suggested wait in error.details[].retryDelay ("12s"). */
const retryDelayMs = (data) => {
  const delay = (data?.error?.details || []).find((d) => d?.retryDelay)?.retryDelay;
  const seconds = parseFloat(delay);
  return Number.isFinite(seconds) ? seconds * 1000 : undefined;
};

/**
 * One generateContent call, aborted after timeoutMs.
 * Returns the concatenated answer text.
 */
const generateOnce = async (model, body, timeoutMs) => {
  const url = `${BASE_URL}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(API_KEY)}`;
  let response;
  let data;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    data = await response.json().catch(() => ({}));
  } catch (error) {
    // Network failure or our own timeout.
    throw transient(UNAVAILABLE);
  }

  if (!response.ok) {
    const status = response.status;
    const detail = data?.error?.message || `Gemini API error: ${status}`;
    if (status === 401 || status === 403 || /api key/i.test(detail)) {
      throw new Error('Gemini API key is invalid or missing');
    }
    if (status === 429) {
      throw transient('Gemini API rate limit exceeded. Please try again later.', retryDelayMs(data));
    }
    if (status >= 500) {
      throw transient(UNAVAILABLE);
    }
    throw new Error(detail);
  }

  const candidate = data?.candidates?.[0];
  const text = (candidate?.content?.parts || [])
    .filter((part) => typeof part.text === 'string' && !part.thought)
    .map((part) => part.text)
    .join('')
    .trim();

  if (!text) {
    const reason = candidate?.finishReason || data?.promptFeedback?.blockReason || 'unknown';
    throw new Error(`No response received from Gemini API (reason: ${reason})`);
  }
  return text;
};

/**
 * generateContent with retries and model fallback.
 * Transient errors are retried with backoff, then the next model in the chain is tried,
 * all within TOTAL_BUDGET_MS. Errors carry messages the error middleware maps to status codes.
 * Resolves to { text, model } where model is the one that actually answered.
 * @param {string} model - preferred model; the configured default and FALLBACK_MODELS follow it
 * @param {string} defaultModel - the configured model for this kind of request
 * @param {Object} body - generateContent request body
 * @param {number} attemptTimeoutMs - max time for a single call
 */
const generate = async (model, body, attemptTimeoutMs, defaultModel = model) => {
  if (!API_KEY) {
    throw new Error('GEMINI_API_KEY is not set in environment variables');
  }

  const models = unique([model, defaultModel, ...FALLBACK_MODELS]);
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  let lastError;

  for (const current of models) {
    for (let attempt = 1; attempt <= ATTEMPTS_PER_MODEL; attempt++) {
      const left = deadline - Date.now();
      if (left < 1000) throw lastError || transient(UNAVAILABLE);
      try {
        const text = await generateOnce(current, body, Math.min(attemptTimeoutMs, left));
        return { text, model: current };
      } catch (error) {
        if (!error.transient) throw error;
        lastError = error;
        console.warn(`Gemini ${current} attempt ${attempt} failed: ${error.message}`);
        if (attempt === ATTEMPTS_PER_MODEL) break; // move on to the next model now
        // Backoff with jitter: ~0.6s, ~1.2s ... or what Gemini asked for (capped).
        const wait = Math.min(error.retryAfterMs ?? 600 * 2 ** (attempt - 1) + Math.random() * 400, 5000);
        if (Date.now() + wait >= deadline) break;
        await sleep(wait);
      }
    }
  }
  throw lastError;
};

const TRANSLATE_IMAGE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    blocks: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          box_2d: { type: 'ARRAY', items: { type: 'INTEGER' } },
          line_count: { type: 'INTEGER' },
          text: { type: 'STRING' },
          translation: { type: 'STRING' }
        },
        required: ['box_2d', 'line_count', 'text', 'translation']
      }
    },
    full_translation: { type: 'STRING' }
  },
  required: ['blocks', 'full_translation']
};

/**
 * Google Gemini API client wrapper (REST generateContent)
 */
const gemini = {
  isConfigured: () => Boolean(API_KEY),

  /** What the server runs on, for clients to show and pick from. */
  models: () => ({
    text: MODEL,
    image: VISION_MODEL,
    fallbacks: FALLBACK_MODELS,
    allowed: ALLOWED_MODELS
  }),

  isAllowedModel: (model) => ALLOWED_MODELS.includes(model),

  /**
   * Generate text completion using the Gemini API
   * @param {Object} options - Completion options
   * @param {string} options.systemMessage - System instruction
   * @param {string} options.userMessage - User message/text
   * @param {number} options.maxTokens - Maximum output tokens
   * @param {string} [options.model] - one of the allowed models; default GEMINI_MODEL
   * @returns {Promise<{text: string, model: string}>} - Generated text and the model that answered
   */
  async generateCompletion({ systemMessage, userMessage, maxTokens = 1000, model }) {
    return generate(model || MODEL, {
      systemInstruction: { parts: [{ text: systemMessage }] },
      contents: [{ role: 'user', parts: [{ text: userMessage }] }],
      generationConfig: { maxOutputTokens: maxTokens, ...thinkingConfig() }
    }, TEXT_TIMEOUT_MS, MODEL);
  },

  /**
   * Read the text in a screenshot (any language) and translate it.
   * @param {Object} options
   * @param {string} options.imageBase64 - PNG/JPEG bytes, base64
   * @param {string} options.mimeType - image/png | image/jpeg | image/webp
   * @param {string} options.targetLanguage - e.g. "Arabic"
   * @param {string} [options.model] - one of the allowed models; default GEMINI_VISION_MODEL
   * @returns {Promise<{blocks: Array<{box_2d: number[], text: string, translation: string}>, full_translation: string, model: string}>}
   *   box_2d is [ymin, xmin, ymax, xmax] normalized to 0-1000.
   */
  async translateImage({ imageBase64, mimeType, targetLanguage, model }) {
    const prompt = [
      `Read all the text in this screenshot and translate it into ${targetLanguage}.`,
      'Return one block per paragraph, chat message or UI label, in reading order: when a sentence wraps',
      'onto several lines, those lines are ONE block, translated as one sentence. Never split a sentence across blocks.',
      'For each block give box_2d = [ymin, xmin, ymax, xmax] tightly around all of its lines, normalized to 0-1000,',
      'line_count = how many visual lines the original block has,',
      'the original text, and its translation. Keep names, numbers, code, URLs and common technical terms',
      '(e.g. staging, build, PR, pipeline) unchanged.',
      `If text is already in ${targetLanguage}, copy it as the translation.`,
      `full_translation is the whole text translated as natural flowing ${targetLanguage} prose, with line breaks between paragraphs.`,
      'If there is no text, return an empty blocks array and an empty full_translation.'
    ].join(' ');

    const { text: raw, model: usedModel } = await generate(model || VISION_MODEL, {
      contents: [{
        role: 'user',
        parts: [{ inlineData: { mimeType, data: imageBase64 } }, { text: prompt }]
      }],
      generationConfig: {
        maxOutputTokens: 8192,
        responseMimeType: 'application/json',
        responseSchema: TRANSLATE_IMAGE_SCHEMA,
        ...thinkingConfig()
      }
    }, IMAGE_TIMEOUT_MS, VISION_MODEL);

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error('Gemini returned an unreadable translation. Please try again.');
    }

    const blocks = (Array.isArray(parsed.blocks) ? parsed.blocks : [])
      .filter((b) => Array.isArray(b.box_2d) && b.box_2d.length === 4 && typeof b.translation === 'string')
      .map((b) => ({
        box_2d: b.box_2d.map((n) => Math.max(0, Math.min(1000, Math.round(Number(n) || 0)))),
        line_count: Math.max(1, Math.min(50, Math.round(Number(b.line_count) || 1))),
        text: String(b.text || ''),
        translation: b.translation.trim()
      }))
      .filter((b) => b.translation && b.box_2d[2] > b.box_2d[0] && b.box_2d[3] > b.box_2d[1]);

    return {
      blocks,
      full_translation: String(parsed.full_translation || '').trim(),
      model: usedModel
    };
  }
};

export default gemini;
