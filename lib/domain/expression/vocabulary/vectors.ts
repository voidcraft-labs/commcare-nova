/**
 * The function vectors: inputs every evaluator of Nova's expressions answers
 * exactly as CommCare Core does. CommCare Core's own runtime evaluates every
 * vector (`proof/native/core/FunctionVectorRuntimeTest.java`, over what
 * `proof/native/producers/emit-function-vectors.ts` writes from this file) and
 * its answers are committed as the golden
 * (`proof/native/core/resources/function-vectors/<zone>.json`). Preview's
 * evaluator (`lib/preview/xpath/__tests__/functionVectors.test.ts`) and the
 * case store's compiler (`lib/case-store/sql/__tests__/functionVectors.postgres.test.ts`)
 * are held to that golden; neither keeps an expectation of its own.
 *
 * Core builds a function call from its name alone
 * (`ASTNodeFunctionCall.java::buildFuncExpr`), so a function's answers do not
 * depend on the slot it stands in: one set of vectors witnesses each Core
 * function (`jr-fn:*`) everywhere. A lowering is witnessed by the vectors of
 * the Core functions it prints as, a handler by the site that installs it,
 * and a path initializer by the paths it starts; `vectorWitness` says which.
 *
 * Every Core function has a base call. Each argument of the base call is
 * replaced, one at a time, by each input of every class in `CLASS_INPUTS`
 * (a blank, NaN, two nodes, an empty node-set, text beyond the Basic
 * Multilingual Plane, the Turkish dotted and dotless I, a date and time at a
 * daylight saving change, a leap day, a negative half and text that looks like
 * a number), so a function meets each class at every position, including the
 * positions where Core refuses it. The node tests hold a bracket's result
 * classes: zero, negative, fractional, text, a branch that is a yes or no for
 * one row and a number for another, and their neighbours.
 *
 * A node argument is the text of each `v` in the repeat `/data/a<i>`; a node
 * test reads the repeat `/data/row`. Every consumer builds that instance in
 * its own model of a form (Core's `FormInstance`, Preview's `DataInstance`),
 * so a vector's nodes are what a form's repeat holds.
 */
import type { FunctionName } from "./functions";
import { FUNCTION_ROWS } from "./functions";
import type { CoreFunctionName } from "./names.generated";

/** One argument of a vector: a literal, a nested call, or the text of the
 *  nodes a node-set holds. Structured, so each consumer builds the argument
 *  in its own representation without reading XPath text. */
export type VectorValue =
	| { readonly kind: "text"; readonly value: string }
	| { readonly kind: "number"; readonly value: number }
	| { readonly kind: "boolean"; readonly value: boolean }
	/** `0 div 0`: Core's NaN. */
	| { readonly kind: "nan" }
	| {
			readonly kind: "call";
			readonly function: CoreFunctionName;
			readonly args: readonly VectorValue[];
	  }
	/** The nodes of `/data/a<i>/v`: none, one or several. */
	| { readonly kind: "nodes"; readonly values: readonly string[] };

/** The input classes every argument position meets. */
export const VECTOR_CLASSES = [
	"blank",
	"nan",
	"two-nodes",
	"empty-set",
	"non-bmp",
	"turkish-i",
	"dst",
	"leap-day",
	"negative-half",
	"numeric-text",
] as const;
export type VectorClass = (typeof VECTOR_CLASSES)[number];

export interface FunctionVector {
	/** Stable and unique: the golden is keyed by it. */
	readonly id: string;
	readonly function: CoreFunctionName;
	readonly args: readonly VectorValue[];
	/** `base` for a function's chosen calls, else the class its substituted
	 *  argument belongs to. */
	readonly class: "base" | VectorClass;
}

export const NODE_TEST_CLASSES = [
	"zero",
	"negative",
	"fractional",
	"text",
	"lazy-mixed",
	"whole",
	"boolean",
	"nan",
] as const;
export type NodeTestClass = (typeof NODE_TEST_CLASSES)[number];

/** A bracket over the repeat `/data/row`, whose rows hold `rows` as their
 *  `v`. Its answer is the `v` of each row the bracket keeps, in order. */
export interface NodeTestVector {
	readonly id: string;
	readonly rows: readonly string[];
	/** The bracket's expression, read at each row (`v` is the row's value). */
	readonly test: VectorValue | NodeTestTerm;
	readonly class: NodeTestClass;
}

