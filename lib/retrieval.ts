// Knowledge Hub retrieval pipeline (Appendix D.3) — extracted verbatim from
// app/api/knowledge-hub/query/route.ts so the artifact route can reuse the
// exact same machinery. Pure move (invariant I1.10): zero logic, constant,
// or threshold changes; every calibration comment travels with its constant.
// Next.js route files cannot export non-handler symbols, which is why the
// shared pipeline lives here in lib/.

import type OpenAI from "openai";
import type { RetrievedChunk, SourceMeta } from "./context-envelope";
import { type GuardedHandlerArgs, recordOpenAICall } from "./guard";
import { EMBEDDING_DIMENSIONS, OPENAI_MODELS } from "./openai";
import type {
	CollectionId,
	DocumentKind,
	DocumentStatus,
	LegalForce,
} from "./sources/catalog";

// D.3 fallback thresholds. Calibrated 2026-04-17 against scripts/probe-sims.ts:
// LOW_SIM_OOS=0.40 lets single-word corpus-relevant queries (Q20 "turnover" at
// 0.426) through while still catching OOS/adversarial (<0.33 on current corpus).
// MIN_CHUNK_SIM=0.35 drops low-relevance glossary chunks (Q19 regression: a
// REGDOC-3.6 chunk at 0.32 was being cited instead of the on-topic top-1).
export const LOW_SIM_OOS = 0.4;
export const LOW_SIM_DISCLAIMER = 0.35;
// Retrieve a wider pool (RPC caps at 20) so that when the user names a
// specific REGDOC the doc-mention reranker below can surface chunks from
// that doc even if they don't win on pure cosine sim against a crowded
// corpus. Final envelope is trimmed to ENVELOPE_CHUNKS chunks.
export const MATCH_COUNT = 20;
// Envelope stays at 8 to keep the LLM focused on the strongest chunks —
// larger envelopes (tested at 12) caused the model to paraphrase more
// aggressively and miss verbatim phrases the eval cares about.
export const ENVELOPE_CHUNKS = 8;
export const MIN_CHUNK_SIM = 0.35;
// Score boost applied to a chunk when its regdoc_id appears explicitly
// in the user query. Calibrated so that a named-doc chunk at sim 0.55
// ranks above an unrelated-doc chunk at sim 0.70.
export const NAMED_DOC_BOOST = 0.2;
// v2 named-document fetch (retrieveChunks, source.docRefGroups).
const NAMED_DOC_FETCH_DOCS = 4;
const NAMED_DOC_FETCH_PER_DOC = 2;
// Expansion searches per question. Every eval question in the repo (333,
// legacy and v2) produces at most 4, and for those the expansion list is
// unchanged; the cap only bounds a crafted query that names dozens of
// documents, which would otherwise mean one embedding input and one vector
// scan per mention (legacy included — it is the same cost surface).
export const MAX_EXPANSIONS = 6;
// The binding-presence pass (source.bindingRefs): admit the best binding
// chunk only when it is this close to the top match (and above the OOS
// gate). Measured on the NRC eval questions (2026-10-01): every binding
// chunk within 0.2 was the governing provision — 20.1201 for dose limits
// (gaps 0.007-0.144), 20.1502 for monitoring (0.10-0.13), 20.1301 for
// public dose (0.13); a 0.1 gap would drop the pinned dose-limit question
// back to an all-guidance envelope.
const BINDING_PRESENCE_GAP = 0.2;
// match_source_chunks reads at most doc_refs[1:10].
const DOC_REFS_PER_CALL = 10;

// Recognizes "REGDOC-X.X", "REGDOC-X.X.X", "REGDOC 2.5.2", "NSCA", and the
// multi-volume form "REGDOC-2.11.1-VolII" in user query text. Returns the
// canonical regdoc_id form. The -Vol suffix MUST be captured: without it a
// query naming "REGDOC-2.11.1-VolII" would resolve to the base id
// "REGDOC-2.11.1" (which is Volume I in the corpus) and boost the wrong volume.
const QUERY_DOC_RE =
	/\b(?:REGDOC[\s-]?(\d+(?:\.\d+){1,3}(?:-Vol[IVX]+)?)|(NSCA))\b/gi;

// Concept → REGDOC map for queries that don't name the doc explicitly but
// lean on a CNSC term of art. Used only as a hint for the query-expansion
// retrieval (NOT for the OOS gate) so we can still pull graded-approach
// chunks from REGDOC-3.5.3 when the question's vocabulary is dominated by
// another domain (e.g. waste management → REGDOC-2.11.1).
const CONCEPT_DOC_HINTS: Array<[RegExp, string]> = [
	[/\bgraded approach\b/i, "REGDOC-3.5.3"],
	[/\baction level\b/i, "REGDOC-3.6"],
	[/\bALARA\b/i, "REGDOC-2.7.1"],
	[
		/\b(?:radioactive waste|waste management|waste stream|waste acceptance)\b/i,
		"REGDOC-2.11.1",
	],
];

// "section 48", "§26", "s. 12" style references. Lets us build a tighter
// expansion query ("NSCA §48 offences") that pulls statutory text which
// embeds very weakly against verbose natural-language questions.
const QUERY_SECTION_RE = /(?:§|\bsection\s+|\bs\.\s*)(\d+(?:\.\d+){0,3})\b/gi;

