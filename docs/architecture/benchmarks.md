# Benchmarks (measured 2026-12-14)

Every number below was produced by `scripts/bench.mjs` or `npm run eval` on one machine. Nothing is estimated. They describe this machine, not a guarantee.

**Environment:** Windows 11 (10.0.26200), Intel i5-13450HX, 16 logical cores, 15.7 GB RAM, Node 22.21.0, Rust 1.100.1 (release build, `lto=thin`). Other applications were running (a browser, an editor). Runs were repeated; the first was a warm-up and dropped. n is small (1 to 3) for the large cases because each run takes seconds.

## Parsing: Rust engine vs JavaScript extractor (`node scripts/bench.mjs parse --large`)
Same synthetic projects (about 20 lines per file: imports, a class, a function, an arrow). Stage compared: parse files and return symbols and imports. This is NOT the whole index build.

| Files | Rust median | Rust files/s | JS median | JS files/s | Rust speedup | Node RSS after | Engine RSS |
|---|---|---|---|---|---|---|---|
| 3,000 | 160 ms (p95 181) | 18,766 | 342 ms (p95 353) | 8,766 | 2.14x | 91 MB | 7 MB |
| 30,000 | 1,610 ms (p95 1,615) | 18,639 | 2,391 ms (p95 2,426) | 12,549 | 1.49x | 187 MB | 7 MB |
| 100,000 | 7,009 ms (1 run) | 14,268 | 8,145 ms (1 run) | 12,277 | 1.16x | 281 MB | 9 MB |

On this repository itself (117 files, 1.1 MB) the JavaScript extractor was FASTER (32 ms vs 66 ms): at that size, process messaging and serialisation cost more than parsing.

**Reading this honestly.** The Rust engine is 1.2x to 2.1x faster on parsing here, not an order of magnitude. Its advantage shrinks with size because the results must be serialised, sent over a pipe and parsed again in Node, and that transfer becomes the bottleneck; the 100,000-file figure is a single run. Its memory stays flat (7 to 9 MB) because results stream in batches of 100. Its real benefit today is accuracy (it does not mistake `send(res, 200, {` or code inside a string for a definition; see below) and bounded memory, not raw speed. Because of this, **the Rust indexer is not the default path**; it is available through `parseProject()` and is not wired into the index build until a full-pipeline measurement justifies it.

## Parity (Rust vs JavaScript extractor)
On a fixed corpus (`test/fixtures/parity`): every real definition the JS extractor finds is found by Rust at the same line. JS-only results are exactly two false positives of the regex extractor (a multi-line call read as a method definition; a function inside a template string). Rust also finds what the regexes miss (getters, object-literal callbacks, nested functions, TypeScript interfaces/types/enums). On this repository: 918 symbols agree; of 4 JS-only symbols in non-test source, all 4 are such false positives.
Not implemented in Rust: routes, HTTP client calls, UI facts, call resolution (these stay in the JavaScript indexer and the knowledge graph's provenance rules).

## Recording overhead
**Per instrumented call** (`node scripts/bench.mjs recorder`, 200,000 calls, median of 4 runs): `off` 31 ns, `basic` 7.3 us, `detailed` 8.7 us (an uninstrumented call is about 5 ns). So a function that runs a million times a second would pay several seconds of overhead per second: **do not record hot loops.** This is the cost of creating a span, switching AsyncLocalStorage context and pushing to the ring buffer; sending is asynchronous and off the hot path.

**Per request** (`node scripts/bench.mjs overhead`; 4,000 requests, concurrency 8, route -> service -> repository, about 8 instrumented calls per request): plain p50 15.0 ms / 639 rps; basic 11.1 ms / 716 rps; detailed 10.4 ms / 720 rps. Latency here is dominated by Windows timer granularity (a 2 ms timer takes about 15 ms), so the request-level difference is **below this benchmark's noise** (the recorded runs even look faster). The honest estimate comes from the per-call number: about 8 calls x 7 to 9 us = 60 to 70 us per request. Memory: +28 MB resident (52 MB plain, 80 MB recorded), which includes the preload, the transform and the buffer. Not measured: CPU usage, a CPU-bound workload, and the browser recorder.

## Trace storage (`node scripts/bench.mjs store`, 100,000 spans in 20 traces of 5,000, batches of 500)
| Store | Ingest | Batch median / p95 | List (50) | Open one 5,000-span trace |
|---|---|---|---|---|
| memory | 254,000 spans/s | 1.6 / 3.8 ms | 14 ms | 3.3 ms |
| SQLite (file, WAL) | 43,600 spans/s | 7.0 / 29.7 ms | 0.07 ms | 29.7 ms |

**Improvement found and made by measuring:** the first SQLite version ingested 7,600 spans/s because each span ran two extra queries and each batch rescanned the whole trace to rebuild its summary. Making the summary incremental raised it to 43,600 spans/s (5.7x). It needed a schema migration (v2), which is tested. A recorder producing more than about 43,000 spans/s sustained will fill its ring buffer and drop the oldest records (counted, never blocking the app).

## Harness (`node scripts/bench.mjs harness`)
Building runtime evidence for a question (30 stored traces, scoring each, selecting up to 40 citable steps): 1.3 ms at 21 spans per trace, 6.1 ms at 201, 50 ms at 2,001. Negligible next to a model call.

## Original knowledge-engine baseline, reproduced (`npm run eval`, synthetic 3,000-file repo)
| | Audit (earlier run) | Now |
|---|---|---|
| Full build | 12.8 s | 9.1 s |
| Incremental, 30 files changed | 0.5 s | 0.3 s |
| One retrieval | 128 ms | 84 ms |
Recall 100% (27/27), precision 100%. The differences are run-to-run variation on a loaded machine; no change to that code produced them.

## Not measured
Browser instrumentation overhead; end-to-end investigation latency including a model; CPU use; Linux and macOS; indexing 100,000 files through the full knowledge-engine pipeline (the Rust comparison covers the parse stage only).