/** What a bracket reads at its row beyond a literal or a call. */
export type NodeTestTerm =
	| { readonly kind: "row-value" }
	| { readonly kind: "row-position" }
	| {
			readonly kind: "row-equals";
			/** `v = '<value>'`. */
			readonly value: string;
	  }
	| {
			readonly kind: "row-if";
			readonly when: NodeTestTerm | VectorValue;
			readonly yes: NodeTestTerm | VectorValue;
			readonly no: NodeTestTerm | VectorValue;
	  }
	| {
			readonly kind: "row-number";
	  };

const text = (value: string): VectorValue => ({ kind: "text", value });
const num = (value: number): VectorValue => ({ kind: "number", value });
const bool = (value: boolean): VectorValue => ({ kind: "boolean", value });
const nan: VectorValue = { kind: "nan" };
const nodes = (...values: string[]): VectorValue => ({ kind: "nodes", values });
const call = (
	fn: CoreFunctionName,
	...args: readonly VectorValue[]
): VectorValue => ({ kind: "call", function: fn, args });

/** The inputs of each class. Every input is substituted at every argument
 *  position of each function's base call. */
export const CLASS_INPUTS: {
	readonly [C in VectorClass]: readonly VectorValue[];
} = {
	blank: [text(""), nodes("")],
	nan: [nan, nodes("NaN")],
	"two-nodes": [nodes("3", "4")],
	"empty-set": [nodes()],
	"non-bmp": [text("a\u{1D11E}\u{1F600}b"), nodes("\u{1F600}")],
	"turkish-i": [text("Iıİi")],
	dst: [
		text("2026-03-08"),
		text("2026-03-08T02:30:00"),
		text("2026-11-01T01:30:00.000-04:00"),
	],
	"leap-day": [text("2024-02-29"), text("2023-02-29")],
	"negative-half": [num(-0.5), num(-2.5), num(2.5)],
	"numeric-text": [
		text(" 7 "),
		text("007"),
		text("1e3"),
		text("+1"),
		text("1."),
		text("-0"),
	],
};

/** A key Core's `encrypt-string` takes: 32 zero bytes, base64. */
const AES_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const SQUARE =
	"27.2043773 78.0186987 27.203509 78.0187201 27.2035281 78.0202758 27.2044155 78.0203027";
const POLYGON =
	"27.174957 78.041309 27.174884 78.042574 27.175493 78.042661 27.175569 78.041383";

/**
 * Each Core function's calls: the first is the base whose arguments the
 * classes replace; the rest are further base calls. `around` wraps every call
 * of a function that draws a fresh value or reads the clock in a deterministic
 * reading of it (`#` is the call).
 */
interface FunctionCalls {
	readonly calls: readonly (readonly VectorValue[])[];
	readonly around?: string;
	/** The argument positions the classes replace; every position unless
	 *  named. `sleep` waits as many milliseconds as its first argument reads
	 *  (a date reads as its day number, twenty thousand and more), so its
	 *  first argument's classes are base calls of their own. */
	readonly positions?: readonly number[];
}