// v2 (multi-source) document references, keyed by the collection whose
// doc_ref grammar they produce. Each canonical form below is exactly the
// `doc_ref` the source register stores for that document, so a mention can
// boost its chunks the same way a REGDOC mention boosts CNSC chunks.
//   NRC:  "RG 1.21", "NUREG-1575", "10 CFR 20.1201" — or a whole part,
//         "10 CFR 20", which boosts every provision in that part.
//   ONR:  "ONR SAPs", "NS-TAST-GD-005".
//   EU:   "Directive 2009/71/Euratom".
const V2_DOC_PATTERNS: Array<{
	collection: CollectionId;
	re: RegExp;
	canon: (m: RegExpMatchArray) => string;
}> = [
	{
		collection: "nrc",
		re: /\b(?:RG|Reg(?:ulatory)?\.?\s+Guide)\s?(\d{1,2}\.\d{1,3})\b/gi,
		canon: (m) => `RG ${m[1]}`,
	},
	{
		collection: "nrc",
		re: /\bNUREG[\s-]?(\d{3,4})\b/gi,
		canon: (m) => `NUREG-${m[1]}`,
	},
	{
		collection: "nrc",
		re: /\b10\s*C\.?F\.?R\.?\s*(?:Part\s+|§\s*)?(\d{1,3})(?:\.(\d{1,4}))?\b/gi,
		canon: (m) => (m[2] ? `10 CFR ${m[1]}.${m[2]}` : `10 CFR ${m[1]}`),
	},
	{
		collection: "onr",
		re: /\b(?:SAPs|Safety Assessment Principles)\b/gi,
		canon: () => "ONR SAPs",
	},
	{
		collection: "onr",
		re: /\bNS-TAST-GD-(\d{3})\b/gi,
		canon: (m) => `NS-TAST-GD-${m[1]}`,
	},
	{
		collection: "eu",
		re: /\bDirective\s+(\d{4})\/(\d{1,3})(?:\/Euratom)?\b/gi,
		canon: (m) => `Directive ${m[1]}/${m[2]}/Euratom`,
	},
];

// `collections` undefined = the legacy CNSC-only corpus: byte-identical to
// the pre-Phase-12 extractor. Defined = the v2 corpus: CNSC grammar and CNSC
// concept hints apply only when CNSC is in scope (an NRC-scoped answer must
// never be told it "spans REGDOC-2.7.1"), and each other collection's
// grammar only when that collection is in scope.
function extractMentionedDocs(
	query: string,
	collections?: readonly CollectionId[],
	withConceptHints = true,
): Set<string> {
	const out = new Set<string>();
	const cnscInScope = !collections || collections.includes("cnsc");
	if (cnscInScope) {
		for (const m of query.matchAll(QUERY_DOC_RE)) {
			if (m[1]) out.add(`REGDOC-${m[1]}`);
			else if (m[2]) out.add("NSCA");
		}
		if (withConceptHints) {
			for (const [re, doc] of CONCEPT_DOC_HINTS) {
				if (re.test(query)) out.add(doc);
			}
		}
	}
	if (collections) {
		for (const p of V2_DOC_PATTERNS) {
			if (!collections.includes(p.collection)) continue;
			for (const m of query.matchAll(p.re)) out.add(p.canon(m));
		}
	}
	return out;
}

/**
 * Documents the question NAMES ("10 CFR 73.54", "REGDOC-2.3.4") — the
 * mentions without the concept hints, which are inferred, not named. The v2
 * envelope uses this to tell the model which named documents have no
 * snippet, so it says so instead of attributing to them.
 */
export function extractNamedDocs(
	query: string,
	collections: readonly CollectionId[],
): string[] {
	// The same grammar as extractMentionedDocs (without concept hints), but
	// ordered by where each document appears in the question: the named-doc
	// fetch is capped, and the cap must drop the LAST-named documents, not
	// whichever pattern happens to be checked last.
	const found: Array<{ doc: string; at: number }> = [];
	if (collections.includes("cnsc")) {
		for (const m of query.matchAll(QUERY_DOC_RE)) {
			if (m[1]) found.push({ doc: `REGDOC-${m[1]}`, at: m.index ?? 0 });
			else if (m[2]) found.push({ doc: "NSCA", at: m.index ?? 0 });
		}
	}
	for (const p of V2_DOC_PATTERNS) {
		if (!collections.includes(p.collection)) continue;
		for (const m of query.matchAll(p.re))
			found.push({ doc: p.canon(m), at: m.index ?? 0 });
	}
	return [...new Set(found.sort((a, b) => a.at - b.at).map((f) => f.doc))];
}

// Does a chunk's doc ref satisfy a mentioned ref? Exact match, plus one
// widening: a CFR PART mention ("10 CFR 20") matches every provision in it
// ("10 CFR 20.1201"). Legacy refs (REGDOC-*, NSCA) never start with "10 CFR",
// so on the legacy path this is exactly the old Set.has() check.
// A mention names a document or a family of them: "10 CFR 20" covers
// "10 CFR 20.1201"; "10 CFR 50" also covers "10 CFR 50 App. B"; a
// multi-volume "NUREG-1757" covers "NUREG-1757 Vol. 2".
export function refMatchesMention(ref: string, mention: string): boolean {
	if (ref === mention) return true;
	if (/^10 CFR \d+$/.test(mention)) {
		return ref.startsWith(`${mention}.`) || ref.startsWith(`${mention} `);
	}
	return /^NUREG-\d+$/.test(mention) && ref.startsWith(`${mention} Vol.`);
}

function isMentioned(ref: string, mentioned: ReadonlySet<string>): boolean {
	if (mentioned.has(ref)) return true;
	for (const m of mentioned) {
		if (refMatchesMention(ref, m)) return true;
	}
	return false;
}

function extractMentionedSections(query: string): string[] {
	const out = new Set<string>();
	for (const m of query.matchAll(QUERY_SECTION_RE)) {
		if (m[1]) out.add(m[1]);
	}
	return Array.from(out);
}

// Key regulatory nouns that, when present in the user query, sharpen a
// section-focused expansion enough to pull the right chunk into top-20 —
// "NSCA section 48" alone returns zero NSCA hits, but "NSCA section 48
// offence" puts NSCA §48 at rank 5.
const SECTION_CONTEXT_NOUNS = [
	"offence",
	"offences",
	"requirement",
	"requirements",
	"guidance",
	"plan",
	"report",
	"authority",
];

function pickContextNoun(query: string): string | null {
	const lower = query.toLowerCase();
	for (const n of SECTION_CONTEXT_NOUNS) {
		if (new RegExp(`\\b${n}\\b`).test(lower)) return n;
	}
	return null;
}

