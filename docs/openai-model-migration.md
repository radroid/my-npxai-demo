# OpenAI model migration before the 2027-01-14 shutdown (planned 2026-11-28)

OpenAI shuts down every chat model this app uses on **2027-01-14**. This file is the plan to move
off them. Read it with `PLAN.md` ("Needs human decision") and `TODO.md` ("OpenAI model
migration"). Nothing is changed yet. Code work waits on Raj's model choice (§7). The facts below
come from OpenAI's [deprecations](https://developers.openai.com/api/docs/deprecations),
[pricing](https://developers.openai.com/api/docs/pricing) and
[gpt-6-luna](https://developers.openai.com/api/docs/models/gpt-6-luna) pages, read 2026-11-28.

## 1. What's retiring and where we use it

| Model (snapshot in the table) | Used for | Shutdown | OpenAI's replacement |
|---|---|---|---|
| `gpt-4o-mini` (`-2024-07-18`) | Every Knowledge Hub answer (legacy and v2), Generator reports, thread titles | 2027-01-14 | `gpt-6-luna` |
| `gpt-4.1` (`-2025-04-14`) | Artifact explainers | 2027-01-14 | `gpt-6-luna` |
| `gpt-4.1-mini` | `KH_V2_CHAT_MODEL` allowlist option | 2027-01-14 | `gpt-6-luna` |
| `gpt-4.1-nano` | `KH_V2_CHAT_MODEL` allowlist option | **already shut down 2026-10-23** | `gpt-5.6-luna` |
| `gpt-4o` (`-2024-08-06`, `-2024-11-20`) | Eval judge default (`EVAL_JUDGE_MODEL`) | 2027-01-14 | `gpt-6-luna` |

`text-embedding-3-large` is **not** on the deprecations page, so no re-embedding is needed. The
table lists dated snapshots. It doesn't say whether the bare aliases we send (`gpt-4o-mini`,
`gpt-4.1`) go too, so assume they do. `GET /v1/models` reports a `shutdown_date` to confirm.

**Call sites.** Each passes `max_tokens` and `temperature`:

- `lib/knowledge-hub/query-handler.ts:322` (legacy chat)
- `lib/knowledge-hub/query-v2.ts:312` (v2 chat)
- `app/api/knowledge-hub/artifact/route.ts:289` and `lib/knowledge-hub/artifact-v2.ts:244`
  (artifacts)
- `app/api/generator/turnover/route.ts:149` (Generator)
- `app/api/threads/title/route.ts:66` (titles, `max_tokens: 20`)
- `scripts/rag-eval/openai.ts:158` (judge, `temperature: 0`)

**Model ids** live in `lib/openai.ts` (`OPENAI_MODELS`, `SOURCE_CHAT_MODELS`) and
`scripts/rag-eval/config.ts` (`ANSWERER_MODEL`, hardcoded rather than imported;
`DEFAULT_JUDGE_MODEL`; `PRICES_USD_PER_MTOK`).

## 2. The replacement candidates

Prices are per 1M tokens: input / cached input / output.

- **`gpt-6-luna`**: $0.10 / $0.01 / $0.50.
  - It's a reasoning model. `reasoning_effort` can be `none | low | medium | high | xhigh | max`,
    and the default is `medium`.
  - Context is 1.05M tokens, with up to 128k output.
  - It supports Chat Completions, streaming and structured outputs. Knowledge cutoff is
    2026-05-18.
  - There is no dated snapshot, only the alias.
  - "Chat Completions supports function calling only with `reasoning_effort` set to `none`". We
    don't use function calling.
- **`gpt-5.6-luna`**: $0.20 / $0.02 / $1.20, a reasoning model with a 2026-02-16 cutoff.
  Pricier and older than `gpt-6-luna`, so it is a fallback only.
- **`gpt-6.1-terra`**: $1.00 / $0.05 / $5.00, the mid tier. It's a candidate for artifacts
  (today `gpt-4.1` at $2 / $8) and for the eval judge, which should stay a tier above the
  answerer.
- For comparison, `gpt-4o-mini` is $0.15 / $0.075 / $0.60.

**What OpenAI's pages don't settle**, and Gate 0 must measure:

1. Whether Luna accepts `temperature` and `top_p`. OpenAI says to omit them for its GPT-6.2 models;
   it says nothing about Luna.
2. Whether the cap parameter is `max_tokens` or `max_completion_tokens`.
3. Whether `reasoning_effort: "none"` really yields zero reasoning tokens.
4. The token count against our tokenizer estimates.

Reasoning tokens bill as output and count against the output cap. At the default `medium`, a
20-token title cap would return nothing and the 800-token anon answer cap could truncate. So every
call must set `reasoning_effort` explicitly.

## 3. Plan

**Gate 0 · Parameter probe** (cost well under $0.10). Write `scripts/model-probe.ts`: one tiny
streaming and one non-streaming Chat Completions call per candidate. Try each parameter
combination: `temperature` on and off; `max_tokens` vs `max_completion_tokens`;
`reasoning_effort` `none` and `low`. Record which are accepted, reasoning-token counts,
time-to-first-token, and the `/v1/models` `shutdown_date` for every model we send today. The
probe needs an OpenAI key. The Mac mini had none on 2026-11-27, so run it where Raj's key is.
Commit the probe output as the evidence for Gate 1.

**Gate 1 · One parameter builder, then the swap.**

- Add a pure `chatParams(model, { maxOutputTokens, temperature, effort })` to `lib/openai.ts`.
  It emits the right cap field, sends `temperature` only where Gate 0 showed it's accepted, and
  always sets `reasoning_effort` (default `none` for chat, titles and the Generator). Every call
  site above and the judge use it, so no route branches on model names. Unit-test it against the
  Gate 0 table.
- Change `OPENAI_MODELS.chat` and `.artifact` to Raj's choices. Rebuild `SOURCE_CHAT_MODELS`:
  drop `gpt-4.1-nano` (dead now — setting it fails every v2 request) and `gpt-4.1-mini`, and keep
  only models within the guard's price premise (§4).
- Make `scripts/rag-eval/config.ts` import `ANSWERER_MODEL` from `OPENAI_MODELS.chat`. Move
  `DEFAULT_JUDGE_MODEL` to Raj's choice. Add every new model to `PRICES_USD_PER_MTOK` (`priceUsd`
  already throws on a missing entry). Treat the answerer token *estimates* (`cl100k_base` in
  `answer.ts`) as approximate and label them so in the report.
- Update the tests that pin old ids: `scripts/test-sources.ts` (the override test uses
  `gpt-4.1-mini`), `scripts/test-artifact.ts` and `scripts/test-rag-eval.ts` (`gpt-4o` pricing).
- Update the docs that name models: `README.md` (architecture table and pipeline),
  `.env.example` (artifact default, `KH_V2_CHAT_MODEL` list, judge default), and the `PLAN.md`
  Stack table. Bump `PROMPT_VERSION` and `PROMPT_VERSION_V2` only if a prompt changes. The legacy
  chat cache key has no model in it, but its 30-minute TTL makes stale cross-model hits moot.
  Artifact and v2 keys already include the model.

**Gate 2 · Before/after evals** on the same local corpus, same judge, same session:

- `eval:rag` (golden 92, OOC 37, paraphrases 60)
- `eval:sources` (46 cases plus the CNSC battery, `--repeat 3`)
- `evals:security`
- `test:artifact`
- a blind wrong-authority review like Phase 12's (`docs/phase-12-sources.md` §4)

Many guards were tuned on `gpt-4o-mini`'s habits: prompt rule 2d, `lintAuthority`, the units note,
and fence stripping in the artifact sanitizer. Expect some to need re-tuning, and report every
regression rather than tuning it away silently. Judge the "before" run with the new judge too,
so the judge change doesn't masquerade as an answerer change.

**Gate 3 · Rollout**, with Raj's explicit yes to the deploy. Target mid-December, so a regression
found after deploy still has weeks of runway. The hard deadline is 2027-01-14, and holidays sit in
between. Smoke chat, artifact, Generator and titles on the deployed Worker. The Phase 12 hosted
rollout is independent: either order works.

## 4. Spend guard

The guard counts calls, not dollars (`GLOBAL_DAILY_CAP = 2000` in `lib/guard.ts:12`, mirrored in
`scripts/rag-eval/headroom.ts`). The degraded backstop's caps assume an anon answer costs about
$0.0015 on `gpt-4o-mini`: about 6k tokens in and 800 out.

- On `gpt-6-luna` with `reasoning_effort: "none"`, the same answer is about $0.0006 + $0.0004 ≈
  $0.001. That's cheaper, so the caps can stay as they are.
- With reasoning on, output could grow several-fold. That's why the default is `none` and Gate 0
  measures it.
- An artifact moving from `gpt-4.1` ($8 output) to Luna or Terra gets cheaper at the same 3,000-token
  cap. The cap must cover reasoning tokens if effort isn't `none`.
- Re-word the `SOURCE_CHAT_MODELS` premise from "priced at or below gpt-4.1-mini" to a price
  ceiling in dollars, and update the backstop comment's arithmetic to the new model.

## 5. Risks

- **Behaviour drift on the regulatory guards** (authority, units, refusals). Gate 2 exists for
  this. A blind review decides, not aggregate scores alone.
- **Unknown parameter support.** Gate 0 replaces guesses with a table, and `chatParams` keeps the
  answer in one place.
- **Alias-only model.** `gpt-6-luna` has no dated snapshot, so OpenAI can change it under us. Log
  the `model` field returned in each response so drift is visible.
- **Latency.** A reasoning model's time-to-first-token is longer even at low effort. The streaming
  indicator covers it, but measure p95 in Gate 0.

## 6. Out of scope

Moving off OpenAI, changing embeddings, and the MeMo plan (PR #18). MeMo's Executive will follow
whatever model this migration picks.

## 7. Open questions for Raj

1. Answers, Generator and titles on `gpt-6-luna` with reasoning off (recommended), or another model?
2. Artifacts on `gpt-6-luna` (cheapest) or `gpt-6.1-terra` (stronger, still cheaper than today's `gpt-4.1`), decided by a Gate 2 A/B?
3. Eval judge on `gpt-6.1-terra`, one tier above the answerer as today?
4. Who runs the Gate 0 probe and evals, since the Mac mini has no OpenAI key? And is a mid-December deploy target right?