const FUNCTION_CALLS = {
	abs: { calls: [[num(-2.5)]] },
	acos: { calls: [[num(0.5)], [num(2)]] },
	asin: { calls: [[num(0.5)], [num(-2)]] },
	atan: { calls: [[num(0.5)]] },
	atan2: {
		calls: [
			[num(1), num(2)],
			[num(0), num(-1)],
		],
	},
	boolean: { calls: [[text("x")], [num(0)], [text("false")]] },
	"boolean-from-string": {
		calls: [[text("true")], [text("1")], [text("TRUE")], [text(" true ")]],
	},
	ceiling: { calls: [[num(2.25)]] },
	checklist: {
		calls: [
			[num(1), num(2), bool(true), bool(false), bool(true)],
			[num(1), num(2), nodes("true", "false", "1")],
			[num(-1), num(-1), bool(false)],
		],
	},
	checksum: {
		calls: [
			[text("verhoeff"), text("41310785898")],
			[text("verhoeff"), text("")],
			[text("Verhoeff"), text("236")],
		],
	},
	// A point on one of the polygon's corners never finishes in Core (the
	// geodesic between two equal points does not converge), so no call
	// places one there.
	"closest-point-on-polygon": {
		calls: [
			[text("27.176 78.041"), text(POLYGON)],
			[text("4 4"), text("1 1 1 3 3 3 3 1")],
		],
	},
	coalesce: {
		calls: [
			[text(""), text("b")],
			[text("a"), text("b")],
		],
	},
	concat: {
		calls: [[text("a"), text("b")], [nodes("a", "b")], [num(1.5), bool(true)]],
	},
	cond: {
		calls: [
			[bool(false), text("a"), bool(true), text("b"), text("c")],
			[bool(false), text("a"), text("c")],
		],
	},
	contains: {
		calls: [
			[text("abc"), text("b")],
			[text("abc"), text("")],
		],
	},
	cos: { calls: [[num(0.5)]] },
	count: { calls: [[nodes("a", "b")], [text("a")]] },
	"count-selected": { calls: [[text("a b c")], [text("  a  b ")]] },
	date: {
		calls: [
			[text("2026-03-08")],
			[num(20000)],
			[text("2026-03-08T02:30:00")],
			[text("2026-13-01")],
		],
	},
	"decrypt-string": {
		calls: [
			[
				call("encrypt-string", text("message"), text(AES_KEY), text("AES")),
				text(AES_KEY),
				text("AES"),
			],
			[text("bm90IGNpcGhlcg=="), text(AES_KEY), text("AES")],
		],
	},
	depend: {
		calls: [
			[text("a"), text("b")],
			[nodes("a"), nodes("b", "c")],
		],
	},
	distance: {
		calls: [
			[text("27.176 78.041"), text("27.175 78.043")],
			[text("27.176 78.041 0 0"), text("27.175 78.043 10 2")],
		],
	},
	"distinct-values": { calls: [[text("b a b")], [nodes("b", "a", "b")]] },
	double: { calls: [[text("12.5")], [call("date", text("2026-03-08"))]] },
	"encrypt-string": {
		calls: [
			[text("message"), text(AES_KEY), text("AES")],
			[text("message"), text(AES_KEY), text("DES")],
		],
		around: "string-length(#)",
	},
	"ends-with": {
		calls: [
			[text("abc"), text("c")],
			[text(""), text("")],
		],
	},
	exp: { calls: [[num(0.5)]] },
	false: { calls: [[]] },
	floor: { calls: [[num(2.75)]] },
	"format-date": {
		calls: [
			[call("date", text("2026-03-08")), text("%Y-%m-%d")],
			...[
				"%Y",
				"%y",
				"%m",
				"%n",
				"%b",
				"%d",
				"%e",
				"%H",
				"%h",
				"%M",
				"%S",
				"%3",
				"%a",
				"%w",
				"%Z",
				"%%",
				"%q",
				"",
			].map((pattern) => [
				text("2026-11-01T01:30:15.123-04:00"),
				text(pattern),
			]),
		],
	},
	"format-date-for-calendar": {
		calls: [
			[text("2017-07-15"), text("ethiopian")],
			[text("2017-07-15"), text("nepali")],
			[text("2017-07-15"), text("ethiopian"), text("%Y-%m-%d")],
			[text("2017-07-15"), text("nepali"), text("%Y-%m-%d")],
			[text("2017-07-15"), text("gregorian")],
		],
	},
	"id-compress": {
		calls: [
			[num(9), text("CD"), text("AB"), text("ABCDE"), num(1)],
			[num(0), text("CD"), text("AB"), text("ABCDE"), num(1)],
			[num(10.9), text("CD"), text("AB"), text("ABCDE"), num(1.9)],
		],
	},
	if: { calls: [[bool(true), text("a"), text("b")]] },
	"index-of": {
		calls: [
			[text("b a"), text("a")],
			[nodes("b", "a"), text("a")],
			[text("b a"), text("none")],
		],
	},
	int: { calls: [[text("12.7")], [num(-12.7)]] },
	"is-point-inside-polygon": {
		calls: [
			[text("27.204 78.0195"), text(SQUARE)],
			[text("27.2035 78.0205"), text(SQUARE)],
		],
	},
	"is-selected": { calls: [[text("a b c"), text("b")]] },
	join: {
		calls: [
			[text(","), text("a"), text("b")],
			[text(","), nodes("a", "b")],
			[text(",")],
		],
	},
	"join-chunked": {
		calls: [
			[text("-"), num(2), text("abcde")],
			[text("-"), num(2), nodes("ab", "cde")],
			[text("/"), num(-2), text("\u{1F600}A"), text("B")],
		],
	},
	"json-property": {
		calls: [
			[text('{"a": "b"}'), text("a")],
			[text('{"a": 1}'), text("a")],
			[text("not json"), text("a")],
		],
	},
	log: { calls: [[num(0.5)]] },
	log10: { calls: [[num(1000)]] },
	"lower-case": { calls: [[text("aBc")]] },
	max: { calls: [[num(1), num(3), num(2)], [nodes("1", "3", "2")]] },
	min: { calls: [[num(1), num(3), num(2)], [nodes("1", "3", "2")]] },
	not: { calls: [[bool(true)], [text("")]] },
	now: { calls: [[]], around: "string-length(#)" },
	number: { calls: [[text("12.5")], [bool(true)]] },
	pi: { calls: [[]] },
	position: { calls: [[nodes("a", "b")], []] },
	pow: {
		calls: [
			[num(2), num(0.5)],
			[num(-8), num(0.5)],
			[num(0), num(-1)],
		],
	},
	random: { calls: [[]], around: "# >= 0 and # < 1" },
	regex: {
		calls: [
			[text("abc"), text("^a")],
			[text("abc"), text("[")],
			[text("Iı"), text("(?i)i")],
		],
	},
	replace: {
		calls: [
			[text("abc"), text("b"), text("X")],
			[text("abc"), text("(b)"), text("$1$1")],
		],
	},
	round: { calls: [[num(2.5)]] },
	selected: { calls: [[text("a b c"), text("b")]] },
	"selected-at": {
		calls: [
			[text("a b c"), num(1)],
			[text("a b c"), num(5)],
		],
	},
	sin: { calls: [[num(0.5)]] },
	sleep: {
		calls: [
			[num(0), text("x")],
			[text(""), text("x")],
			[nan, text("x")],
			[num(-2.5), text("x")],
			[num(2.5), text("x")],
			[text(" 7 "), text("x")],
			[nodes("3", "4"), text("x")],
			[nodes(), text("x")],
		],
		positions: [1],
	},
	sort: {
		calls: [[text("c a b")], [text("c a b"), bool(false)]],
	},
	"sort-by": {
		calls: [
			[text("a b c"), text("3 1 2")],
			[text("a b c"), text("3 1 2"), bool(false)],
			[text("a b c"), text("3 1")],
		],
	},
	sqrt: { calls: [[num(2)]] },
	"starts-with": { calls: [[text("abc"), text("a")]] },
	string: { calls: [[num(12.5)], [num(123456789012.5)], [bool(false)]] },
	"string-length": { calls: [[text("abc")]] },
	substr: {
		calls: [
			[text("abcdef"), num(1), num(3)],
			[text("abcdef"), num(2)],
			[text("abcdef"), num(4), num(2)],
		],
	},
	"substring-after": { calls: [[text("a-b-c"), text("-")]] },
	"substring-before": { calls: [[text("a-b-c"), text("-")]] },
	sum: { calls: [[nodes("1", "2")], [nodes("1", "x")]] },
	tan: { calls: [[num(0.5)]] },
	today: { calls: [[]], around: "string-length(#)" },
	translate: {
		calls: [
			[text("abc"), text("ab"), text("AB")],
			[text("abc"), text("aac"), text("pqr")],
		],
	},
	true: { calls: [[]] },
	"upper-case": { calls: [[text("aBc")]] },
	uuid: { calls: [[num(5)], []], around: "string-length(#)" },
	"weighted-checklist": {
		calls: [
			[num(1), num(3), bool(true), num(2), bool(false), num(1)],
			[num(1), num(3), nodes("true", "false"), nodes("2", "1")],
		],
	},
} as const satisfies { readonly [F in CoreFunctionName]: FunctionCalls };

