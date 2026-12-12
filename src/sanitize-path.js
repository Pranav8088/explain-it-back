// Turns a request URL into something safe to store: method-free path with personal data and secrets replaced.
// Used by the widget (before anything leaves the page) AND by the server (which never trusts the widget).
// Browser-safe, no dependencies.
//   https://app.test/users/jane@x.com/reset/eyJhbGciOi...?token=abc  ->  { path: '/users/:email/reset/:token', host: null }
//   https://api.stripe.com/v1/charges/ch_3Nx...                     ->  { path: '/v1/charges/:token', host: 'api.stripe.com' }
// Query strings and fragments are always dropped.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sanitizeSegment(seg) {
  let s = seg;
  try { s = decodeURIComponent(seg); } catch { /* keep as is */ }
  if (!s) return seg;
  if (s.includes('@')) return ':email';
  if (UUID.test(s) || /^\d+$/.test(s)) return ':id';
  if (/^[0-9a-f]{16,}$/i.test(s)) return ':token';
  if (s.length > 40) return ':token';
  // Long mixed strings (API keys, JWTs, signed ids, base64): letters AND digits, 20+ chars, no spaces.
  if (s.length >= 20 && /^[A-Za-z0-9_\-+=./~]+$/.test(s) && /\d/.test(s) && /[A-Za-z]/.test(s)) return ':token';
  // A segment with digits mixed in (e.g. "ch_3Nx92kd8") is usually an identifier.
  if (/^[A-Za-z]{1,6}_[A-Za-z0-9]{8,}$/.test(s)) return ':token';
  return s.replace(/[^\w\-.~:]/g, '').slice(0, 40) || ':id';
}

/**
 * @param {string} url       as the page requested it (absolute or relative)
 * @param {string} [origin]  the page's origin, to tell same-site from third-party requests
 * @returns {{path: string, host: string|null} | null}  null for non-HTTP URLs
 */
export function sanitizeRequestUrl(url, origin = 'http://localhost') {
  let u;
  try { u = new URL(String(url), origin); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  let sameSite = true;
  try { sameSite = u.origin === new URL(origin).origin; } catch { /* treat as same site */ }
  const path = ('/' + u.pathname.split('/').filter(Boolean).map(sanitizeSegment).join('/')).slice(0, 300);
  return { path, host: sameSite ? null : u.hostname.slice(0, 120) };
}

export const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