// Concept phrases that, when present in the query, should seed an
// extra tight expansion. These cover cases where a multi-part question
// asks about a specific sub-concept buried under a dominant one — e.g.
// "single-failure criterion" living in REGDOC-2.5.2 §7.6.2 even though
// the question headline is about design extension conditions in §7.3.4.
const CONCEPT_EXPANSIONS: Array<{ re: RegExp; seed: string }> = [
	{
		re: /\bsingle[-\s]failure criterion\b/i,
		seed: "single-failure criterion safety groups",
	},
	{
		re: /\bCanada Labour Code\b/i,
		seed: "Canada Labour Code federal acts regulations",
	},
	{
		re: /\bwaste acceptance criteria\b/i,
		seed: "waste acceptance criteria chemical physical radiological",
	},
	{
		// Splits like #25 that ask about federal vs provincial/territorial reach
		// of legislation — the key chunk (REGDOC-2.8.1 §2) talks about
		// "legislative authority over CHS".
		re: /\bfederal[^.]{0,40}provincial|\bfederal acts and regulations\b/i,
		seed: "legislative authority federal provincial territorial applicable legislation",
	},
];

// Build targeted expansion queries for each mentioned doc. Shapes:
//   1. NARROW "<doc> section <N> <context-noun>" per mentioned section —
//      the minimal form plus one concept noun from the user query pulls
//      statutory text (NSCA §48: "Every person commits an offence who…")
//      to rank ~5 whereas the verbose forms push it below 20.
//   2. CONCEPT "<doc> <concept-seed>" — one per matched CONCEPT_EXPANSIONS
//      rule; surfaces deep sections like REGDOC-2.5.2 §7.6.2 that a
//      doc+question expansion alone can't reach.
//   3. BROAD "<doc> <query>" — catches chunks that discuss the topic
//      without matching the section-focused form.
function buildExpansions(
	query: string,
	docs: Set<string>,
	sections: string[],
	named: ReadonlySet<string> = docs,
): string[] {
	if (docs.size === 0) return [];
	const noun = pickContextNoun(query);
	const conceptSeeds = CONCEPT_EXPANSIONS.filter((c) => c.re.test(query)).map(
		(c) => c.seed,
	);
	const perDoc: Array<{ focused: string[]; broad: string; named: boolean }> =
		[];
	for (const doc of docs) {
		const focused: string[] = [];
		if (sections.length > 0) {
			for (const s of sections) {
				focused.push(
					noun ? `${doc} section ${s} ${noun}` : `${doc} section ${s}`,
				);
			}
		}
		for (const seed of conceptSeeds) focused.push(`${doc} ${seed}`);
		perDoc.push({ focused, broad: `${doc} ${query}`, named: named.has(doc) });
	}
	const out = perDoc.flatMap((d) => [...d.focused, d.broad]);
	// Under the cap (every real question): exactly the historical list. Over
	// it (a crafted or very long multi-document query): each document's
	// BROAD expansion first — documents the question names before ones a
	// concept hint inferred — then focused ones round-robin in the same
	// order (detection order: CNSC REGDOCs, then other collections' ids).
	// Past MAX_EXPANSIONS named documents, the last-detected get none.
	if (out.length <= MAX_EXPANSIONS) return out;
	const order = [
		...perDoc.filter((d) => d.named),
		...perDoc.filter((d) => !d.named),
	];
	const capped = order.map((d) => d.broad).slice(0, MAX_EXPANSIONS);
	for (let i = 0; capped.length < MAX_EXPANSIONS; i++) {
		const round = order.flatMap((d) =>
			i < d.focused.length ? [d.focused[i]] : [],
		);
		if (round.length === 0) break;
		capped.push(...round.slice(0, MAX_EXPANSIONS - capped.length));
	}
	return capped;
}

// ADDITIVE (item-2 PR #8 fix round 2, issue 3 — WALLET): the EXACT list of
// strings retrieveChunks will send to `embeddings.create` for a query — the
// primary query plus every expansion. Pure, offline, network-free, free.
//
// Why this exists. The eval cost accountant cannot observe the dev server's
// internal embedding call, so it used to charge `countTokens(question) *
// EMBED_INPUT_MULTIPLIER` with EMBED_INPUT_MULTIPLIER = 5, documented as
// "1 primary + 4 expansions, above the practical ceiling". It is NOT a ceiling.
// buildExpansions() emits, PER mentioned doc, one NARROW expansion per mentioned
// section + one CONCEPT expansion per matched seed + one BROAD `${doc} ${query}`.
// extractMentionedDocs() can return an unbounded number of docs (every REGDOC the
// query names, plus up to 4 CONCEPT_DOC_HINTS), and each BROAD expansion carries
// the WHOLE query — so a multi-doc question sends far more than 5x the query's
// tokens and the "err-high" factor silently erred LOW on the one spending path
// the eval cannot see. Counting exactly is free, so we count exactly.
//
// retrieveChunks builds its own inputs through this same function, so the eval's
// count and production's call can never drift.
export function embeddingInputsFor(
	query: string,
	collections?: readonly CollectionId[],
): string[] {
	const docs = extractMentionedDocs(query, collections);
	const sections = extractMentionedSections(query);
	const named = extractMentionedDocs(query, collections, false);
	return [query, ...buildExpansions(query, docs, sections, named)];
}

// Doc-diversity pass: when multiple docs are mentioned, seed the envelope
// with the TOP chunk from each mentioned doc before filling by overall
// score. Without this, a single doc's chunks can sweep the top 8 and the
// LLM ends up citing only that one doc (happens for queries like "apply
// the graded approach to radioactive waste management" where 2.11.1's
// chunks dominate and crowd out REGDOC-3.5.3).
function selectDiverseEnvelope(
	sorted: RetrievedChunk[],
	mustInclude: Set<string>,
	k: number,
): RetrievedChunk[] {
	if (mustInclude.size < 2) return sorted.slice(0, k);
	const out: RetrievedChunk[] = [];
	const seen = new Set<number>();
	for (const doc of mustInclude) {
		const top = sorted.find(
			(c) => refMatchesMention(c.regdoc_id, doc) && !seen.has(c.id),
		);
		if (top) {
			out.push(top);
			seen.add(top.id);
			if (out.length >= k) return out;
		}
	}
	for (const c of sorted) {
		if (seen.has(c.id)) continue;
		out.push(c);
		seen.add(c.id);
		if (out.length >= k) break;
	}
	return out;
}