function slug(value: VectorValue): string {
	switch (value.kind) {
		case "text": {
			const points = [...value.value].map((c) => c.codePointAt(0) ?? 0);
			if (points.length <= 8)
				return `t${points.map((point) => point.toString(16)).join(".")}`;
			// FNV-1a over the code points keeps a long text's id short.
			let hash = 0x811c9dc5;
			for (const point of points) hash = Math.imul(hash ^ point, 0x01000193);
			return `t${points.length}~${(hash >>> 0).toString(16)}`;
		}
		case "number":
			return `n${String(value.value).replace("-", "m")}`;
		case "boolean":
			return value.value ? "true" : "false";
		case "nan":
			return "nan";
		case "nodes":
			return `nodes${value.values.length}(${value.values.map((v) => slug(text(v))).join(",")})`;
		case "call":
			return `${value.function}(${value.args.map(slug).join(",")})`;
	}
}

function vectorsOf(fn: CoreFunctionName): FunctionVector[] {
	const { calls, positions } = FUNCTION_CALLS[fn] as FunctionCalls;
	const out: FunctionVector[] = [];
	const seen = new Map<string, string>();
	const add = (args: readonly VectorValue[], cls: FunctionVector["class"]) => {
		const id = `${fn}(${args.map(slug).join(",")})`;
		const held = seen.get(id);
		// A class input equal to the base's own argument is the base call again.
		if (held === JSON.stringify(args)) return;
		if (held !== undefined)
			throw new Error(
				`Two function vectors of ${fn} share the id ${id}. Lengthen the text slug so each call has its own.`,
			);
		seen.set(id, JSON.stringify(args));
		out.push({ id, function: fn, args, class: cls });
	};
	for (const args of calls) add(args, "base");
	const base = calls[0] ?? [];
	for (const position of positions ?? base.keys())
		for (const cls of VECTOR_CLASSES)
			for (const input of CLASS_INPUTS[cls])
				add(
					base.map((arg, i) => (i === position ? input : arg)),
					cls,
				);
	return out;
}

