// Delivers batches to the explain server's ingest route. Uses the ORIGINAL http.request (captured before any patching),
// so the recorder never traces its own traffic.
import http from 'node:http';
import https from 'node:https';

export function httpSink(url, { token, timeoutMs = 3000 } = {}) {
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  const rawRequest = mod.request;
  return (batch) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ events: batch });
    const req = rawRequest(u, { method: 'POST', headers: { 'x-explain-trace-sink': '1', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...(token ? { 'x-explain-dev-token': token } : {}) }, timeout: timeoutMs }, (res) => {
      res.resume();
      res.on('end', () => (res.statusCode >= 200 && res.statusCode < 300 ? resolve() : reject(new Error(`ingest answered ${res.statusCode}`))));
    });
    req.on('timeout', () => req.destroy(new Error('ingest timed out')));
    req.on('error', reject);
    req.end(body);
  });
}