// Thrown when the embedding call or the primary match RPC fails. Callers
// map `stage` back to their route-specific HTTP error responses so the
// chat route's 500 bodies stay byte-identical to the pre-extraction code.
export class RetrievalError extends Error {
	readonly stage: "embedding" | "match";

	constructor(stage: "embedding" | "match", cause?: unknown) {
		super(`retrieval_failed:${stage}`);
		this.name = "RetrievalError";
		this.stage = stage;
		this.cause = cause;
	}
}

// WALLET GUARD (PR #11 fix round 1, B4). A CostCapError means an injected
// accountant hit its spend ceiling and is deliberately aborting the run — it
// MUST propagate through retrieveChunks' tolerant accounting catch below.
//
// Matched BY NAME, never by import: lib/ must not depend on scripts/. Matching
// only the IMMEDIATELY caught error was too shallow — any wrapper (`throw new
// Error("accounting failed", { cause: costCapError })`, an AggregateError from
// a Promise.all, a re-throw that adds context) would present a non-CostCapError
// on top, the check would miss it, retrieval would swallow it, and the eval
// would keep spending past its cap.
//
// So walk BOTH edges an error can hide behind (PR #11 round 2, B7). The round-1
// version claimed to handle an AggregateError and did not: AggregateError puts
// its sub-errors in `.errors`, and its `.cause` is undefined, so a `cause`-only
// walk terminated on the first hop and returned false. `isCostCapError(new
// AggregateError([capErr]))` was a silent miss — i.e. the wallet guard the
// comment advertised did not exist for the exact shape it named. Breadth-first
// over `cause` AND `errors` closes it.
//
// Bounded: a cyclic, adversarially deep, or adversarially WIDE chain must not
// hang the route. Depth 8 is far past any real wrapping depth; the node budget
// stops a 100k-element AggregateError from turning a fail-open catch into a
// stall. A CostCapError buried past either bound is not a shape we produce.
const CAUSE_CHAIN_MAX_DEPTH = 8;
const CAUSE_CHAIN_MAX_NODES = 64;
function isCostCapError(err: unknown): boolean {
	const seen = new Set<unknown>();
	let frontier: unknown[] = [err];
	for (let depth = 0; depth < CAUSE_CHAIN_MAX_DEPTH; depth++) {
		if (frontier.length === 0) return false;
		const next: unknown[] = [];
		for (const current of frontier) {
			if (current === null || current === undefined) continue;
			if (seen.has(current)) continue; // cycle
			if (seen.size >= CAUSE_CHAIN_MAX_NODES) return false;
			seen.add(current);
			if ((current as Error)?.name === "CostCapError") return true;
			const cause = (current as { cause?: unknown })?.cause;
			if (cause !== null && cause !== undefined) next.push(cause);
			// AggregateError (Promise.all / Promise.any rejections) — and anything
			// else that collects sub-errors under `.errors`.
			const nested = (current as { errors?: unknown })?.errors;
			if (Array.isArray(nested)) next.push(...nested);
		}
		frontier = next;
	}
	return false;
}

export interface RetrievalDeps {
	supabase: GuardedHandlerArgs["supabase"];
	openai: OpenAI;
	// ADDITIVE (item-2 DELTA D2): OpenAI-call accounting hook. Defaults to
	// recordOpenAICall — the global daily circuit-breaker increment — so both
	// production routes keep byte-identical behavior without passing anything.
	// The RAG eval harness passes an explicit no-op so direct (non-HTTP)
	// retrieval calls never consume the production GLOBAL_DAILY_CAP budget.
	recordUsage?: (costUsd?: number) => Promise<void>;
}

// D.3 gate values as one bundle so the v2 corpus can calibrate them per
// collection (lib/sources/thresholds.ts). Omitted = the CNSC-calibrated
// constants above, i.e. exactly the legacy behaviour.
export interface RetrievalThresholds {
	oos: number;
	disclaimer: number;
	minChunk: number;
}

export const DEFAULT_THRESHOLDS: RetrievalThresholds = {
	oos: LOW_SIM_OOS,
	disclaimer: LOW_SIM_DISCLAIMER,
	minChunk: MIN_CHUNK_SIM,
};

export interface RetrievalOptions {
	// Envelope size is the ONLY caller-tunable knob: chat keeps its
	// calibrated 8 (ENVELOPE_CHUNKS above); the artifact route passes 12
	// because explainers span more sections than chat answers.
	envelopeChunks: number;
	// ADDITIVE (item-2 DELTA D1): when true, the result carries a
	// RetrievalTrace for eval instrumentation. Neither production route sets
	// this, so their behavior and result shape are unchanged.
	withTrace?: boolean;
	// ADDITIVE (Phase 12): search the multi-source corpus (source_chunks via
	// match_source_chunks) restricted to these collections. Omitted = the
	// legacy CNSC table via match_regdoc_chunks, unchanged.
	source?: {
		collections: readonly CollectionId[];
		includeHistorical?: boolean;
		/**
		 * Register doc_refs of the documents the question NAMES that exist in
		 * these collections, one group per mention ("10 CFR 20" → every
		 * indexed Part 20 provision). One extra search per group (primary
		 * vector, best two chunks) joins the pool, so "What do 10 CFR 20.1201
		 * and … require?" — identifiers, no topic — still retrieves 20.1201's
		 * own text.
		 */
		docRefGroups?: readonly (readonly string[])[];
		/**
		 * The collection's binding documents, set only for a collection that
		 * mixes binding regulations with nonbinding guidance (NRC: 10 CFR +
		 * RGs/NUREGs). A guide's paraphrase of a rule usually out-ranks the
		 * rule's own short text — "compare NRC dose limits" retrieves four
		 * RG 8.29 chunks and no 10 CFR 20.1201 — and the model then states a
		 * "limit" from the guide's ICRP discussion. When the envelope has no
		 * binding chunk, the best one within BINDING_PRESENCE_GAP of the top
		 * match takes the last slot.
		 */
		bindingRefs?: readonly string[];
		/**
		 * doc_refs this question must not search at all (lib/sources/
		 * topic-scope.ts: transport documents for a non-transport question).
		 * Their rows never enter the pool, so they can't take envelope slots
		 * or set the refusal gate's top similarity.
		 */
		excludeDocRefs?: readonly string[];
	};
	// ADDITIVE (Phase 12): per-collection gate values; see DEFAULT_THRESHOLDS.
	thresholds?: RetrievalThresholds;
	// ADDITIVE (Phase 12): vectors for this call's embedding inputs, keyed by
	// input text (from embedTexts over embeddingInputsFor). When every input
	// is present the call makes no embedding request and records no usage —
	// the caller already did both.
	precomputedEmbeddings?: ReadonlyMap<string, number[]>;
}

