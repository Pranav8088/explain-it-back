// Vector store adapters. Interface: { search(queryVec, {k, among}) -> [{id, score}], invalidate() }.
// Built in: a flat (exact) store over the vectors table, cached in memory per generation. Above `maxScan` vectors it
// stops scanning everything and only re-ranks the candidates the lexical and graph channels found.
// An external ANN index can implement the same interface.
import { cosine, dequantize } from './embed.js';

export function createFlatVectorStore(code, { model, maxScan = 150_000 } = {}) {
  let cache = null; // { generation, ids, vecs }
  const load = () => {
    const generation = code.currentGeneration();
    if (cache?.generation === generation) return cache;
    const rows = code.allVectors(model);
    if (rows.length > maxScan) { cache = { generation, tooLarge: true, count: rows.length }; return cache; }
    cache = { generation, ids: rows.map((r) => r.chunk_id), vecs: rows.map((r) => dequantize(r.vec)) };
    return cache;
  };
  return {
    model,
    /**
     * @param {Float32Array} query
     * @param {{k?: number, among?: string[]}} o  among: restrict to these chunk ids (re-rank mode)
     */
    search(query, { k = 40, among } = {}) {
      let ids;
      let vecs;
      const c = load();
      if (among || c.tooLarge) {
        if (!among?.length) return [];
        const rows = code.vectorsFor(among, model);
        ids = rows.map((r) => r.chunk_id);
        vecs = rows.map((r) => dequantize(r.vec));
      } else {
        ids = c.ids;
        vecs = c.vecs;
      }
      const scored = [];
      for (let i = 0; i < ids.length; i++) scored.push({ id: ids[i], score: cosine(query, vecs[i]) });
      return scored.sort((a, b) => b.score - a.score).slice(0, k);
    },
    invalidate() { cache = null; },
    stats() { const c = load(); return { model, vectors: c.tooLarge ? c.count : c.ids.length, mode: c.tooLarge ? 'rerank' : 'scan' }; },
  };
}

/** In-memory store (tests, ephemeral use). */
export function createMemoryVectorStore() {
  const items = new Map();
  return {
    upsert(id, vec) { items.set(id, vec); },
    remove(id) { items.delete(id); },
    search(query, { k = 40, among } = {}) {
      const ids = among || [...items.keys()];
      return ids.filter((id) => items.has(id)).map((id) => ({ id, score: cosine(query, items.get(id)) })).sort((a, b) => b.score - a.score).slice(0, k);
    },
    invalidate() {},
  };
}
