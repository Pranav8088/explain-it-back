# The 30 skill references: evaluation (Phase 10)

**What this is and is not.** The 30 names came from screenshots. They are development-time workflow packs for coding agents, not libraries. **None is shipped, installed or loaded by the product.** Verification below was limited to public web search on 2026-12-14; I did not clone, read or run any of these repositories, so nothing here is an audit. "Unverified" means exactly that.

## Verified by search
| Reference | What search showed | Licence | Use |
|---|---|---|---|
| Superpowers | `obra/superpowers` (Jesse Vincent), a pack of about 14-15 workflow skills for Claude Code; many forks and mirrors exist, so only the `obra` repo should be trusted | MIT per its listing | Candidate for a developer's own workflow (test-first, review). Not a product dependency |
| Matt Pocock Skills | `mattpocock/skills`, his published `.claude` skills (about 36), in Claude Code's marketplace; many forks | not confirmed in results | Candidate for TypeScript/engineering discipline in development |
| Graphify | The project already integrates Graphify's output as an optional index source. Search shows an official repo under `graphify-labs` and several forks; it is a Python package that can edit `CLAUDE.md` and add a pre-search hook | not confirmed | Already used (optional, `explain index --graphify`). Note: its install modifies agent config; review before use |
| Understand Anything | A Claude Code plugin building a queryable knowledge graph of a repo; two repository names appeared, so canonical source is unclear | not confirmed | Overlaps this product's own knowledge graph. Do not adopt: it would be a second graph |
| GSD | Appears integrated with Graphify via its own tooling; little else found | unknown | Unverified |

## Not verifiable from the search results
gstack, BMAD Method, ECC, Karpathy Skills, Ponytail, Agent Skills, Caveman, Claude-Mem, Headroom, Agent Reach, Last 30 Days, REA, UI UX Pro Max, Taste, Archify, Impeccable, Diagram Design, Anthropic Skills, Humanizer, I Have ADHD, Career Ops, PPT Master, OpenMontage, HyperFrames, Marketing Skills. No claim is made about them. The earlier "Core / Exclude" table in the planning message was by name only and is superseded by this document.

## Decisions
1. **Product runtime: no skills.** The product has one harness (`src/harness`): one orchestrator, one language rule set, one gate. A skill would be an unreviewed prompt with its own conventions; the harness's value is that its rules are checked in code.
2. **Development workflows actually used in this work** (not skills from the list): a written ledger (`execution-ledger.md`), tests before claims, differential testing (the whole suite run with all project code instrumented), and real-process end-to-end tests. If a developer wants Superpowers or Matt Pocock Skills for their own sessions, they are compatible with this repository (plain Node, no special tooling), but that is a personal choice, not a project dependency.
3. **Excluded as unrelated to this product** by their stated purpose (video, slides, marketing, career): OpenMontage, HyperFrames, PPT Master, Marketing Skills, Career Ops. This is a judgement from their names; they were not inspected.
4. **No new agent orchestration** was introduced.
