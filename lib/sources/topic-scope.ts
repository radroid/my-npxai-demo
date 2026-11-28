// Packaging-and-transport documents answer transport questions only (Raj's
// call, 2026-11-27 — PLAN.md decisions log). REGDOC-2.14.1's two volumes
// share dose, programme and record-keeping vocabulary with facility-wide
// worker protection: on the PR #15 test corpus they took four of the eight
// snippets for "radiation protection requirements for workers" (golden h006)
// while the REGDOC-2.7.1 chunk that answers it ranked ninth. A plain penalty
// did not recover it, so a question that neither mentions transport nor
// names a transport document doesn't search them at all.

/** Register doc_refs of the transport-only documents (corpus/register.json). */
export const TRANSPORT_DOC_REFS: readonly string[] = [
	"REGDOC-2.14.1",
	"REGDOC-2.14.1-VolII",
];

const TRANSPORT_RE =
	/\b(?:transport\w*|ship(?:s|ped|per|pers|ping|ment|ments)?|consign\w*|carriers?|conveyances?|packag(?:e|es|ed|ing)|in[-\s]transit|couriers?|PTNSR|TDG|dangerous goods)\b/i;

const isTransportDoc = (mention: string): boolean =>
	mention === "REGDOC-2.14.1" || mention.startsWith("REGDOC-2.14.1-");

/**
 * doc_refs the search must leave out for this question: the transport
 * documents, unless the question mentions transport or names one of them.
 * `namedDocs` is extractNamedDocs() for the same question.
 */
export function excludedDocRefs(
	query: string,
	namedDocs: readonly string[],
): string[] {
	if (TRANSPORT_RE.test(query) || namedDocs.some(isTransportDoc)) return [];
	return [...TRANSPORT_DOC_REFS];
}
