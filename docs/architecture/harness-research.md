# Harness research, audit and what was built

"Harness" means two things here, and both are covered:

- **Agent harness**: the scaffolding around the model (context, tools, planning, verification, recovery, guardrails, memory).
- **Evaluation harness**: the system that shows answers are good (golden cases, graders, regression gate).

Sources are public pages, papers and open-source projects only. Ideas were taken and implemented independently; no code was copied.

## 1. How serious harnesses are designed

| Design | Core idea | What we took | Source |
| --- | --- | --- | --- |
| Anthropic, "Building effective agents" | Workflows (fixed code paths) vs agents (model directs its own tools). Patterns: prompt chaining with programmatic checks, routing, parallelization, orchestrator-workers, evaluator-optimizer. Start simple; invest in the agent-computer interface (ACI); make tools hard to misuse (poka-yoke). | Keep a deterministic pipeline (evidence, gate) and give the model a small bounded tool loop inside it. Evaluator step after generation. Tool names and parameters written for the model. | https://www.anthropic.com/engineering/building-effective-agents |
| Anthropic, "Effective context engineering for AI agents" | Context is a finite attention budget: smallest high-signal set, just-in-time retrieval via lightweight references, compaction, notes outside the window, sub-agents. | Evidence budgeting with a stated policy; tools fetch source on demand instead of preloading it; what was dropped is reported. | https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents |
| Anthropic, "Writing tools for agents" | Few, purpose-built, namespaced tools; return high-signal, token-efficient results; truncate; actionable errors; evaluate tools on realistic tasks and track tool calls, tokens, errors. | Five tools, result caps, refusal messages that tell the model what to do instead, a per-answer trace of tool calls and bytes. | https://www.anthropic.com/engineering/writing-tools-for-agents |
| Anthropic, "Effective harnesses for long-running agents" | Initializer plus incremental sessions; a structured JSON feature list the agent may only flip to passing; progress file and git history as handoff; test like a user. | Structured (JSON) output the harness validates and the model cannot widen; a harness-written trace as the record. Long-running multi-session scaffolding was not needed for one answer. | https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents |
| Anthropic, "How we built our multi-agent research system" | Lead agent plus parallel subagents; a separate citation step; start evals with about 20 realistic cases; LLM judge scored 0-1 on accuracy, citation accuracy, completeness, tool efficiency; human review catches what evals miss; checkpoints; privacy-aware tracing. | Citation checking as its own step; a small realistic golden set first; tool efficiency tracked; traces that record decisions, not content. Parallel subagents not needed. | https://www.anthropic.com/engineering/multi-agent-research-system |
| SWE-agent (Yang et al., 2024) | LM agents are a new kind of user; a custom ACI (search, file viewer, bounded edits, guardrails) beats raw shell access. | Narrow read-only commands (`read_source` with a context window, `search_code`), bounded output, linting-style feedback on bad arguments. | https://arxiv.org/abs/2405.15793 |
| ReAct (Yao et al., 2022) | Interleave reasoning and actions so observations ground the next step. | The tool loop: observe tool results, then answer. | https://arxiv.org/abs/2210.03629 |
| Reflexion (Shinn et al., 2023) | Verbal feedback from an earlier attempt guides the next try, no weight updates. | Repair prompts name exactly what was wrong (the gate already did; the verdict path does too). | https://arxiv.org/abs/2303.11366 |
| Self-Refine (Madaan et al., 2023) | Generate, critique, refine with the same model. | Bounded to one repair, never an open loop. | https://arxiv.org/abs/2303.17651 |
| Aider repo map | Whole-repo map ranked by a dependency graph and fitted to a token budget (default 1k); model can ask for more files. | Rank-then-trim to a token budget; "ask for more" is the tool loop. | https://aider.chat/docs/repomap.html |
| Inspect AI (UK AISI) | An evaluation is a Task = dataset + solver + scorer; solvers range from one `generate()` to a ReAct agent; scorers are text match, model graded or custom; sandboxes for tools; approval hooks. | Same split in `test/eval`: cases (dataset), the real harness (solver), graders (scorers). Tools are read-only by construction rather than sandboxed. | https://inspect.aisi.org.uk/ |
| SWE-bench and its harness | Real issues, a fixed environment, pass/fail by running the project's own tests, containerised evaluation. | Pass/fail on checkable facts (right function named, refs exist) rather than prose similarity. | https://arxiv.org/abs/2310.06770 |
| lm-evaluation-harness (EleutherAI) | One runner, many tasks, deterministic metrics, reproducible configs. | One runner (`npm run eval`), a fixed case list, a pass-rate gate. | https://github.com/EleutherAI/lm-evaluation-harness |
| LLM-as-a-judge (Zheng et al., 2023) | A strong judge agrees with humans above 80% but has position, verbosity and self-preference bias and limited reasoning. | Graders are mostly deterministic; no model judge is used for pass/fail. | https://arxiv.org/abs/2306.05685 |
| OpenHands (MIT) | Agent server with tools, conversations, workspaces and events; optional Docker sandbox per conversation. | Event-style trace of decisions. Sandboxing not applicable: our tools cannot write or execute. | https://github.com/All-Hands-AI/OpenHands |
| OpenAI agents guide / Codex CLI docs | Agents = model + tools + instructions; guardrails layered (input, output, tool risk ratings); human-in-the-loop for risky actions; start with one agent. | Layered guardrails (redaction, consent per call, gate); no risky tools exist. | https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf , https://github.com/openai/codex |
| LangGraph, Cline | Explicit state graph with checkpoints; plan/act modes with approval before edits. | Not adopted: no new dependencies, and the loop is small enough to be a function. Cline's approve-before-act is why the tools here only read. | https://langchain-ai.github.io/langgraph/ , https://github.com/cline/cline |
| Wikipedia, test harness | A harness is stubs and drivers that run code with supplied inputs and compare outputs to expected values. | The scripted fake model is the stub; the runner is the driver. | https://en.wikipedia.org/wiki/Test_harness |

