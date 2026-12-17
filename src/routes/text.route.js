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
    if (typeof targetLanguage !== 'string' || !/^[\p{L} ()-]{2,40}$/u.test(targetLanguage)) {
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
 * Body: { text: string, targetLanguage?: string (default "Arabic"), model?: string }
 * Returns: { translation, model }
 */
router.post('/translate-text', async (req, res, next) => {
  try {
    const { text, targetLanguage = 'Arabic', model } = req.body || {};

    if (typeof text !== 'string' || text.trim().length === 0) {
      return res.status(400).json({ error: 'Validation error', message: 'text (a non-empty string) is required' });
    }
    if (text.length > textService.MAX_TRANSLATE_LENGTH) {
      return res.status(400).json({
        error: 'Validation error',
        message: `Text exceeds maximum length of ${textService.MAX_TRANSLATE_LENGTH} characters`
      });
    }
    if (typeof targetLanguage !== 'string' || !/^[\p{L} ()-]{2,40}$/u.test(targetLanguage)) {
      return res.status(400).json({ error: 'Validation error', message: 'targetLanguage must be a language name, e.g. "Arabic"' });
    }
    const modelError = checkModel(model);
    if (modelError) {
      return res.status(400).json({ error: 'Validation error', message: modelError });
    }

    const out = await textService.translateText(text, targetLanguage, model || undefined);
    res.status(200).json({ translation: out.text, model: out.model });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/fix-text
 * Fixes and improves text with the configured provider
 * Body: { text: string, tone?: string, model?: string (Gemini only, one of GET /api/models allowed),
 *         action?: 'fix' | 'shorten' | 'formal' | 'friendlier' | 'arabic' }
 */
router.post('/fix-text', async (req, res, next) => {
  try {
    const { text, tone, model, action = 'fix' } = req.body || {};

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

    // Default tone to professional if not provided
    const selectedTone = tone || 'professional';

    // Call service to fix text
    const out = await textService.fixText(text, selectedTone, model || undefined, action);

    // model = the one that actually answered (differs from the pick when a fallback stepped in)
    res.status(200).json({
      result: out.text,
      model: out.model
    });
  } catch (error) {
    // Pass error to error handling middleware
    next(error);
  }
});

export default router;
