import express from 'express';
import textService from '../services/text.service.js';
import gemini from '../config/gemini.config.js';

const router = express.Router();

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

/**
 * POST /api/translate-image
 * Body: { image: base64 PNG/JPEG/WebP, mimeType?: string, targetLanguage?: string }
 * Returns: { blocks: [{ box_2d: [ymin, xmin, ymax, xmax] (0-1000), text, translation }], full_translation }
 */
router.post('/translate-image', async (req, res, next) => {
  try {
    const { image, mimeType = 'image/png', targetLanguage = 'Arabic' } = req.body || {};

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
    if (!gemini.isConfigured()) {
      return res.status(501).json({ error: 'Not configured', message: 'Image translation needs GEMINI_API_KEY' });
    }

    const result = await gemini.translateImage({
      imageBase64: image.replace(/\s/g, ''),
      mimeType,
      targetLanguage
    });
    res.status(200).json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/fix-text
 * Fixes and improves text using OpenRouter API
 */
router.post('/fix-text', async (req, res, next) => {
  try {
    const { text, tone } = req.body;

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

    // Default tone to professional if not provided
    const selectedTone = tone || 'professional';

    // Call service to fix text
    const result = await textService.fixText(text, selectedTone);

    res.status(200).json({
      result
    });
  } catch (error) {
    // Pass error to error handling middleware
    next(error);
  }
});

export default router;