// One row of match_source_chunks (supabase/migrations/20261001000000_*).
interface SourceMatchRow {
	id: number;
	document_key: string;
	doc_ref: string;
	label: string;
	title: string;
	publisher: string;
	jurisdiction: string;
	collection: CollectionId;
	document_kind: DocumentKind;
	legal_force: LegalForce;
	edition: string | null;
	status: DocumentStatus;
	as_of: string;
	canonical_url: string;
	attribution: string | null;
	section_number: string | null;
	section_title: string | null;
	page_start: number | null;
	page_end: number | null;
	locator_url: string | null;
	chunk_text: string;
	requirement_type: "requirement" | "guidance" | null;
	similarity: number;
}

function fromSourceRow(r: SourceMatchRow): RetrievedChunk {
	const source: SourceMeta = {
		document_key: r.document_key,
		ref: r.doc_ref,
		label: r.label,
		title: r.title,
		publisher: r.publisher,
		jurisdiction: r.jurisdiction,
		collection: r.collection,
		document_kind: r.document_kind,
		legal_force: r.legal_force,
		edition: r.edition,
		status: r.status,
		as_of: r.as_of,
		canonical_url: r.canonical_url,
		page_start: r.page_start,
		page_end: r.page_end,
		attribution: r.attribution,
	};
	return {
		id: r.id,
		regdoc_id: r.doc_ref,
		section_number: r.section_number,
		section_title: r.section_title,
		chunk_text: r.chunk_text,
		url: r.locator_url ?? r.canonical_url,
		requirement_type: r.requirement_type,
		similarity: r.similarity,
		source,
	};
}

// ADDITIVE (item-2 DELTA D1): one entry per candidate chunk in the merged
// pool, in POST-boost rank order. `similarity` is the raw cosine sim the
// pool was merged on; `score` is what the reranker actually sorted by.
export interface TracePoolEntry {
	chunk: RetrievedChunk;
	similarity: number;
	boosted: boolean;
	score: number;
	rankPreBoost: number;
	rankPostBoost: number;
}

// ADDITIVE (item-2 DELTA D1): everything the eval framework needs to score
// retrieval offline — expansion queries used, the full ranked pool with
// pre/post-boost ranks, and the fallback decision the chat route would take.
// `decision` mirrors the CHAT route's branch order: OOS gate on raw-pool
// top-1, then the disclaimer check on the post-filter envelope average
// (which is structurally >= MIN_CHUNK_SIM in the non-OOS branch — kept for
// fidelity, see poolAvgSim above for the live limited-coverage signal).
export interface RetrievalTrace {
	query: string;
	expansions: string[];
	mentionedDocs: string[];
	mentionedSections: string[];
	topSim: number;
	decision: "oos" | "disclaimer" | "normal";
	pool: TracePoolEntry[];
	// ADDITIVE (item-2 PR #8 fix round 2, issue 2).
	stages: RetrievalStages;
	// ADDITIVE (Phase 12): the gate values this retrieval ran with, so replays
	// (deriveEnvelopeAtK et al.) use the same ones. Absent on traces captured
	// before Phase 12 — readers fall back to DEFAULT_THRESHOLDS.
	thresholds?: RetrievalThresholds;
}

// ADDITIVE (item-2 PR #8 fix round 2, issue 2): the pipeline's three DISTINCT
// stages, exposed separately so every retrieval metric reads the list its
// DEFINITION requires — and NAMES it — instead of all of them sharing whichever
// list is most convenient.
//
// Fix round 1 correctly moved the rank-sensitive metrics off the `data-sources`
// frame (whose order is the diversity-reordered envelope, not a ranking) and
// onto this trace. But it then scored them over `pool`, which is the UNFILTERED
// merged candidate list straight out of `match_regdoc_chunks` — a SUPERSET that
// production never surfaces to the model. A metric computed over a pool the
// pipeline never showed anyone does not describe the shipped pipeline.
//
//   rawRankedIds         The merged candidate pool in raw cosine-similarity
//                        order, BEFORE the MIN_CHUNK_SIM filter and BEFORE the
//                        named-doc boost. This is the retriever's unfiltered
//                        candidate set; production NEVER shows it to the model.
//                        Diagnostic only — no reported metric scores it.
//
//   postFilterRankedIds  The same list with MIN_CHUNK_SIM applied, still in
//                        cosine order: the chunks that are ELIGIBLE to reach the
//                        model. This is the honest denominator for a rank metric
//                        (MRR): a chunk below the filter can never be surfaced,
//                        so ranking it credits the retriever with a rank
//                        production discards. EMPTY on the OOS branch — nothing
//                        is eligible there, the route refuses without an
//                        envelope.
//
//   envelopeIds          What the route ACTUALLY feeds the LLM, in prompt order:
//                        post-boost, post-filter, doc-diversity selected, trimmed
//                        to `opts.envelopeChunks`. This is RAGAS's
//                        `retrieved_contexts` — the window whose noise causes the
//                        generation errors context precision exists to measure.
//                        EMPTY on the OOS branch (see envelopeIdsAtK).
export interface RetrievalStages {
	rawRankedIds: number[];
	postFilterRankedIds: number[];
	envelopeIds: number[];
}

