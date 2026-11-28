# Best-practices corpus: 26 CNSC guidance REGDOCs

PR #15 adds 26 CNSC regulatory documents, mostly guidance, so the assistant can
answer "how do I comply" questions (waste storage, environmental monitoring,
dosimetry, fitness for duty) and not only "what does REGDOC-X say". Together they
cover every Safety and Control Area.

They go into the Phase 12 source register (`corpus/register.json`, version
`2026-11-27.1`), not the legacy `regdoc_chunks` table. **Production is unchanged.**
Prod serves the legacy path, and these documents reach users only when the
Phase 12 hosted rollout publishes the register (`docs/phase-12-sources.md` §5),
which needs Raj's go-ahead.

## What's in the register

| | Documents |
|---|---|
| Text (25) | REGDOC-1.6.2, 2.1.2, 2.11, 2.11.1 Vol. II, 2.11.1 Vol. III, 2.11.2, 2.14.1 Vol. I, 2.14.1 Vol. II, 2.2.1, 2.2.3 Vol. I, 2.2.3 Vol. III, 2.2.4 (Vol. I), 2.2.4 Vol. II, 2.3.1, 2.3.3, 2.4.2, 2.4.3, 2.4.4, 2.4.5, 2.6.1, 2.6.2, 2.7.2 Vol. I, 2.7.2 Vol. II, 2.7.3, 2.9.2 |
| Link only (1) | REGDOC-2.12.2 (2013): no Open Government Licence dataset lists it, so the "unknown rights → metadata + link" rule applies. A replacement is in consultation. |

- **Edition and status:** each URL was checked against CNSC's published-documents
  list on 2026-11-27. The published month is in `published_date`.
- **Rights:** each text entry records its own Open Government Licence – Canada
  dataset, the PDF's reproduction notice and the Canada.ca terms. It uses the same
  R1 reading as the other CNSC documents, which is still a 👤 decision.
- **Pinned text:** `bun run sources:fetch --pin` recorded each document's
  extracted-text hash. `sources:publish --dry-run` passes the quality gate for all
  25 documents and produces 1,802 chunks.
- **Nothing is dropped:** the shared CNSC adapter keeps the Preface and §1.3, which
  PR #15's old fetcher removed by title. Some §1.3 passages are gold evidence. That
  fetcher is deleted, along with its git-ignored manifest.
- **Volume names:** Volume I takes the bare id (`REGDOC-2.7.2`), as REGDOC-2.11.1
  already did. Later volumes are `REGDOC-2.7.2-VolII`, the form the query parser
  extracts. REGDOC-2.2.3 keeps `-VolI`, because its bare id is CNSC's separate
  Radiation Safety Officers document.

## Transport rule

A question that doesn't mention transport, and doesn't name REGDOC-2.14.1, doesn't
search REGDOC-2.14.1's two volumes. Transport words are transport, ship(ment),
package, consignment, carrier, conveyance, in transit, courier, PTNSR, TDG and
dangerous goods. The rule is in `lib/sources/topic-scope.ts`, `retrieveForScope`
applies it to chat and artifact answers, and `test:sources` tests it.

The reason: on the legacy test corpus, those volumes took four of the eight
snippets for "radiation protection requirements for workers" (golden h006), and
the REGDOC-2.7.1 chunk that answers it ranked ninth. A score penalty was tried
offline and didn't recover it, so this is an exclusion instead.

## Evidence so far

**Measured on the legacy table (July and September; `evals/best-practices-eval-results.json`).**
On the 92 golden questions, loading the 26 documents moved hit@8 from 96.7% to
91.3%. About 15 questions got worse and none improved. Dropping title-matched
front matter recovered half of that (93.5%). Consolidating the shared series
overview recovered none of it. The 18 best-practice probes found the expected
document in the top 8 for 16 of them.

These numbers motivated the transport rule. They don't carry over to v2, which has
a different table, chunking that keeps every section, and named-document fetches.

**Offline on this branch.** `test:sources` passes, including the new transport and
volume-name checks. Two checks were confirmed to fail without the rule. Lint and
`tsc` are clean.

**Not yet run: everything that embeds.** That covers the local publish, audit,
parity, recall, calibration, the CNSC battery and `probe:bp`. The session that
moved this PR onto v2 had no OpenAI key.

## Before the hosted publish

Run this on an isolated local stack. Every script refuses a non-loopback URL
without `--force`, and exported variables take precedence over `.env.local`.

```bash
bun run db:local
export NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321
export SUPABASE_SERVICE_ROLE_KEY="$(bunx supabase status -o env | grep '^SERVICE_ROLE_KEY=' | cut -d'"' -f2)"
# OPENAI_API_KEY comes from .env.local or the environment.

bun run sources:fetch                    # verify the pinned texts (downloads any missing)
bun run sources:publish                  # ~1.8k new chunks, about $0.12 of embeddings
bun run sources:audit --pages            # must report 0 fails
bun run sources:parity                   # nothing lost in the unchanged group
bun run sources:recall                   # must PASS
bun run sources:calibrate                # CNSC gate still separates in-scope from off-topic
bun run eval:sources --suite cnsc --corpus v2 --repeat 3
bun run probe:bp                         # 17 probes; expected doc in the top 8
```

The gate is no CNSC battery regression against `docs/phase-12-sources.md` §4
(v2 means over 9 runs: ship 17.6 of 20, hard 9.9 of 12). In particular, check that
h006-style worker questions now cite REGDOC-2.7.1. Raj reviews the numbers, and
only then does the hosted rollout run, publishing these documents together with
the rest of the register.

## Not in this corpus

- **NRC:** Phase 12 published NRC from official copies (`corpus/register.json`).
  PR #15's 15 staged NRC files aren't needed.
- **IAEA:** link-only. Their terms allow attributed excerpts, not stored full
  text. Asking for permission is a 👤 item in `PLAN.md`.
