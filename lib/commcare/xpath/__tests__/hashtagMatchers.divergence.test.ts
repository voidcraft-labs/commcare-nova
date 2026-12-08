/**
 * Divergence corpus — holds the editor matcher and XPath grammar in lockstep:
 *
 *   1. `HASHTAG_REF_PATTERN` (friendly editor chips),
 *   2. the Lezer grammar's `HashtagRef` (human XPath parsing).
 *
 * The regex is built from `lib/domain/hashtagSegments.ts`; the grammar
 * cannot import TS, so THIS corpus is the only thing keeping its
 * `HashtagType` / `HashtagSegment` tokens in agreement. Every entry is run
 * through both and asserted to agree on match/no-match and captured
 * extent:
 *
 *   - Regex leg: a global scan must produce exactly the expected spans.
 *   - Grammar leg (a): each expected span, parsed STANDALONE, must be one
 *     clean (error-free) `HashtagRef` covering the whole span. This mirrors
 *     the editor's friendly chip projection.
 *   - Grammar leg (b): when the whole entry parses as VALID XPath (no
 *     error nodes anywhere), the clean `HashtagRef` spans inside the
 *     expression must equal the expected executable spans (quoted text stays literal) — the expression-surface
 *     agreement the rewriters and the emitter rely on.
 *   - Non-ref entries must produce zero spans from the regexes and zero
 *     clean `HashtagRef` nodes from a whole-entry parse.
 */
import { describe, expect, it } from "vitest";
import { parser } from "@/lib/commcare/xpath";
import { HASHTAG_REF_PATTERN } from "@/lib/references/config";

interface Span {
	from: number;
	to: number;
}

/** All matches of `pattern` (fresh global instance) in `text`. */
function regexSpans(pattern: RegExp, text: string): Span[] {
	const spans: Span[] = [];
	for (const m of text.matchAll(new RegExp(pattern.source, "g"))) {
		spans.push({ from: m.index, to: m.index + m[0].length });
	}
	return spans;
}

/** True when the tree under `text`'s parse contains any error node. */
function parseHasErrors(text: string): boolean {
	let hasError = false;
	parser.parse(text).iterate({
		enter(node) {
			if (node.type.isError) hasError = true;
		},
	});
	return hasError;
}

/** Spans of HashtagRef nodes that contain NO error nodes (i.e. were parsed
 *  by the real grammar rule, not stitched together by error recovery). */
function cleanHashtagSpans(text: string): Span[] {
	const spans: Span[] = [];
	parser.parse(text).iterate({
		enter(node) {
			if (node.type.name !== "HashtagRef") return;
			let clean = true;
			node.node.toTree().iterate({
				enter(inner) {
					if (inner.type.isError) clean = false;
				},
			});
			if (clean) spans.push({ from: node.from, to: node.to });
			return false;
		},
	});
	return spans;
}

/** One corpus entry: the text plus the substrings every matcher must
 *  agree are the hashtag refs in it (in order). */
interface CorpusEntry {
	text: string;
	refs: string[];
	xpathRefs?: string[];
}