### Patterns that matter (and where they show up here)

1. **Deterministic spine, model inside it.** Code builds evidence and checks the output; the model fills the middle.
2. **Small, read-only, well-described tools** with hard budgets. Failure modes (refusal, empty result, budget used up) are returned as text the model can act on.
3. **Just-in-time context plus a budget with an explicit policy**, and a record of what was dropped.
4. **Structured output that is validated**, then claim-by-claim verification against evidence, one repair, then a safe fallback.
5. **Cheap deterministic checks first**; a model verifier only as an optional, bounded last step.
6. **Evals start small and realistic, graded deterministically where possible, run offline in CI**, with a live mode for the real model. Tool calls, tokens and errors are tracked, not just accuracy.
7. **Trace the harness's own decisions**, without content.
8. **Degrade honestly** when a provider cannot do something.

## 2. Audit of our harness before this work

Read: `src/harness/*`, `src/knowledge/{index,retrieve}.js`, `src/prompts.js`, `src/llm.js`, `src/investigate/{debug-report,runtime-ai}.js`, `src/consent.js`, `test/unit/harness*.test.mjs`, `test/eval/`.

Strong already: four-state executed-or-not comparison, controlled language, validation gate (invalid citation, unknown or unsupported runtime claims, number mismatch, secrets) with one repair then removal, deterministic evidence notes, redaction at the transport, consent checked before every model call, bounded retries that cannot bill twice.

Gaps found (and status after this work):

