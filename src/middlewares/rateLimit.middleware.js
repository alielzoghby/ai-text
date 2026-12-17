/**
 * Caps requests per client (API key + IP) per minute, so a leaked key can't burn the whole Gemini
 * quota in a few minutes. RATE_LIMIT_PER_MINUTE (default 30; 0 turns it off).
 *
 * The counts live in memory: on Vercel each running instance keeps its own, so this is a brake,
 * not an exact limit.
 */
const WINDOW_MS = 60 * 1000;
const windows = new Map(); // client -> { start, count }

const limit = () => {
  const value = Number.parseInt(process.env.RATE_LIMIT_PER_MINUTE ?? '30', 10);
  return Number.isFinite(value) && value >= 0 ? value : 30;
};

const rateLimitMiddleware = (req, res, next) => {
  const max = limit();
  if (max === 0) return next();

  const now = Date.now();
  const client = `${req.get('x-api-key') || ''}|${req.ip}`;
  let entry = windows.get(client);
  if (!entry || now - entry.start >= WINDOW_MS) {
    entry = { start: now, count: 0 };
    windows.set(client, entry);
  }
  entry.count += 1;

  // Drop old windows now and then so the map stays small.
  if (windows.size > 1000) {
    for (const [key, value] of windows) {
      if (now - value.start >= WINDOW_MS) windows.delete(key);
    }
  }

  if (entry.count > max) {
    const retryAfter = Math.ceil((entry.start + WINDOW_MS - now) / 1000);
    res.set('Retry-After', String(retryAfter));
    // Tells the client this is the server's own limit, not Gemini's daily quota.
    res.set('X-RateLimit-Scope', 'server');
    return res.status(429).json({
      error: 'Too many requests',
      message: `Too many requests: at most ${max} a minute. Try again in ${retryAfter}s.`
    });
  }
  return next();
};

export default rateLimitMiddleware;
