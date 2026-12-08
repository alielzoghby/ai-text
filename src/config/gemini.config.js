import dotenv from 'dotenv';

dotenv.config();

const API_KEY = process.env.GEMINI_API_KEY;
// gemini-3.5-flash-lite: stable, has a free tier, built for translation / simple text work.
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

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
    if (!API_KEY) {
      throw new Error('GEMINI_API_KEY is not set in environment variables');
    }

    const url = `${BASE_URL}/${encodeURIComponent(MODEL)}:generateContent?key=${encodeURIComponent(API_KEY)}`;
    const body = {
      systemInstruction: { parts: [{ text: systemMessage }] },
      contents: [{ role: 'user', parts: [{ text: userMessage }] }],
      generationConfig: {
        maxOutputTokens: maxTokens,
        // Rewriting a sentence needs no reasoning; keep thinking near-off for speed and tokens.
        ...(process.env.GEMINI_THINKING_LEVEL !== 'default' && {
          thinkingConfig: { thinkingLevel: process.env.GEMINI_THINKING_LEVEL || 'MINIMAL' }
        })
      }
    };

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
    const generatedText = (candidate?.content?.parts || [])
      .filter((part) => typeof part.text === 'string' && !part.thought)
      .map((part) => part.text)
      .join('')
      .trim();

    if (!generatedText) {
      const reason = candidate?.finishReason || data?.promptFeedback?.blockReason || 'unknown';
      throw new Error(`No response received from Gemini API (reason: ${reason})`);
    }

    return generatedText;
  }
};

export default gemini;