// ADDITIVE (fix round 2, issue 2): the ids the ROUTE would feed the LLM at
// envelope size k. EMPTY on the OOS branch, where the route short-circuits with
// the canonical out-of-scope line and builds NO envelope at all.
//
// Deliberately DISTINCT from deriveEnvelopeAtK, which mirrors retrieveChunks'
// RETURN value — and that value is the full ranked pool on the OOS branch, which
// the route then discards. Scoring "what the model saw" against that list would
// credit the pipeline for chunks it refused to show. Use this for any
// envelope-stage metric; use deriveEnvelopeAtK only to reproduce retrieveChunks.
export function envelopeIdsAtK(trace: RetrievalTrace, k: number): number[] {
	if (trace.decision === "oos") return [];
	return deriveEnvelopeAtK(trace, k)
		.slice(0, k)
		.map((c) => c.id);
}

// ADDITIVE (fix round 2, issue 2): the similarity-ranked, MIN_CHUNK_SIM-eligible
// pool — the honest denominator for MRR. The trace's `pool` arrives in POST-boost
// order, so restore cosine order via rankPreBoost before filtering.
export function postFilterRankedIdsFromTrace(trace: RetrievalTrace): number[] {
	if (trace.decision === "oos") return [];
	const minChunk = (trace.thresholds ?? DEFAULT_THRESHOLDS).minChunk;
	return trace.pool
		.slice()
		.sort((a, b) => a.rankPreBoost - b.rankPreBoost)
		.filter((e) => e.similarity >= minChunk)
		.map((e) => e.chunk.id);
}

// ADDITIVE (item-2 DELTA D1): replay the route's envelope selection at any k
// from a captured trace — same MIN_CHUNK_SIM filter, same doc-diversity pass,
// same OOS branch (full ranked pool). Lets the eval k-sweep derive envelopes
// for k ∈ {3,5,8,10} from ONE retrieval (one embedding spend), guaranteed
// identical to what retrieveChunks would select at that envelopeChunks.
export function deriveEnvelopeAtK(
	trace: RetrievalTrace,
	k: number,
): RetrievedChunk[] {
	const t = trace.thresholds ?? DEFAULT_THRESHOLDS;
	const ranked = trace.pool.map((e) => e.chunk);
	if (trace.topSim < t.oos) return ranked;
	return selectDiverseEnvelope(
		ranked.filter((c) => c.similarity >= t.minChunk),
		new Set(trace.mentionedDocs),
		k,
	);
}

export interface RetrievalResult {
	envelope: RetrievedChunk[];
	topSim: number;
	avgSim: number;
	// ADDITIVE (item-2 DELTA D1): present ONLY when opts.withTrace is true.
	trace?: RetrievalTrace;
	// ADDITIVE (PR #6 fix round 1): mean similarity over the FULL ranked
	// candidate pool BEFORE the MIN_CHUNK_SIM filter. In the non-OOS branch
	// the envelope only contains chunks >= MIN_CHUNK_SIM (0.35), so the
	// post-filter `avgSim` can never dip below LOW_SIM_DISCLAIMER (0.35) —
	// a limited-coverage signal must read the raw pool instead. Semantics
	// match the pool the OOS branch already averages (chat's logged
	// full-pool `retrieval_avg_sim` quirk). `avgSim` is untouched: the chat
	// route's disclaimer logic and logging consume it byte-identically.
	poolAvgSim: number;
	mentionedDocs: string[];
}

/**
 * Embed `inputs` (one OpenAI call) and record it against the daily
 * circuit breaker. retrieveChunks' own embedding step, exported so compare
 * mode can embed every side's inputs at once and pass the vectors in.
 */
export async function embedTexts(
	inputs: string[],
	deps: RetrievalDeps,
): Promise<number[][]> {
	const { openai } = deps;
	let embeddings: number[][];
	try {
		const embResp = await openai.embeddings.create({
			model: OPENAI_MODELS.embedding,
			input: inputs,
			// FULL 3072 dims — must match the corpus embeddings written by
			// scripts/ingest.ts and the halfvec(3072) column, or cosine search
			// silently compares vectors from different spaces.
			dimensions: EMBEDDING_DIMENSIONS,
		});
		// By index, not position: compare mode maps these back to inputs.
		embeddings = [...embResp.data]
			.sort((a, b) => a.index - b.index)
			.map((d) => d.embedding);
		if (embeddings.length !== inputs.length) {
			throw new Error("embedding count mismatch");
		}
	} catch (err) {
		console.error("embedding_error", err);
		throw new RetrievalError("embedding", err);
	}

	// Accounting, deliberately OUTSIDE the try above. It used to sit inside it,
	// which meant a dead Redis threw and was re-labelled `RetrievalError
	// ("embedding")` — the user saw "Embedding failed." while the embedding had
	// in fact succeeded and been paid for. This placement makes that mislabel
	// structurally impossible: nothing that happens AFTER a successful embedding
	// can be reported AS an embedding failure.
	//
	// The catch is belt-and-braces. `recordOpenAICall` no longer throws (see
	// lib/guard.ts), but callers may INJECT their own `recordUsage` — and an
	// injected accountant that dies must not take a paid-for retrieval down with
	// it either.
	//
	// ONE EXCEPTION, and it is load-bearing: a CostCapError means the eval
	// harness hit its spend ceiling and is deliberately aborting the run. That
	// must propagate — swallowing it would silently defeat the wallet guard.
	// isCostCapError walks the `cause` chain AND `AggregateError.errors`, so a
	// WRAPPED cost-cap error still aborts (see its definition above).
	try {
		await (deps.recordUsage ?? recordOpenAICall)(0);
	} catch (err) {
		if (isCostCapError(err)) throw err;
		console.error("retrieval_accounting_unavailable", err);
	}
	return embeddings;
}