const CORPUS: CorpusEntry[] = [
	// A lexical editor matcher can locate text that XPath correctly leaves in
	// a string literal. Token agreement is not expression-reference equality.
	{ text: "'#form/age'", refs: ["#form/age"], xpathRefs: [] },
	{
		text: "concat('#form/age', #form/age)",
		refs: ["#form/age", "#form/age"],
		xpathRefs: ["#form/age"],
	},
	// Plain refs across the namespaces.
	{ text: "#form/age", refs: ["#form/age"] },
	// The entire primary instance is an expression value, not a question chip.
	{ text: "count(#form)", refs: [], xpathRefs: ["#form"] },
	{ text: "#form/form", refs: ["#form/form"] },
	{ text: "#record/form/region", refs: ["#record/form/region"] },
	{ text: "#user/username", refs: ["#user/username"] },
	// Per-case-type ref — the namespace is ANY identifier.
	{ text: "#mother/age", refs: ["#mother/age"] },
	// Segments with `-`, digits, leading underscore.
	{ text: "#form/my-field", refs: ["#form/my-field"] },
	{ text: "#form/q1", refs: ["#form/q1"] },
	{ text: "#form/_private", refs: ["#form/_private"] },
	// Multi-segment (nested groups) — both directions of the re-anchor.
	{ text: "#form/group/sub/field", refs: ["#form/group/sub/field"] },
	{ text: "#case/parent/age", refs: ["#case/parent/age"] },
	// Segments must NOT capture `.` — neither mid-ref nor as trailing
	// sentence punctuation.
	{ text: "#form/age.", refs: ["#form/age"] },
	{ text: "see #form/age.", refs: ["#form/age"] },
	{ text: "#form/a.b", refs: ["#form/a"] },
	// Parenthesized / markdown-adjacent / inside an expression.
	{ text: "(#form/age)", refs: ["#form/age"] },
	{ text: "**#form/age**", refs: ["#form/age"] },
	{ text: "#form/q1 + 1", refs: ["#form/q1"] },
	{ text: "concat(#form/a, #form/b)", refs: ["#form/a", "#form/b"] },
	// A `//` after a ref is a descendant step, never a ref segment.
	{ text: "#form/a//b", refs: ["#form/a"] },
	// Unicode CONTINUATION chars: the unified segment charset is ASCII-only,
	// so a ref's extent stops at the first non-ASCII char on every matcher —
	// the grammar's hashtag-segment token included (XPath element names keep
	// full Unicode; hashtag segments never do). A divergence here is the
	// "one layer rewrites a ref another layer can't find" bug class.
	{ text: "#form/agé", refs: ["#form/ag"] },
	{ text: "#form/años + 1", refs: ["#form/a"] },
	{ text: "#form/a·b", refs: ["#form/a"] },
	{ text: "#mother/agé != ''", refs: ["#mother/ag"] },
	// Combining mark ("age" + U+0301 combining acute) — a continuation
	// char in the grammar's `identChar`, never part of a hashtag segment.
	{ text: "#form/age\u0301", refs: ["#form/age"] },
	// Non-ASCII segment START — no ref on any matcher.
	{ text: "#form/ñx", refs: [] },
	// A segment is the case type grammar, `[A-Za-z0-9_-]+`: a digit or a
	// hyphen may start one, so a record type named so is one reference.
	{ text: "#1st-visit/age", refs: ["#1st-visit/age"] },
	{ text: "#record/-flagged/age", refs: ["#record/-flagged/age"] },
	{ text: "#form/a/2", refs: ["#form/a/2"] },
	{ text: "#2024/x + 1", refs: ["#2024/x"] },
	{ text: "#1/2", refs: ["#1/2"] },
	{ text: "#form/age - 1", refs: ["#form/age"] },
	{ text: "the visit is #1st-visit/age.", refs: ["#1st-visit/age"] },
	// Non-refs that must NOT match anywhere.
	{ text: "#1tag", refs: [] },
	{ text: "#", refs: [] },
	{ text: "# form/x", refs: [] },
	{ text: "#form /x", refs: [] },
	{ text: "#form/ x", refs: [] },
	{ text: "plain prose, no refs", refs: [] },
];

/** Resolve an entry's expected ref substrings to spans (in order). */
function expectedSpans(entry: CorpusEntry): Span[] {
	const spans: Span[] = [];
	let searchFrom = 0;
	for (const ref of entry.refs) {
		const idx = entry.text.indexOf(ref, searchFrom);
		if (idx < 0) throw new Error(`corpus bug: "${ref}" not in "${entry.text}"`);
		spans.push({ from: idx, to: idx + ref.length });
		searchFrom = idx + ref.length;
	}
	return spans;
}

describe("hashtag matcher divergence corpus", () => {
	for (const entry of CORPUS) {
		describe(JSON.stringify(entry.text), () => {
			const expected = expectedSpans(entry);
			// The mixed literal/expression example's executable occurrence is last.
			const xpathExpected =
				entry.xpathRefs === undefined
					? expected
					: entry.xpathRefs.map((ref) => ({
							from: entry.text.lastIndexOf(ref),
							to: entry.text.lastIndexOf(ref) + ref.length,
						}));

			it("HASHTAG_REF_PATTERN matches exactly the expected spans", () => {
				expect(regexSpans(HASHTAG_REF_PATTERN, entry.text)).toEqual(expected);
			});

			it("grammar agrees on each located ref's structure and extent", () => {
				// Each friendly chip span must parse standalone as one clean
				// HashtagRef covering the whole span.
				for (const span of expected) {
					const ref = entry.text.slice(span.from, span.to);
					expect(cleanHashtagSpans(ref), ref).toEqual([
						{ from: 0, to: ref.length },
					]);
				}
			});

			it("grammar finds the same spans on the expression surface", () => {
				if (parseHasErrors(entry.text)) {
					// Not a valid XPath expression — prose-shaped. The grammar
					// must still produce NO clean ref the regexes don't see
					// (clean spans ⊆ expected), and the located-ref leg above
					// covers the rest.
					const clean = cleanHashtagSpans(entry.text);
					for (const span of clean) {
						expect(expected).toContainEqual(span);
					}
				} else {
					expect(cleanHashtagSpans(entry.text)).toEqual(xpathExpected);
				}
			});
		});
	}
});
