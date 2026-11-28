# Phase 13 — MeMo engine toggle (proposed 2026-11-27, not opened)

Raj asked (2026-11-27) whether the new MeMo paper can be set up in this demo, with a large toggle at
the top of the Knowledge Hub showing which retrieval engine answers. This file is the implementation
plan. Read it with `PLAN.md` (Phase 13 section and the items under "Needs human decision") and
`TODO.md` Phase 13. Nothing here is built yet. The phase opens only after Raj answers the questions in
§12.

## 1. What MeMo is

"MeMo: Memory as a Model", arXiv [2605.15156](https://arxiv.org/abs/2605.15156) (v2, 20 May 2026,
CC BY 4.0). The lead affiliation is NUS. The co-authors include Daniela Rus and Armando Solar-Lezama
of MIT CSAIL, plus A\*STAR and SMART. Code: [github.com/arunv3rma/MeMo](https://github.com/arunv3rma/MeMo)
(MIT licence; the paper itself doesn't link it). It is unrelated to NVIDIA NeMo.

- **Idea.** Instead of retrieving passages at query time, train a separate *Memory model* on the
  corpus and leave the answering LLM (the *Executive*) frozen. The Executive asks the Memory model
  natural-language sub-questions and writes the answer from what it recalls.
- **Memory model.** Qwen2.5-14B-Instruct, full SFT, 3 epochs, LR 2e-5. Ablations use 1–1.5B
  models (Qwen2.5-1.5B-Instruct, Gemma3-1B-IT, LFM2.5-1.2B). Most models peak around epoch 2.
  LoRA underperforms full SFT.
- **Training data.** Qwen2.5-32B generates QA pairs in five steps: (1) direct and indirect fact
  extraction per chunk, (2) consolidation into multi-fact QA, (3) a self-containment check and
  rewrite, (4) entity-surfacing QA, and (5) cross-document QA over document groups. The paper used
  0.66M–1.64M pairs per benchmark.
- **Query protocol.** The run has three stages, each with a cap on Memory calls: grounding
  (decompose the question, 1 call), entity identification (iterative, up to 7) and answer seeking
  (up to 8). The Executive then synthesizes the answer. Executives were Qwen2.5-32B and
  Gemini-3-Flash. No OpenAI model was tested.
- **Compute.** Each benchmark took 150–240 GPU-hours of data generation plus 90–180 GPU-hours per
  training run, on H100/H200s. NarrativeQA (10 books, roughly 0.3–1.2M tokens) is about the size of
  our CNSC corpus. That corpus is 44 current full-text documents in register v2026-11-27.1: 19
  REGDOCs and the NSCA, plus 25 guidance REGDOCs from PR #15. That is about 3.8k chunks of about
  400 tokens, so roughly 1.5M tokens. The paper reports no latency figures.
- **Results** (accuracy %, Qwen-32B / Gemini-3-Flash Executive), MeMo vs NV-Embed-V2 dense RAG:
  - BrowseComp-Plus: 54.2 / 66.7 vs 50.7 / 57.0
  - NarrativeQA: 26.9 / 53.6 vs 20.6 / 26.6
  - MuSiQue: 48.3 / 60.2 vs 37.5 / 46.6
  - Against HippoRAG2, MeMo is behind on BrowseComp-Plus with Qwen (54.2 vs 56.1) and tied with
    Gemini.
- **Provenance: none.** The Memory model answers "solely from its internalized parametric
  knowledge". The impact statement says it "may obscure the provenance" of information. The paper
  describes no citation mechanism and does not measure hallucination.
- **Updates.** A new or changed document means retraining. Merging separately trained models costs
  a lot of accuracy: on NarrativeQA, 15.8% vs 26.9% for retraining.

## 2. Feasibility verdict

**A faithful reproduction is not feasible for this demo.** Training is hundreds of H100-hours per
corpus. Serving a 14B model needs a permanently hosted GPU endpoint that Cloudflare Workers can't
provide. Each question takes up to 16 sequential Memory calls plus several Executive calls.

**A scaled-down, MeMo-style engine is feasible** as a clearly labelled, experimental *comparison
mode*. It doesn't replace RAG. It answers from CNSC only and is available in Chat mode only. The
deciding constraint is citations. The Knowledge Hub's core promise is "answers cite the exact
section", and MeMo can't cite. So MeMo answers carry an explicit "answered from memory" label, and
any sources shown with them are found by a separate check *after* the answer. They are never
presented as what the answer was built from.

| | Paper | This plan |
|---|---|---|
| Memory model | Qwen2.5-14B, full SFT | Qwen2.5-1.5B-Instruct, full SFT, 2 epochs (the paper's ablation size and its observed peak) |
| QA generator | Qwen2.5-32B on GPUs | The app's OpenAI chat model through the API, using the same 5 steps, with step 5 limited to related documents |
| Executive | Qwen-32B / Gemini-3-Flash | The app's chat model (`KH_MEMO_EXECUTIVE_MODEL`, allowlisted) |
| Call budget | 1 + 7 + 8 Memory calls | 1 + 3 + 4 by default (env-tunable), with sub-questions run in parallel where the stage allows |
| Corpus | Benchmarks | Current, rights-cleared CNSC editions only |
| Provenance | None | "Answered from memory" label, a visible memory trace, and a post-hoc source check |

**Options ruled out**

- **OpenAI fine-tuning as the Memory model.** OpenAI is winding the platform down. It is closed
  to new users, no organisation can start a training job after 2026-12-15, `gpt-4.1-nano` shut down
  on 2026-10-23, and `gpt-4.1-mini` fine-tunes shut down on 2027-01-14
  ([deprecations](https://developers.openai.com/api/docs/deprecations),
  [SFT guide](https://developers.openai.com/api/docs/guides/supervised-fine-tuning)).
- **Workers AI LoRA as the default host.** This would keep everything on Cloudflare, with no new
  vendor and free beta pricing. But the only LoRA base not deprecated (as of 2026-11-20) is
  `mistral-7b-instruct-v0.2`. Adapters are LoRA-only (rank ≤ 32), and the paper finds LoRA weaker
  than full SFT. It stays as the fallback if Raj vetoes a new vendor (§12).
- **Serving from the Mac mini.** It is an M4 with 16 GB, shared with other agents. On 2026-11-27 it
  ran out of memory twice and had no OpenAI key. Production must not depend on a home machine,
  and even the Gate 0 spike needs a machine with memory headroom and a key.

## 3. Architecture

```
offline (scripts/memo/, run by hand)                 online (Cloudflare Worker)
────────────────────────────────────                 ──────────────────────────
register.json + source_chunks (cnsc, current,        Engine bar ── engine=memo ──► /api/knowledge-hub/memo
  rights-cleared)                                      (zustand, persisted)         withGuard (own limits)
   │ memo:synth  5-step QA synthesis                                                 validate + jailbreak screen
   │             leakage filter vs evals/*.jsonl                                     cache (engine-versioned key)
   ▼                                                                                 Executive protocol
data/memo/<version>/train.jsonl (gitignored)                                          ├─ grounding     ─► Memory ×≤1
   │ train (GPU host, MeMo repo scripts @ pinned                                      ├─ entity id     ─► Memory ×≤3
   │        commit, Qwen2.5-1.5B full SFT)                                            ├─ answer seeking ─► Memory ×≤4 (parallel)
   ▼                                                                                  └─ synthesis (stream, StreamingGuard)
private weights ─► vLLM OpenAI-compatible server                                     post-hoc source check (existing retrieval)
                   on a scale-to-zero GPU host  ◄──── HTTPS + bearer (server-only) ──┘
```

The RAG route `app/api/knowledge-hub/query` stays byte-for-byte unchanged. MeMo gets its own route,
so it has its own rate limits, logs and failure modes. The client picks the endpoint at send time
from the engine store, the same way it reads the source scope at send time
(`lib/sources/scope-store.ts`, `currentScopeBody`). Use AI SDK
`prepareSendMessagesRequest` returning `api` if the installed `ai` version supports it. Otherwise
route inside `chatFetch` in `components/knowledge-hub/KnowledgeHubRuntimeProvider.tsx`.

**New files** (names are suggestions; keep the pure logic in testable modules):

- `lib/knowledge-hub/memo/config.ts`: flags and allowlists. It has a `getMemoStatus()` that
  returns `off | on | misconfigured`.
- `lib/knowledge-hub/memo/client.ts`: the Memory endpoint call. HTTPS only, URL from env only, a
  per-call timeout and a whole-run deadline.
- `lib/knowledge-hub/memo/protocol.ts`: a pure three-stage orchestrator over injected `ask` and
  `executive` functions, so it can be tested with fakes.
- `lib/knowledge-hub/memo/handler.ts`: the stream writer, cache, logging and post-hoc check.
- `lib/knowledge-hub/memo/sanitize.ts`: strips citation-shaped strings (`[REGDOC-… §…]`,
  `[[S1]]`, `[NSCA §…]`) from MeMo output.
- `app/api/knowledge-hub/memo/route.ts`: binds the handler to `withGuard({ route: "knowledge-hub/memo" })`.
- `lib/knowledge-hub/engine-store.ts`: the persisted engine choice. Model it on `scope-store.ts`,
  including `skipHydration`.
- `components/knowledge-hub/EngineBar.tsx`, `MemoTrace.tsx`, and an engine badge on assistant
  messages.
- `scripts/memo/synth.ts`, `scripts/memo/leakage.ts`, `scripts/memo/train/README.md` (plus the
  config), and `scripts/memo/smoke.ts`.
- `MEMO_EXECUTIVE_*` prompts in `lib/prompts.ts`, with their own `PROMPT_VERSION_MEMO`.

## 4. Invariants

- **I13.1** With `KH_MEMO_ENGINE` unset or `off`, the app is unchanged: no engine bar, no new
  request field, and the RAG route doesn't change. With it on and RAG selected, RAG answers are
  byte-identical to today's.
- **I13.2** A MeMo answer never shows a citation as verified. Citation-shaped strings from the
  Memory model or Executive are stripped before streaming. Post-hoc sources go in their own stream
  part (`data-memo-check`), never `data-sources`, so citation chips can't resolve against them.
- **I13.3** The engine choice is a request, not a grant. If MeMo is requested while off,
  misconfigured or unreachable, the user gets a deterministic notice with a one-click "Use vector
  search" switch. There is no silent fallback and no model call.
- **I13.4** The Memory endpoint URL and key are server-only Worker secrets. They never come from
  the request and are never sent to the client. The endpoint must be HTTPS. Calls have a timeout,
  and a whole-run deadline (default 45 s) ends the run with a clear message.
- **I13.5** Memory answers are untrusted data to the Executive. They are delimited the way
  `lib/context-envelope.ts` delimits chunks. The final text passes through `StreamingGuard`, and
  the jailbreak screen runs before any model call, exactly as on the RAG route.
- **I13.6** Only current, rights-cleared, full-text CNSC documents train the model, selected from
  `corpus/register.json`. No draft, superseded or link-only entry is used. Weights stay private and
  are never published.
- **I13.7** No question text from `evals/*.jsonl` appears in the training data, and near-duplicates
  are filtered too (§9). The leakage check runs before every training run, and its report is
  committed.
- **I13.8** Spend is bounded. The route has its own `LIMITS` entry, tighter than chat's because each
  answer costs several Executive calls. Memory and Executive call budgets are hard caps. Every
  OpenAI call goes through `recordOpenAICall`. The GPU host has a maximum worker count.
- **I13.9** UI follows `CLAUDE.md`: canonical token utilities only, both themes, phone-first
  (390 px down to 360 px), touch targets ≥ 44 px, and sentence-case copy.

## 5. Delivery sequence and gates

| Gate | Deliverable | Release check |
|---|---|---|
| 0. Spike (about $5) | Synthesize QA for 2 REGDOCs; train a small model (LoRA on Qwen2.5-1.5B or a full fine-tune of 0.5B) on a machine with memory headroom and an OpenAI key, or on a briefly rented GPU (not the Mac mini as it is today, §2); serve it OpenAI-compatibly; run the protocol from `scripts/memo/smoke.ts` on the golden questions for those 2 documents. | The pipeline runs end to end. Closed-book Memory accuracy, protocol accuracy, call counts and latency are recorded in the PR. A go/no-go note goes to Raj. |
| 1. Data | Full CNSC synthesis, run through the register rights gate. Dedupe. Leakage filter. Dataset card listing counts per step and document, token totals and spend. | Zero leakage hits. Every pair traces to a current, rights-cleared document. Spend is within the cap Raj sets. |
| 2. Train + host | Qwen2.5-1.5B-Instruct full SFT on a rented GPU, using the MeMo repo's scripts at a pinned commit. A vLLM OpenAI-compatible server on a scale-to-zero GPU host with bearer auth. | `/v1/models` health passes. Warm and cold p50/p95 latency measured. Closed-book accuracy on the golden set is at least the Gate 0 number. |
| 3. Engine server | The MeMo route, protocol, sanitizer, post-hoc check, cache, logs and limits, all behind `KH_MEMO_ENGINE`. Built against a fake Memory endpoint first, so it can run in parallel with Gates 1–2. | Unit tests for protocol budgets, the sanitizer, notices and the deadline. RAG answers stay byte-identical. The §9 eval passes the ship bar. |
| 4. Engine bar UI | The engine bar, per-message engine badge, memory trace, post-hoc sources panel, warming/notice states, and an Artifact-mode note. | `test:frontend` is extended and green. Screenshots in light and dark at 390 px and desktop. Keyboard and screen-reader pass. |
| 5. Rollout | Flag on in a deployed preview, then in prod. | Raj's explicit yes for each deploy. Smoke on the deployed Worker: a MeMo answer, a notice when the endpoint is down, and RAG unchanged. |

## 6. Request and stream contract

- **Request.** `POST /api/knowledge-hub/memo` takes the same `UIMessage[]` body as chat.
  `engine` is implied by the route. A `scope` field, if sent, is ignored: MeMo answers from CNSC
  only, and the UI says so.
- **Stream parts**, in order:
  1. `data-engine`: `{ engine: "memo", label, memoryModelVersion, executiveModel }`. This is what
     the per-message badge renders. Saved threads keep it, so mixed-engine threads stay honest.
  2. `data-memo-trace`, updated as the stages run: `{ stage, question, answer }[]`, with answers
     truncated to 280 characters. This lets the user see what the Memory model recalled.
  3. Answer text, streamed through `StreamingGuard` after `sanitize.ts`.
  4. `data-memo-check`: the existing retrieval for the active corpus mode (legacy `retrieveChunks`,
     or v2 `retrieveForScope` pinned to CNSC), run on the question plus the answer. It uses the
     same chunk/source shape so `SourcesPanel` can render it, under the heading "Passages found
     after answering, not used to write it".
  5. Notices: `data-engine-notice` `{ reason: "disabled" | "unreachable" | "deadline" | "abstain", switchTo: "rag" }`.
- **Abstain.** If the Memory answers are empty, contradictory or off-topic, return the canonical
  out-of-scope line (`KNOWLEDGE_HUB_OUT_OF_SCOPE`) and skip synthesis. Negative rejection is the
  metric most at risk (§9).
- **Cache key.** `kh:memo:${PROMPT_VERSION_MEMO}:${memoryModelVersion}:${executiveModel}:${query}`.
  Cache only clean answers: no guard trip, no notice, no deadline. Regenerate bypasses and
  invalidates the entry, as on the chat route.
- **Logs** (`ctx.logFields`, never query or answer text): `engine`, `memo_calls`,
  `executive_calls`, `memo_ms`, `cold_start`, `abstained`, `deadline_hit`, `check_top_sim`.
- **Cloudflare subrequests.** A worst-case run makes about 25 outbound calls (about 8 Memory, 6
  Executive, embeddings, an RPC and Redis). Stay well under the plan's per-request subrequest cap;
  check the cap on the account's plan.

## 7. Executive protocol (adapted)

1. **Grounding.** The Executive splits the question into at most 3 self-contained sub-questions.
   One batched Memory call each, in parallel.
2. **Entity identification.** If the question names no document or concept unambiguously, the
   Executive narrows it down over at most 3 rounds (the paper allows 7).
3. **Answer seeking.** Up to 4 Memory questions, in parallel, targeting the facts the final answer
   needs.
4. **Synthesis.** The Executive writes from the Memory answers only. It names documents in prose
   ("REGDOC-2.3.4 sets out…") but never in citation brackets. It says plainly when memory was
   uncertain, keeps the requirement/guidance wording rules from `KNOWLEDGE_HUB_SYSTEM`, and
   abstains when the Memory answers don't support an answer.

Budgets come from env (`KH_MEMO_MAX_MEMORY_CALLS`, default 8) and are clamped server-side.
Sub-questions are model output and also untrusted: cap their length and strip markup before
sending them to the Memory model.

## 8. The engine bar (UI)

- **Placement.** Full width at the top of the Knowledge Hub surface. It replaces the current h-10
  hint strip in `components/knowledge-hub/KnowledgeHubShell.tsx`, and is visible in both Chat and
  Artifact modes so it never moves. It is not added to the app-wide `AppShell` header: the Generator
  doesn't retrieve anything.
- **Shape.** A `<fieldset>` with a visually hidden legend ("Answer engine") and two large native
  radio cards. Native radios give arrow-key navigation and screen-reader semantics without the
  biome role-on-div issue `ModeToggle.tsx` works around. Each card is at least 56 px tall on phones
  and has an icon, a name, a one-line description and a status chip:
  - **Vector search (RAG)**: "Finds the passages, then answers. Every claim cites a section."
    Chip: "Cites sources".
  - **MeMo memory model**: "Answers from a small model trained on the REGDOCs. Research preview."
    Chip: "Experimental · no live citations". An info popover credits the paper (NUS · MIT CSAIL
    · A\*STAR, 2026) with an arXiv link.
- **States.**
  - Selected: `border-brand ring-2 ring-brand/30 bg-surface-2 text-fg`. Avoid white-on-brand fills,
    which are risky across themes.
  - Unselected: `border-border bg-surface text-fg-muted`.
  - When MeMo is selected and the endpoint is cold, the card shows "Warming up — first answer can
    take up to a minute".
  - In Artifact mode the MeMo card is disabled with "Artifacts use vector search".
  - When MeMo is selected, the scope picker shows "CNSC only" and is disabled.
- **Phone.** Two cards side by side, 50% each. Descriptions are hidden below `sm`, and the chips
  stay visible.
- **Per-message badge.** Each assistant message shows "Vector search" or "MeMo" (from
  `data-engine`; legacy messages default to "Vector search"). MeMo messages show a collapsible
  "What the memory model recalled" trace, plus the post-hoc sources panel.
- **Persistence.** zustand `persist` (`kh-engine`, `skipHydration`, rehydrated after mount like the
  scope store). The server re-checks every request, per I13.3.
- **Flag off.** The bar is not rendered at all (I13.1). A teaser that does nothing is a dead
  control.

## 9. Evaluation

- **Harness.** Extend `scripts/rag-eval` with `--engine rag|memo`, which selects the endpoint in
  `answer.ts` and parses the new parts. Reuse the datasets: `rag-golden` (92), `rag-ooc-probes`
  (37), `rag-paraphrases` (60) and the CNSC battery `knowledge-hub` (32). Run both engines on the
  same questions in the same session, with the same judge.
- **Metrics.**
  - Answer correctness against the gold chunk. The faithfulness judge scores against the *gold
    chunks*, because MeMo has no envelope.
  - Negative rejection on the OOC probes.
  - Citation leakage (any bracket citation in a MeMo answer counts as a failure).
  - p50/p95 latency, warm and cold.
  - Dollars per question.
  - Closed-book Memory accuracy (the Memory model alone on the golden questions). This separates
    "the model didn't learn it" from "the protocol didn't ask for it".
- **Leakage filter.** Drop any synthesized question whose normalized text matches an eval
  question, or whose embedding cosine with one is ≥ 0.92. Report the count dropped.
- **Report.** Commit `evals/memo-vs-rag-report.md` with an honest side-by-side, including where
  MeMo loses.
- **Proposed ship bar** (Raj may change it):
  - Negative rejection ≥ 95% (RAG today: 37/37).
  - Zero citation leaks.
  - Warm p95 ≤ 30 s.
  - Correctness is reported, not gated. It's a comparison demo, but Raj decides whether a weak
    showing goes in front of NPX.

## 10. Cost and latency (estimates, to verify in Gates 0–2)

- **Synthesis.** About 3.8k chunks × 5 steps, roughly 20–60M tokens on a mini-class model, so
  about $5–30 at `gpt-6-luna` prices ($0.10 in / $0.50 out per 1M; it's a reasoning model,
  so measure the reasoning tokens). Step 5 (cross-document) grows quadratically, so limit it to documents in the same
  REGDOC family.
- **Training.** 1.5B full SFT on about 100–300k pairs × 2 epochs is a few GPU-hours on one H100,
  likely under $30 at typical rental rates. (The paper's 14B setup is hundreds of GPU-hours.)
- **Hosting.** Scale-to-zero costs nothing idle. Each question uses a few GPU-seconds. Cold starts
  of tens of seconds are why the UI has a warming state. An always-warm GPU would cost hundreds of
  dollars a month, which the demo doesn't need.
- **Per question.** About 4–6 Executive calls plus up to 8 Memory calls, so roughly 5–8× the
  OpenAI tokens of a RAG answer and about 5–20 s warm. That is why the route needs its own, tighter
  limits.

## 11. Risks

- **Confident wrong answers on regulatory questions.** Mitigated by the experimental label, the
  abstain path, the negative-rejection bar, the visible trace, and the post-hoc check.
- **Outdated editions baked into weights.** A database row can be deleted, but weights can't
  forget. Train on current editions only, and retrain when an edition changes (the register's
  180-day recheck cadence applies).
- **Model retirement.** `gpt-4o-mini`, `gpt-4.1` and `gpt-4.1-mini` shut down on 2027-01-14
  (OpenAI names `gpt-6-luna` as the replacement). That affects the whole app, not just this phase,
  and is planned separately in `docs/openai-model-migration.md`. Keep the Executive and synthesis models configurable.
- **Corpus extraction through the model.** A memory model can repeat training text. Rate limits,
  output caps and private weights bound this. It also extends the open CNSC rights question (R1).
- **Vendor outage or cold start.** Answered by the notice with one-click switch to RAG (I13.3), a
  health check, and the warming state.
- **Cost abuse.** Answered by a separate, tighter rate limit, hard call budgets, the GPU host's
  maximum workers, and the existing circuit breaker.

## 12. Open questions for Raj

1. Go ahead with a scaled-down MeMo (1.5B memory model) as an experimental comparison mode, rather than a faithful 14B reproduction?
2. Which GPU host (a new paid vendor): Modal, RunPod Serverless or Hugging Face Endpoints — or Workers AI LoRA (no new vendor, weaker model)?
3. What spend cap for Gates 0–2 (estimate under $50), and where should the Gate 0 spike run, given the Mac mini's memory and missing OpenAI key?
4. Does training a model on full CNSC text fit your R1 rights reading, given the weights stay private?
5. Train on current CNSC editions (Phase 12's v2 collection, recommended) even while prod RAG still serves the legacy corpus?
6. Ship bar: is ≥95% negative rejection with correctness only reported (not gated) the right bar for showing MeMo to NPX?