// See RetrievalOptions.source.bindingRefs. Pure; a no-op on the legacy path
// (no binding rows are ever fetched there). Never displaces the top chunk of
// a document the question names (the named and diversity picks): a full
// envelope gives up its lowest-ranked other chunk — possibly a named
// document's second or later chunk, so "what does RG 8.29 say…" can still
// carry the Part 20 provision the guide explains.
export function withBindingPresence(
	envelope: RetrievedChunk[],
	bindingRows: readonly RetrievedChunk[],
	topSim: number,
	t: RetrievalThresholds,
	size: number,
	mentionedDocs: ReadonlySet<string> = new Set(),
): RetrievedChunk[] {
	if (bindingRows.length === 0) return envelope;
	if (envelope.some((c) => c.source?.legal_force === "binding"))
		return envelope;
	const best = [...bindingRows].sort((a, b) => b.similarity - a.similarity)[0];
	if (
		!best ||
		best.similarity < t.minChunk ||
		best.similarity < t.oos ||
		best.similarity < topSim - BINDING_PRESENCE_GAP ||
		envelope.some((c) => c.id === best.id)
	)
		return envelope;
	if (envelope.length < size) return [...envelope, best];
	const protectedIdx = new Set<number>();
	const seenDocs = new Set<string>();
	envelope.forEach((c, i) => {
		if (!isMentioned(c.regdoc_id, mentionedDocs) || seenDocs.has(c.regdoc_id))
			return;
		seenDocs.add(c.regdoc_id);
		protectedIdx.add(i);
	});
	let drop = -1;
	for (let i = envelope.length - 1; i >= 0; i--) {
		if (!protectedIdx.has(i)) {
			drop = i;
			break;
		}
	}
	if (drop < 0) return envelope;
	return [...envelope.slice(0, drop), ...envelope.slice(drop + 1), best];
}

