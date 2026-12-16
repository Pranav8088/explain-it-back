// C# type and dependency-injection resolution through the Rust engine (`csharp.resolve`).
// `_tokenService.GenerateToken(user)` names two methods (the interface's and the implementation's). The engine reads the
// receiver's declared type and the AddSingleton<ITokenService, JwtTokenService>() registration from a real syntax tree and
// says which one runs. The knowledge graph uses that to link the call; without the engine nothing changes: such calls stay
// unresolved rather than guessed.
import { getEngineClient } from './index.js';

const IS_CS = /\.cs$/i;
export const csharpPaths = (paths) => paths.filter((p) => IS_CS.test(p));

/**
 * @returns {Promise<{lookup: (file: string, receiver: string, name: string) => ({file: string, type: string, via: string}|null), edges: number, via: 'rust'} | null>}
 *          null when there are no C# files, no engine, or the engine cannot do it (an older binary): callers carry on without hints.
 */
export async function csharpTypeHints({ root, paths, client = getEngineClient(), signal, log = () => {} }) {
  const cs = csharpPaths(paths);
  if (!cs.length || !client) return null;
  try {
    const r = await client.request('csharp.resolve', { root, paths: cs }, { signal, timeoutMs: 120_000 });
    const byKey = new Map();
    for (const e of r.edges || []) {
      if (!e.receiver) continue;
      const key = `${e.from.file}\u0000${e.receiver}\u0000${e.name}`;
      // The same receiver and member name in one file can mean different types (two classes): then nothing is claimed.
      byKey.set(key, byKey.has(key) && byKey.get(key).type !== e.to.type ? null : { file: e.to.file, type: e.to.ty ?? e.to.type, via: e.via });
    }
    log(`C# types resolved by the engine: ${r.stats?.edges ?? 0} calls, ${r.stats?.registrations ?? 0} registrations (${r.stats?.ms ?? '?'} ms)`);
    return { lookup: (file, receiver, name) => byKey.get(`${file}\u0000${receiver}\u0000${name}`) || null, edges: r.edges?.length || 0, via: 'rust' };
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    log(`C# type resolution skipped: ${e?.message || e}`);
    return null;
  }
}
