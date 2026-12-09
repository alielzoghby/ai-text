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

/**
 * POST generateContent and return the concatenated answer text.
 * Errors carry messages the error middleware maps to status codes.
 */
const generate = async (model, body) => {
  if (!API_KEY) {
    throw new Error('GEMINI_API_KEY is not set in environment variables');
  }

  const url = `${BASE_URL}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(API_KEY)}`;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  } catch (error) {
    throw new Error('Gemini service is temporarily unavailable. Please try again later.');
  }

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const status = response.status;
    const detail = data?.error?.message || `Gemini API error: ${status}`;
    if (status === 401 || status === 403 || /api key/i.test(detail)) {
      throw new Error('Gemini API key is invalid or missing');
    }
    if (status === 429) {
      throw new Error('Gemini API rate limit exceeded. Please try again later.');
    }
    if (status >= 500) {
      throw new Error('Gemini service is temporarily unavailable. Please try again later.');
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

  /**
   * Generate text completion using the Gemini API
   * @param {Object} options - Completion options
   * @param {string} options.systemMessage - System instruction
   * @param {string} options.userMessage - User message/text
   * @param {number} options.maxTokens - Maximum output tokens
   * @returns {Promise<string>} - Generated text
   */
  async generateCompletion({ systemMessage, userMessage, maxTokens = 1000 }) {
    return generate(MODEL, {
      systemInstruction: { parts: [{ text: systemMessage }] },
      contents: [{ role: 'user', parts: [{ text: userMessage }] }],
      generationConfig: { maxOutputTokens: maxTokens, ...thinkingConfig() }
    });
  },

  /**
   * Read the text in a screenshot (any language) and translate it.
   * @param {Object} options
   * @param {string} options.imageBase64 - PNG/JPEG bytes, base64
   * @param {string} options.mimeType - image/png | image/jpeg | image/webp
   * @param {string} options.targetLanguage - e.g. "Arabic"
   * @returns {Promise<{blocks: Array<{box_2d: number[], text: string, translation: string}>, full_translation: string}>}
   *   box_2d is [ymin, xmin, ymax, xmax] normalized to 0-1000.
   */
  async translateImage({ imageBase64, mimeType, targetLanguage }) {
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

    const raw = await generate(VISION_MODEL, {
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
    });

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
      full_translation: String(parsed.full_translation || '').trim()
    };
  }
};

export default gemini;