| Gap | Status |
| --- | --- |
| Single shot: the model could not ask for more evidence | Built: bounded read-only tool loop (`src/harness/agent.js`, `tools.js`) |
| No tool-calling in provider adapters | Built for Anthropic and OpenAI-compatible (`askTurn` in `src/llm.js`); Gemini and proxies degrade to single shot, and the notes say so |
| No structured verdict; the UI had to parse prose | Built: `verdict.js` (schema, validation, rendering) |
| No self-verification beyond the text gate | Built: deterministic self-check, optional one-call verifier |
| No context budgeting: runtime evidence cut at 40 steps by count only | Built: `budget.js`; ranked trim with pinned content, drops reported as a gap |
| No prompt caching | Built for Anthropic tool turns (system prompt and tool list marked cacheable). Plain `ask()` unchanged |
| No eval set, graders or regression gate for the answer harness (only a retrieval eval) | Built: 16 golden cases, `npm run eval` |
| No trace of harness decisions | Built: `trace.js`, surfaced in the evidence notes and `evidence.harness` |
| Prompt-tag escaping did not cover the harness's own tags (`runtime_evidence`, etc.): a recorded error message could close the evidence block | Fixed in `src/escape.js` (found by an eval case) |
| Tool-result refs could be confused with recordings | Tool refs carry `runtime:false`; the gate does not accept them as proof that something ran |
| Gate treated an imperative next step ("see why it threw") as a runtime claim | Fixed: suggested steps are checked as written and dropped if unsupported, then labelled "Suggested step" |

Not addressed (see section 4).

## 3. What was built

- `src/llm.js`: `askTurn`, `supportsTools`, `redactTurn`. Neutral message shape translated per adapter; `toolChoice: 'none'` for the forced final step; whole conversation redacted before it leaves the process.
- `src/harness/tools.js`: `read_source`, `search_code`, `get_flow`, `get_dataflow`, `plan_tracepoints`. Project-confined, no absolute paths, no `..`, symlinks out of the project refused, secret and dependency files refused, results redacted, tag-escaped and size-capped. `plan_tracepoints` uses the JavaScript planner only (it never starts the engine process).
- `src/harness/agent.js`: the loop. Defaults: 6 steps, 10 tool calls, 6 kB per result, 30 kB total, 80k tokens. Each step is a model call and goes through the consent check.
- `src/harness/verdict.js`, `answer.js`: verdict JSON, one repair (covering both parse errors and claim problems), claims that still fail are dropped and listed as gaps, fallback to the written answer through the normal gate.
- `src/harness/budget.js`, `runtime-evidence.js`: budget policy (failing steps with parents, requests and events, the executed-or-not comparison and the rules are never dropped; lowest-ranked steps go first, then optional sections).
- `src/harness/trace.js`: decision log: tools called, budgets, drops, repairs, self-check, gate.
- Wiring: `harness.respond()` replaces "model call then finish" in `src/knowledge/index.js` and in the JSON-index route of `server/explain-server.js`. Off by default; switch on with `EXPLAIN_AGENT=tools|verdict|full` (`EXPLAIN_AGENT_VERIFY=1` adds the verifier).
- Eval: `test/eval/{run,cases,graders,world}.mjs`; unit tests in `test/unit/harness-agent.test.mjs`.

## 4. Deliberately not built, and limits

- **Agent mode is off by default.** It costs extra model calls and has not been measured against a real model here. `npm run eval:live` exists for that.
- **No model-as-judge** in the eval (bias, cost, non-determinism). The optional verifier is for end users, bounded to one call.
- **No parallel subagents, no LangGraph-style state graph, no memory across answers** beyond what the knowledge engine already stores. One answer is a short loop.
- **Compaction of a long tool transcript** is not implemented; the budgets stop the loop first.
- **`get_flow` / `get_dataflow` refs** cover a whole block, not a single step, so a runtime claim citing them is less precise than one citing a recorded step.
- The eval runs the real harness but a **scripted model**: a pass offline proves the harness handles that behaviour (tool refusal, repair, budgets, degradation, gate), not that a real model behaves. The injection and secret cases offline check what the model is sent and what is shown; only `--live` tests whether a model resists.
- The Rust engine is not used by the tools (no process spawn, by design).
- Retrieval (`src/knowledge/retrieve.js`) was audited, not changed; it has its own eval (`npm run eval:knowledge`). Other docs under `docs/architecture` still say `npm run eval` for that retrieval eval.
