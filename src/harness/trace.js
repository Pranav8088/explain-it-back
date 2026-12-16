// The harness's own decision log for ONE answer: which tools were called, what the budgets allowed, what was dropped to
// fit the context, what the self-check and the gate decided. It exists so a developer can see WHY an answer looks the way
// it does. It records names, counts and sizes, never prompts, tool results or raw values; every string is scrubbed
// (credentials, personal data) and shortened before it is stored.
import { scrub } from '../trace/redact.js';

const MAX_EVENTS = 60;
const text = (v, n = 160) => scrub(String(v ?? '')).replace(/\s+/g, ' ').slice(0, n);

export function createHarnessTrace() {
  const events = [];
  const t0 = Date.now();
  const add = (type, data = {}) => {
    if (events.length >= MAX_EVENTS) return;
    const row = { type, t: Date.now() - t0 };
    for (const [k, v] of Object.entries(data)) row[k] = typeof v === 'number' || typeof v === 'boolean' ? v : Array.isArray(v) ? v.slice(0, 12).map((x) => (typeof x === 'number' ? x : text(x, 80))) : text(v);
    events.push(row);
  };
  return {
    add,
    events,
    /** The structured log (safe to send to the UI). */
    toJSON() { return events.map((e) => ({ ...e })); },
    /** One plain line for the evidence notes, or '' when the harness did nothing worth saying. */
    noteLine() {
      const of = (t) => events.filter((e) => e.type === t);
      const tools = of('tool');
      const turns = of('turn');
      const dropped = of('context_dropped').reduce((n, e) => n + (e.items || 0), 0);
      const parts = [];
      if (turns.length) parts.push(`${turns.length} model call${turns.length === 1 ? '' : 's'}`);
      if (tools.length) {
        const by = {};
        for (const e of tools) by[e.name] = (by[e.name] || 0) + 1;
        parts.push(`${tools.length} read-only tool call${tools.length === 1 ? '' : 's'} (${Object.entries(by).map(([k, n]) => `${k}${n > 1 ? ` x${n}` : ''}`).join(', ')})`);
      }
      const stop = of('budget_stop')[0];
      if (stop) parts.push(`stopped by the ${stop.reason} budget`);
      if (of('degraded').length) parts.push('tool calling unavailable: single-shot answer');
      const repairs = of('repair').length;
      if (repairs) parts.push(`${repairs} repair${repairs === 1 ? '' : 's'}`);
      const sc = of('selfcheck')[0];
      if (sc) parts.push(sc.problems ? `self-check found ${sc.problems} problem${sc.problems === 1 ? '' : 's'}` : 'self-check passed');
      if (dropped) parts.push(`${dropped} lower-ranked item${dropped === 1 ? '' : 's'} left out to fit the context budget`);
      const v = of('verdict')[0];
      if (v) parts.push(v.ok ? 'structured verdict accepted' : 'structured verdict not usable: showed the written answer');
      return parts.length ? `Harness: ${parts.join('; ')}.` : '';
    },
  };
}
