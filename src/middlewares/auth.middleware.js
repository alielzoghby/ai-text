import crypto from 'crypto';
import 'dotenv/config'; // the startup warning below reads API_SECRET at import time

/**
 * Requires the X-API-Key header to match API_SECRET, so only your own clients can spend the
 * Gemini / OpenRouter keys. When API_SECRET is not set the API stays open (local development).
 */
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest();

const authMiddleware = (req, res, next) => {
  const secret = process.env.API_SECRET;
  if (!secret) return next();

  const given = req.get('x-api-key') || '';
  // Compare digests so the check takes the same time whatever the input length.
  if (given && crypto.timingSafeEqual(sha256(given), sha256(secret))) return next();

  return res.status(401).json({ error: 'Unauthorized', message: 'Missing or wrong API key (X-API-Key header)' });
};

if (!process.env.API_SECRET) {
  console.warn('API_SECRET is not set: /api is open to anyone who knows the URL.');
}

export default authMiddleware;