export async function retrieveChunks(
	query: string,
	deps: RetrievalDeps,
	opts: RetrievalOptions,
): Promise<RetrievalResult> {
	const { supabase } = deps;
	const t = opts.thresholds ?? DEFAULT_THRESHOLDS;
	const collections = opts.source?.collections;

	const mentionedDocs = extractMentionedDocs(query, collections);
	const mentionedSections = extractMentionedSections(query);

	// Build the list of embedding inputs. The primary input is always the
	// original user query; additional "doc-focused" inputs are emitted for
	// each mentioned doc so that chunks in heavy-legal or glossary docs
	// (NSCA §48, REGDOC-3.5.3 §5.4) can surface even when they embed
	// weakly against the verbose natural-language question.
	//
	// Routed through embeddingInputsFor() (fix round 2, issue 3) so the eval
	// cost accountant charges the SAME list this call actually sends — one
	// source of truth, no drift, no guessed multiplier.
	const embedInputs = embeddingInputsFor(query, collections);
	const expansions = embedInputs.slice(1);

	// Compare mode embeds every side's inputs in one call up front and hands
	// the vectors in (opts.precomputedEmbeddings), so a 3-way comparison costs
	// one embedding request and one circuit-breaker increment, not three.
	const pre = opts.precomputedEmbeddings;
	const embeddings =
		pre && embedInputs.every((i) => pre.has(i))
			? embedInputs.map((i) => pre.get(i) as number[])
			: await embedTexts(embedInputs, deps);

	// One vector search. Legacy: match_regdoc_chunks over the CNSC table,
	// call shape unchanged. v2: match_source_chunks, which filters to the
	// requested, publicly searchable, rights-cleared, current documents
	// BEFORE ranking (supabase/migrations/20261001000000_*).
	const excluded = new Set(opts.source?.excludeDocRefs ?? []);
	const match = async (
		embedding: number[],
		count: number,
		docRefs?: readonly string[],
	): Promise<{ rows: RetrievedChunk[]; error: unknown }> => {
		if (!opts.source) {
			const { data, error } = await supabase.rpc("match_regdoc_chunks", {
				query_embedding: embedding,
				match_count: count,
				min_similarity: 0, // D.3 thresholds applied handler-side; keep RPC permissive
			});
			return { rows: (data ?? []) as RetrievedChunk[], error };
		}
		const { data, error } = await supabase.rpc("match_source_chunks", {
			query_embedding: embedding,
			collection_ids: [...opts.source.collections],
			match_count: count,
			min_similarity: 0,
			include_historical: opts.source.includeHistorical === true,
			...(docRefs && docRefs.length > 0 ? { doc_refs: [...docRefs] } : {}),
		});
		return {
			rows: ((data ?? []) as SourceMatchRow[])
				.filter((r) => !excluded.has(r.doc_ref))
				.map(fromSourceRow),
			error,
		};
	};
	const rpcName = opts.source ? "match_source_chunks" : "match_regdoc_chunks";

	// v2: each named document's own best chunks (see source.docRefGroups).
	// A PRESENCE guarantee, not a flood: NAMED_DOC_BOOST applies to every
	// chunk of a named document, so admitting 20 of them would crowd out
	// better matches from other documents ("…under the NSCA and its
	// regulations…" filled 5 of 8 slots with low-similarity NSCA sections).
	// Two per named mention, at most four mentions. These and the binding-
	// presence lookups need only the primary vector, so they run alongside
	// the primary search rather than after it (no added latency). Each call
	// settles to {rows, error}: a thrown fetch cannot become an unhandled
	// rejection if the primary search fails first.
	const namedGroups = (opts.source?.docRefGroups ?? [])
		.filter((g) => g.length > 0)
		.slice(0, NAMED_DOC_FETCH_DOCS)
		.map((g) => g.slice(0, DOC_REFS_PER_CALL));
	const bindingRefs = opts.source?.bindingRefs ?? [];
	const bindingGroups: (readonly string[])[] = [];
	for (let i = 0; i < bindingRefs.length; i += DOC_REFS_PER_CALL)
		bindingGroups.push(bindingRefs.slice(i, i + DOC_REFS_PER_CALL));
	const settle = (
		p: Promise<{ rows: RetrievedChunk[]; error: unknown }>,
	): Promise<{ rows: RetrievedChunk[]; error: unknown }> =>
		p.catch((error: unknown) => ({ rows: [], error }));
	const sideFetches =
		namedGroups.length + bindingGroups.length > 0
			? Promise.all([
					Promise.all(
						namedGroups.map((refs) =>
							settle(match(embeddings[0], NAMED_DOC_FETCH_PER_DOC, refs)),
						),
					),
					Promise.all(
						bindingGroups.map((refs) => settle(match(embeddings[0], 1, refs))),
					),
				])
			: null;

	// Primary retrieval: 20 chunks by open cosine sim.
	const { rows: primaryPool, error: rpcErr } = await match(
		embeddings[0],
		MATCH_COUNT,
	);
	if (rpcErr) {
		console.error(`${rpcName}_error`, rpcErr);
		throw new RetrievalError("match", rpcErr);
	}

	// Secondary retrieval: one RPC per mentioned doc, using the expansion
	// embedding. Merged into the pool below. We pull the max allowed (20)
	// because some doc-specific chunks rank at position 12-14 under these
	// narrower queries — NSCA §48 is a known example.
	const expansionPools: RetrievedChunk[][] = [];
	for (let i = 0; i < expansions.length; i++) {
		const { rows: expMatches, error: expErr } = await match(
			embeddings[i + 1],
			20,
		);
		if (expErr) {
			console.error(`${rpcName}_expansion_error`, expErr);
			continue;
		}
		expansionPools.push(expMatches);
	}
	const namedPools: RetrievedChunk[][] = [];
	const bindingRows: RetrievedChunk[] = [];
	if (sideFetches) {
		const [named, binding] = await sideFetches;
		for (const { rows, error } of named) {
			if (error) console.error(`${rpcName}_named_doc_error`, error);
			else namedPools.push(rows);
		}
		for (const { rows, error } of binding) {
			if (error) console.error(`${rpcName}_binding_error`, error);
			else bindingRows.push(...rows);
		}
	}

	// Merge + dedupe by chunk.id, keeping the highest observed similarity.
	const merged = new Map<number, RetrievedChunk>();
	for (const c of [...primaryPool, ...expansionPools.flat()]) {
		const existing = merged.get(c.id);
		if (!existing || c.similarity > existing.similarity) merged.set(c.id, c);
	}
	// The pool mean (limited-context gate) is taken BEFORE the named fetch:
	// those rows are admitted at any similarity to guarantee presence, and
	// must not drag the topical pool's average down.
	const searchedPool = Array.from(merged.values());
	for (const c of namedPools.flat()) {
		if (!merged.has(c.id)) merged.set(c.id, c);
	}
	const rawPool = Array.from(merged.values()).sort(
		(a, b) => b.similarity - a.similarity,
	);

	// Use top-1 from the RAW pool for the D.3 OOS gate so the boost can't
	// paper over a truly unrelated question.
	const topSim = rawPool[0]?.similarity ?? 0;

	// Doc-mention reranker: when the query names specific REGDOCs (or NSCA),
	// promote chunks from those docs by NAMED_DOC_BOOST so they win spots in
	// the envelope even if a generic chunk scores higher on cosine sim. This
	// is the intent signal the user is sending us — treat it as ground truth.
	const ranked = rawPool
		.map((c) => ({
			chunk: c,
			score:
				c.similarity +
				(isMentioned(c.regdoc_id, mentionedDocs) ? NAMED_DOC_BOOST : 0),
		}))
		.sort((a, b) => b.score - a.score)
		.map((r) => r.chunk);

	const selected =
		topSim < t.oos
			? ranked
			: selectDiverseEnvelope(
					ranked.filter((c) => c.similarity >= t.minChunk),
					mentionedDocs,
					opts.envelopeChunks,
				);
	const chunks =
		topSim < t.oos
			? selected
			: withBindingPresence(
					selected,
					bindingRows,
					topSim,
					t,
					opts.envelopeChunks,
					mentionedDocs,
				);
	const avgSim =
		chunks.length > 0
			? chunks.reduce((acc, c) => acc + c.similarity, 0) / chunks.length
			: 0;
	// Raw-pool mean (see RetrievalResult.poolAvgSim) over the searched pool:
	// the merged candidates minus named-fetch-only rows. The legacy path has
	// no named fetch, so there this is the full pool exactly as before; the
	// NAMED_DOC_BOOST only reorders, so it never moves the mean.
	// Summed in `ranked` order, so the legacy value is bit-identical too.
	const searchedIds = new Set(searchedPool.map((c) => c.id));
	const meanPool = ranked.filter((c) => searchedIds.has(c.id));
	const poolAvgSim =
		meanPool.length > 0
			? meanPool.reduce((acc, c) => acc + c.similarity, 0) / meanPool.length
			: 0;

	// ADDITIVE (item-2 DELTA D1): trace is built AFTER every production value
	// above so it can never influence them; gated on withTrace so the routes
	// (which never set it) pay nothing.
	let trace: RetrievalTrace | undefined;
	if (opts.withTrace) {
		const preBoostRank = new Map<number, number>(
			rawPool.map((c, i) => [c.id, i + 1]),
		);
		const oos = topSim < t.oos;
		trace = {
			query,
			expansions,
			mentionedDocs: Array.from(mentionedDocs),
			mentionedSections,
			topSim,
			decision: oos ? "oos" : avgSim < t.disclaimer ? "disclaimer" : "normal",
			pool: ranked.map((c, i) => ({
				chunk: c,
				similarity: c.similarity,
				boosted: isMentioned(c.regdoc_id, mentionedDocs),
				score:
					c.similarity +
					(isMentioned(c.regdoc_id, mentionedDocs) ? NAMED_DOC_BOOST : 0),
				rankPreBoost: preBoostRank.get(c.id) ?? 0,
				rankPostBoost: i + 1,
			})),
			// The three stages, each named so a metric can say which one it scores
			// (fix round 2, issue 2). On the OOS branch the route refuses WITHOUT
			// building an envelope, so the eligible pool and the envelope are both
			// EMPTY — even though `chunks` (this function's return value) carries the
			// full ranked pool there. Reporting that pool as "what was retrieved"
			// would score a list the pipeline explicitly declined to show anyone.
			stages: {
				rawRankedIds: rawPool.map((c) => c.id),
				postFilterRankedIds: oos
					? []
					: rawPool.filter((c) => c.similarity >= t.minChunk).map((c) => c.id),
				envelopeIds: oos ? [] : chunks.map((c) => c.id),
			},
			...(opts.thresholds ? { thresholds: opts.thresholds } : {}),
		};
	}

	return {
		envelope: chunks,
		topSim,
		avgSim,
		trace,
		poolAvgSim,
		mentionedDocs: Array.from(mentionedDocs),
	};
}