/** Every function vector, function by function in Core's name order. */
export const FUNCTION_VECTORS: readonly FunctionVector[] = (
	Object.keys(FUNCTION_CALLS) as CoreFunctionName[]
)
	.sort()
	.flatMap(vectorsOf);

const ROWS = ["a", "b", "c", "d"] as const;
const NUMBERED_ROWS = ["1", "3", "2", "x"] as const;
const rowValue: NodeTestTerm = { kind: "row-value" };
const rowPosition: NodeTestTerm = { kind: "row-position" };

/** Every node test: a bracket's result class at each row. */
export const NODE_TEST_VECTORS: readonly NodeTestVector[] = (
	[
		["zero", ROWS, num(0)],
		["negative", ROWS, num(-1)],
		["negative", ROWS, num(-0.5)],
		["fractional", ROWS, num(1.5)],
		["fractional", ROWS, num(2.9)],
		["text", ROWS, text("2")],
		["text", ROWS, text("x")],
		["text", ROWS, text("")],
		["text", ROWS, rowValue],
		["text", NUMBERED_ROWS, rowValue],
		["whole", ROWS, num(2)],
		["whole", ROWS, num(5)],
		["whole", NUMBERED_ROWS, { kind: "row-number" }],
		["whole", ROWS, rowPosition],
		["boolean", ROWS, bool(true)],
		["boolean", ROWS, bool(false)],
		["boolean", ROWS, { kind: "row-equals", value: "b" }],
		["nan", ROWS, nan],
		[
			"lazy-mixed",
			ROWS,
			{
				kind: "row-if",
				when: { kind: "row-equals", value: "a" },
				yes: bool(true),
				no: num(2),
			},
		],
		[
			"lazy-mixed",
			ROWS,
			{
				kind: "row-if",
				when: { kind: "row-equals", value: "c" },
				yes: text("yes"),
				no: num(3),
			},
		],
		[
			"lazy-mixed",
			ROWS,
			{
				kind: "row-if",
				when: { kind: "row-equals", value: "b" },
				yes: rowPosition,
				no: bool(false),
			},
		],
	] as const satisfies readonly (readonly [
		NodeTestClass,
		readonly string[],
		NodeTestVector["test"],
	])[]
).map(([cls, rows, test], index) => ({
	id: `node-test-${index}-${cls}`,
	rows,
	test,
	class: cls,
}));

// ── Rendering as XPath ───────────────────────────────────────────────

