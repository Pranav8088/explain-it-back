// Delivers batches to the explain server's ingest route. Uses the ORIGINAL http.request (captured before any patching),
// so the recorder never traces its own traffic.
import http from 'node:http';
import https from 'node:https';

/** @param {{token?: string, timeoutMs?: number, onControl?: (hint: object) => void}} [o]  onControl receives the server's observation hint, if any */
export function httpSink(url, { token, timeoutMs = 3000, onControl } = {}) {
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  const rawRequest = mod.request;
  return (batch) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ events: batch });
    const req = rawRequest(u, { method: 'POST', headers: { 'x-explain-trace-sink': '1', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...(token ? { 'x-explain-dev-token': token } : {}) }, timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { if (text.length < 65_536) text += d; });
      res.on('end', () => {
        if (!(res.statusCode >= 200 && res.statusCode < 300)) return reject(new Error(`ingest answered ${res.statusCode}`));
        if (onControl) { try { const hint = JSON.parse(text)?.control; if (hint) onControl(hint); } catch { /* a hint is optional */ } }
        resolve();
      });
    });
    req.on('timeout', () => req.destroy(new Error('ingest timed out')));
    req.on('error', reject);
    req.end(body);
  });
}
