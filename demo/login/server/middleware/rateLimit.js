// Allows at most 20 login attempts per minute from one client, to slow down password guessing.
const attempts = new Map();
const LIMIT = 20;

export async function rateLimit(req, res, next) {
  const key = req.socket.remoteAddress || 'unknown';
  const minute = Math.floor(Date.now() / 60000);
  const entry = attempts.get(key);
  const count = entry && entry.minute === minute ? entry.count + 1 : 1;
  attempts.set(key, { minute, count });
  res.setHeader('x-ratelimit-remaining', String(Math.max(0, LIMIT - count)));
  if (count > LIMIT) return res.status(429).json({ error: 'Too many attempts. Wait a minute.' });
  await next();
}