/** The repeat a node argument at `position` reads. */
export const vectorRepeat = (position: number) => `a${position}`;

/** A number as an XPath literal: Core's grammar has no exponent. */
function numberLiteral(value: number): string {
	const spelled = String(Math.abs(value));
	if (!Number.isFinite(value) || /e/i.test(spelled))
		throw new Error(
			`A function vector holds ${value}, which an XPath number literal cannot spell. Choose a number without an exponent.`,
		);
	return value < 0 ? `-${spelled}` : spelled;
}

function textLiteral(value: string): string {
	if (value.includes("'"))
		throw new Error(
			`A function vector's text ${JSON.stringify(value)} holds an apostrophe, which an XPath literal in apostrophes cannot hold. Choose text without one.`,
		);
	return `'${value}'`;
}

/** `value` as XPath, its node-sets read from the repeat named for
 *  `position`. */
export function vectorValueSource(
	value: VectorValue,
	position: number,
): string {
	switch (value.kind) {
		case "text":
			return textLiteral(value.value);
		case "number":
			return numberLiteral(value.value);
		case "boolean":
			return value.value ? "true()" : "false()";
		case "nan":
			return "(0 div 0)";
		case "nodes":
			return `/data/${vectorRepeat(position)}/v`;
		case "call":
			return `${value.function}(${value.args.map((arg) => vectorValueSource(arg, position)).join(", ")})`;
	}
}

/** The node-sets a vector's arguments hold, by repeat name. */
export function vectorRepeats(
	args: readonly VectorValue[],
): ReadonlyMap<string, readonly string[]> {
	const repeats = new Map<string, readonly string[]>();
	const visit = (value: VectorValue, position: number) => {
		if (value.kind === "nodes") {
			const name = vectorRepeat(position);
			const held = repeats.get(name);
			if (
				held !== undefined &&
				held.join("\u0000") !== value.values.join("\u0000")
			)
				throw new Error(
					`A function vector reads two different node-sets at argument ${position}. Give each argument at most one.`,
				);
			repeats.set(name, value.values);
		} else if (value.kind === "call")
			for (const arg of value.args) visit(arg, position);
	};
	args.forEach(visit);
	return repeats;
}

/** A function vector as the XPath Core evaluates. */
export function functionVectorSource(vector: FunctionVector): string {
	const source = `${vector.function}(${vector.args.map(vectorValueSource).join(", ")})`;
	const around = (FUNCTION_CALLS[vector.function] as FunctionCalls).around;
	return around === undefined ? source : around.replaceAll("#", source);
}

function nodeTestSource(term: NodeTestVector["test"]): string {
	switch (term.kind) {
		case "row-value":
			return "v";
		case "row-position":
			return "position()";
		case "row-number":
			return "number(v)";
		case "row-equals":
			return `v = ${textLiteral(term.value)}`;
		case "row-if":
			return `if(${nodeTestSource(term.when)}, ${nodeTestSource(term.yes)}, ${nodeTestSource(term.no)})`;
		default:
			return vectorValueSource(term, 0);
	}
}

/** A node test as the XPath Core evaluates: the kept rows' values. */
export function nodeTestVectorSource(vector: NodeTestVector): string {
	return `/data/row[${nodeTestSource(vector.test)}]/v`;
}

// ── What witnesses each row of the function table ────────────────────

/** How the vectors witness a row of `functions.ts`: a Core function by its
 *  own vectors; a lowering by the vectors of every Core function it prints
 *  as; a handler by the site that installs it (`sites.ts`); a path
 *  initializer by the paths every vector reads. */
export type VectorWitness =
	| { readonly kind: "vectors"; readonly count: number }
	| { readonly kind: "lowering"; readonly to: readonly CoreFunctionName[] }
	| { readonly kind: "site" }
	| { readonly kind: "path" };

export function vectorWitness(name: FunctionName): VectorWitness {
	const row = FUNCTION_ROWS[name];
	switch (row.surface.kind) {
		case "core":
			return {
				kind: "vectors",
				count: FUNCTION_VECTORS.filter((vector) => vector.function === name)
					.length,
			};
		case "lowered":
			return { kind: "lowering", to: row.surface.to };
		case "handler":
			return { kind: "site" };
		case "path-initializer":
			return { kind: "path" };
	}
}
