import express from 'express';
import textService from '../services/text.service.js';
import gemini from '../config/gemini.config.js';

const router = express.Router();

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

/** Optional per-request model: must be one the server allows. Returns an error message or null. */
const checkModel = (model) => {
  if (model === undefined || model === null || model === '') return null;
  if (typeof model !== 'string' || !gemini.isAllowedModel(model)) {
    return `model must be one of: ${gemini.models().allowed.join(', ')}`;
  }
  return null;
};

const LANGUAGE = /^[\p{L} ()-]{2,40}$/u;
const MAX_KEEP_WORDS = 100;
const MAX_KEEP_WORD_LENGTH = 60;
const MAX_INSTRUCTION_LENGTH = 500;

/** keep: the client's glossary, words the model must not change. Returns [error, words]. */
const checkKeep = (keep) => {
  if (keep === undefined || keep === null) return [null, []];
  const ok = Array.isArray(keep) && keep.length <= MAX_KEEP_WORDS &&
    keep.every((w) => typeof w === 'string' && w.trim() && w.length <= MAX_KEEP_WORD_LENGTH && !/["\r\n]/.test(w));
  if (!ok) {
    return [`keep must be a list of up to ${MAX_KEEP_WORDS} words (each up to ${MAX_KEEP_WORD_LENGTH} characters, no quotes or line breaks)`, []];
  }
  return [null, [...new Set(keep.map((w) => w.trim()))]];
};

/**
 * GET /api/models
 * The models the server uses by default and the ones a client may pick.
 * Returns: { provider, text, image, fallbacks: string[], allowed: string[] }
 */
router.get('/models', (req, res) => {
  res.status(200).json({ provider: textService.providerName(), ...gemini.models() });
});

/**
 * POST /api/translate-image
 * Body: { image: base64 PNG/JPEG/WebP, mimeType?: string, targetLanguage?: string, model?: string }
 * Returns: { blocks: [{ box_2d: [ymin, xmin, ymax, xmax] (0-1000), text, translation }], full_translation }
 */
router.post('/translate-image', async (req, res, next) => {
  try {
    const { image, mimeType = 'image/png', targetLanguage = 'Arabic', model } = req.body || {};

    if (typeof image !== 'string' || image.length === 0) {
      return res.status(400).json({ error: 'Validation error', message: 'image (base64) is required' });
    }
    if (!/^[A-Za-z0-9+/=\s]+$/.test(image)) {
      return res.status(400).json({ error: 'Validation error', message: 'image must be base64 without a data: prefix' });
    }
    if (!IMAGE_TYPES.includes(mimeType)) {
      return res.status(400).json({ error: 'Validation error', message: `mimeType must be one of: ${IMAGE_TYPES.join(', ')}` });
    }
    if (typeof targetLanguage !== 'string' || !LANGUAGE.test(targetLanguage)) {
      return res.status(400).json({ error: 'Validation error', message: 'targetLanguage must be a language name, e.g. "Arabic"' });
    }
    const modelError = checkModel(model);
    if (modelError) {
      return res.status(400).json({ error: 'Validation error', message: modelError });
    }
    if (!gemini.isConfigured()) {
      return res.status(501).json({ error: 'Not configured', message: 'Image translation needs GEMINI_API_KEY' });
    }

    const result = await gemini.translateImage({
      imageBase64: image.replace(/\s/g, ''),
      mimeType,
      targetLanguage,
      model: model || undefined
    });
    res.status(200).json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/translate-text
 * Body: { text: string, targetLanguage?: string (default "Arabic"), model?: string, keep?: string[] }
 * Returns: { translation, model }
 */
router.post('/translate-text', async (req, res, next) => {
  try {
    const { text, targetLanguage = 'Arabic', model, keep } = req.body || {};

    if (typeof text !== 'string' || text.trim().length === 0) {
      return res.status(400).json({ error: 'Validation error', message: 'text (a non-empty string) is required' });
    }
    if (text.length > textService.MAX_TRANSLATE_LENGTH) {
      return res.status(400).json({
        error: 'Validation error',
        message: `Text exceeds maximum length of ${textService.MAX_TRANSLATE_LENGTH} characters`
      });
    }
    if (typeof targetLanguage !== 'string' || !LANGUAGE.test(targetLanguage)) {
      return res.status(400).json({ error: 'Validation error', message: 'targetLanguage must be a language name, e.g. "Arabic"' });
    }
    const modelError = checkModel(model);
    if (modelError) {
      return res.status(400).json({ error: 'Validation error', message: modelError });
    }

    const [keepError, keepWords] = checkKeep(keep);
    if (keepError) {
      return res.status(400).json({ error: 'Validation error', message: keepError });
    }

    const out = await textService.translateText(text, targetLanguage, model || undefined, keepWords);
    res.status(200).json({ translation: out.text, model: out.model });
  } catch (error) {
    next(error);
  }
});

const MAX_HINT_LENGTH = 300;

/** Shared checks for text + model + keep (+ language). Returns [error, keepWords]. */
const checkCommon = ({ text, model, keep, language, maxLength }) => {
  if (typeof text !== 'string' || text.trim().length === 0) return ['text (a non-empty string) is required', []];
  if (text.length > maxLength) return [`Text exceeds maximum length of ${maxLength} characters`, []];
  if (typeof language !== 'string' || !LANGUAGE.test(language)) return ['language must be a language name, e.g. "Arabic"', []];
  const modelError = checkModel(model);
  if (modelError) return [modelError, []];
  return checkKeep(keep);
};

/**
 * POST /api/suggest-reply
 * Body: { text: the message you received, tone?: professional|friendly|casual|formal, language?: string
 *         (default "English"), hint?: string (what you want to say, up to 300), model?, keep? }
 * Returns: { reply, model }
 */
router.post('/suggest-reply', async (req, res, next) => {
  try {
    const { text, tone = 'professional', language = 'English', hint, model, keep } = req.body || {};
    const [error, keepWords] = checkCommon({ text, model, keep, language, maxLength: textService.MAX_TRANSLATE_LENGTH });
    if (error) return res.status(400).json({ error: 'Validation error', message: error });
    if (!['professional', 'friendly', 'casual', 'formal'].includes(tone)) {
      return res.status(400).json({ error: 'Validation error', message: 'tone must be one of: professional, friendly, casual, formal' });
    }
    if (hint !== undefined && hint !== null && hint !== '' &&
        (typeof hint !== 'string' || hint.length > MAX_HINT_LENGTH)) {
      return res.status(400).json({ error: 'Validation error', message: `hint must be a string of up to ${MAX_HINT_LENGTH} characters` });
    }
    const out = await textService.suggestReply(text, {
      tone, language, hint: hint ? hint.trim() : undefined, keep: keepWords, model: model || undefined
    });
    res.status(200).json({ reply: out.text, model: out.model });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/summarize
 * Body: { text: message / thread / email (up to 12000), language?: string (default "Arabic"), model?, keep? }
 * Returns: { summary, model }
 */
router.post('/summarize', async (req, res, next) => {
  try {
    const { text, language = 'Arabic', model, keep } = req.body || {};
    const [error, keepWords] = checkCommon({ text, model, keep, language, maxLength: textService.MAX_SUMMARY_LENGTH });
    if (error) return res.status(400).json({ error: 'Validation error', message: error });
    const out = await textService.summarize(text, { language, keep: keepWords, model: model || undefined });
    res.status(200).json({ summary: out.text, model: out.model });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/fix-text
 * Fixes and improves text with the configured provider
 * Body: { text: string, tone?: string, model?: string (Gemini only, one of GET /api/models allowed),
 *         action?: 'fix' | 'shorten' | 'formal' | 'friendlier' | 'arabic',
 *         keep?: string[] (glossary: never changed), instruction?: string (the user's own quick action,
 *         instead of action), explain?: boolean, explainLanguage?: string (default "English") }
 * Returns: { result, model } (+ notes: string[] when explain is true)
 */
router.post('/fix-text', async (req, res, next) => {
  try {
    const { text, tone, model, action = 'fix', keep, instruction, explain = false, explainLanguage = 'English' } = req.body || {};

    // Validation
    if (!text) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Text field is required'
      });
    }

    if (typeof text !== 'string') {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Text must be a string'
      });
    }

    if (text.trim().length === 0) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Text cannot be empty'
      });
    }

    if (text.length > textService.MAX_TEXT_LENGTH) {
      return res.status(400).json({
        error: 'Validation error',
        message: `Text exceeds maximum length of ${textService.MAX_TEXT_LENGTH} characters`
      });
    }

    const modelError = checkModel(model);
    if (modelError) {
      return res.status(400).json({ error: 'Validation error', message: modelError });
    }
    if (!textService.ACTION_NAMES.includes(action)) {
      return res.status(400).json({
        error: 'Validation error',
        message: `action must be one of: ${textService.ACTION_NAMES.join(', ')}`
      });
    }

    const [keepError, keepWords] = checkKeep(keep);
    if (keepError) {
      return res.status(400).json({ error: 'Validation error', message: keepError });
    }
    if (instruction !== undefined && instruction !== null &&
        (typeof instruction !== 'string' || !instruction.trim() || instruction.length > MAX_INSTRUCTION_LENGTH)) {
      return res.status(400).json({
        error: 'Validation error',
        message: `instruction must be a non-empty string of up to ${MAX_INSTRUCTION_LENGTH} characters`
      });
    }
    if (typeof explain !== 'boolean') {
      return res.status(400).json({ error: 'Validation error', message: 'explain must be true or false' });
    }
    if (typeof explainLanguage !== 'string' || !LANGUAGE.test(explainLanguage)) {
      return res.status(400).json({ error: 'Validation error', message: 'explainLanguage must be a language name, e.g. "Arabic"' });
    }

    // Default tone to professional if not provided
    const selectedTone = tone || 'professional';

    // Call service to fix text
    const out = await textService.fixText(text, selectedTone, model || undefined, action, {
      keep: keepWords,
      instruction: instruction ? instruction.trim() : undefined,
      explain,
      explainLanguage
    });

    // model = the one that actually answered (differs from the pick when a fallback stepped in)
    res.status(200).json({
      result: out.text,
      model: out.model,
      ...(explain && { notes: out.notes || [] })
    });
  } catch (error) {
    // Pass error to error handling middleware
    next(error);
  }
});

export default router;
