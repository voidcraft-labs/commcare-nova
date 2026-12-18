/**
 * The functions Nova's expressions can hold: one row per function CommCare
 * Core dispatches (`ASTNodeFunctionCall.java::buildFuncExpr`, the `jr-fn:*`
 * keys of `lib/commcare/surface/surface.json`), per handler a Core site
 * installs for its own evaluation (`jr-handler:*`), per spelling Nova prints
 * as other Core functions (a lowering) and per path initializer the parser
 * reads as a path's root.
 *
 * Every other list of functions is a projection of this table:
 * `expressionFunctions.ts` (`FUNCTION_REGISTRY` and the record dialect's
 * Core names), `types.ts::CALL_FUNCTIONS` (`names.generated.ts`) and
 * `lib/commcare/xpath/functionCapabilities.ts`. Where a function may stand
 * is decided by `cells.ts` from these facts, never here.
 *
 * Arities are each Core class's `EXPECTED_ARG_COUNT` / `validateArgCount`
 * (held equal to the surface's `acceptedArgCounts` by
 * `__tests__/surfaceParity.test.ts`); types follow XPath 1.0 and Core's
 * runtime. -1 for `maxArgs` means variadic.
 */
import type { Expression } from "../types";
import type { CoreFunctionName } from "./names.generated";

/** JavaRosa runtime types plus 'any' for polymorphic contexts. */
export type XPathType =
	| "string"
	| "number"
	| "boolean"
	| "nodeset"
	| "sequence"
	| "any";

export interface FunctionSpec {
	minArgs: number;
	maxArgs: number;
	returnType: XPathType;
	/** Core evaluates lazy functions branch-by-branch rather than eagerly. */
	evaluation?: "eager" | "lazy";
	/** Core marks the expression volatile for dependency/reevaluation purposes:
	 *  the class implements `VolatileXPathFuncExpr`. */
	volatile?: boolean;
	/** Positional parameter types. Omit for variadic or all-any functions. */
	paramTypes?: XPathType[];
	/** Core applies toBoolean to these arguments, accepting every scalar class. */
	booleanCoercion?: readonly number[];
	/** Variadic groups add this many arguments after the minimum. */
	argumentStep?: number;
	/**
	 * Argument positions Core reads as a node-set without unpacking it, for a
	 * call with this many arguments: each function class's `evalBody` tests
	 * `instanceof XPathNodeset` or reads `FunctionUtils.getSequence`. Every other
	 * argument is unpacked (`FunctionUtils.unpack`, `toString`, `toNumeric`,
	 * `toBoolean`), which throws on more than one node
	 * (`org/javarosa/xpath/XPathNodeset.java::unpack`).
	 */
	manyArguments?: (argumentCount: number) => ReadonlySet<number>;
	/** The node-set positions are admitted only together: Core takes its
	 * node-set branch only when every listed argument is a node-set. */
	manyArgumentsJointly?: true;
	/** Argument positions Core returns unchanged, so the caller unpacks them and
	 * the call's result carries what the argument holds. */
	passThrough?: (argumentCount: number) => ReadonlySet<number>;
	/** The call returns one of its `passThrough` arguments as its value, so it
	 * types as those arguments agree, as an `if` expression's branches do. */
	returnsBranch?: true;
	/**
	 * Argument positions Core reads as text and nothing else: it unpacks the
	 * argument and fails unless it holds a `String` (`instanceof String`, a
	 * `(String)` cast, or `FunctionUtils.java::getSequence`'s cast of a value
	 * that is no node-set or sequence), so a number, a yes or no or a date
	 * there fails for every input. The gate holds such a value, as CommCare
	 * does; each evaluator fails the run as Core fails it, and the builder's
	 * function card, the authoring guide and the function reference say so
	 * (`functionAvailability.ts::textArgumentSentence`).
	 */
	textArguments?: readonly number[];
	/** Core returns an integral Double, which `Recalculate.java::wrapData`
	 * stores as `IntegerData`, so the call types `int`. */
	integral?: true;
	/** Every successful call returns a finite Double. Even an integral
	 * conversion can return NaN, which Core's coalesce skips. */
	finiteNumber?: true;
	/** Core returns a Double that is whole when every argument is a whole
	 * number or a yes/no (`FunctionUtils.toNumeric` reads `true` as 1), which
	 * `Recalculate.java::wrapData` stores as `IntegerData`, so the call types
	 * `int` over `int` and yes/no arguments and `decimal` over anything else. */
	integralOverIntegers?: true;
}

/** What Core does beyond computing a value from its arguments: read the
 *  clock, draw a fresh value, wait, or re-read what it depends on. Each
 *  non-pure effect is a `VolatileXPathFuncExpr` in Core. */
export type FunctionEffect =
	| "pure"
	| "clock"
	| "fresh"
	| "delay"
	| "dependency";

/** A group for the builder's cards and the docs' function reference. */
export type FunctionFamily =
	| "constant"
	| "date"
	| "conversion"
	| "logic"
	| "math"
	| "text"
	| "aggregate"
	| "selection"
	| "conditional"
	| "random"
	| "geo"
	| "sequence"
	| "checklist"
	| "instance"
	| "data"
	| "utility"
	| "location";

/** Where a row's name comes from. */
export type FunctionSurface =
	/** Dispatched by Core's parser: a `jr-fn:*` key. */
	| { readonly kind: "core" }
	/** Installed by the Core site that evaluates it: a `jr-handler:*` key.
	 *  `entity`: a menu's entity list and detail (Formplayer
	 *  `MenuSessionRunnerService.java::addHereFuncHandler`, Android
	 *  `EntitySelectActivity.evalContext`); `form`: a form's evaluation
	 *  context (`FormDef.java::initEvalContext`); `detail-text`: a detail's
	 *  display text alone (`Text.java::evaluate`). */
	| {
			readonly kind: "handler";
			readonly installedBy: "entity" | "form" | "detail-text";
	  }
	/** A Nova spelling printed as the listed Core functions (none: its
	 *  argument alone), with no surface key of its own. */
	| { readonly kind: "lowered"; readonly to: readonly CoreFunctionName[] }
	/** A path's root, which `XPathPathExpr` reads while it builds the path;
	 *  no ordinary call. */
	| { readonly kind: "path-initializer" };

export interface FunctionRow extends FunctionSpec {
	readonly surface: FunctionSurface;
	readonly effect: FunctionEffect;
	readonly family: FunctionFamily;
	/** A document stores a use as the `call` arm (`types.ts::CALL_FUNCTIONS`). */
	readonly call?: true;
	/** A document stores a use as these arms of its own. */
	readonly arms?: readonly Expression["kind"][];
	/** The record dialect parses the name with this row's arity
	 *  (`expressionFunctions.ts::QUERY_FUNCTIONS`). */
	readonly recordDialect?: true;
	/** How the case store's compiler evaluates a call
	 *  (`lib/case-store/sql/compileExpression.ts`). */
	readonly caseStore?: CaseStoreGroup;
	/** A pure scalar call the worker's Search settings and form XPath share;
	 *  its caller still supplies the slot's scope and cardinality checks. */
	readonly searchScalar?: true;
	/** A form's case change computes the call as the submission is saved
	 *  (`lib/case-store/submissionEnvelope.ts`): in any of its members, or
	 *  only as the value a write saves. */
	readonly caseChange?: "member" | "write-value";
	/** The case store tests a device case row with the call outside its
	 *  compiler group (`compileExpression.ts`, the `cond` arm). */
	readonly caseRowTest?: true;
}

/** The case store's compiler groups: `math` and `datum-numeric` compile with
 *  the held-value rules for a case datum, `utf16` keeps Core's UTF-16 units
 *  through a nested calculation, `sequence` reads a sequence or a scalar by
 *  its argument's kind and position, `boolean` results compose into text or
 *  a bracket, and `scalar` compiles only where a calculated column reads it. */
export type CaseStoreGroup =
	| "math"
	| "datum-numeric"
	| "utf16"
	| "selection"
	| "sequence"
	| "boolean"
	| "data"
	| "scalar";

const NO_ARGUMENTS: ReadonlySet<number> = new Set();
const onlyWith =
	(count: number, ...positions: number[]) =>
	(argumentCount: number): ReadonlySet<number> =>
		argumentCount === count ? new Set(positions) : NO_ARGUMENTS;
const fromSecond = (argumentCount: number): ReadonlySet<number> =>
	new Set(
		Array.from({ length: Math.max(argumentCount - 1, 0) }, (_, i) => i + 1),
	);

type RowFacts = Omit<FunctionRow, keyof FunctionSpec | "surface"> &
	Partial<Pick<FunctionRow, "surface">>;
const spec = (
	returnType: XPathType,
	minArgs: number,
	maxArgs: number,
	paramTypes?: XPathType[],
): FunctionSpec => ({
	minArgs,
	maxArgs,
	returnType,
	...(paramTypes === undefined ? {} : { paramTypes }),
});
const num = (min: number, max: number, params?: XPathType[]) =>
	spec("number", min, max, params);
const str = (min: number, max: number, params?: XPathType[]) =>
	spec("string", min, max, params);
const bool = (min: number, max: number, params?: XPathType[]) =>
	spec("boolean", min, max, params);
const any = (min: number, max: number, params?: XPathType[]) =>
	spec("any", min, max, params);

/** A row: the Core signature, then what Nova knows of the function. A core
 *  row unless `facts.surface` says otherwise. */
function row(signature: FunctionSpec, facts: RowFacts): FunctionRow {
	return {
		...signature,
		...(facts.effect !== "pure" && { volatile: true }),
		surface: facts.surface ?? { kind: "core" },
		...facts,
	};
}
const pure = (family: FunctionFamily, extra: Partial<RowFacts> = {}) =>
	({ effect: "pure", family, ...extra }) as RowFacts;
const called = (
	family: FunctionFamily,
	...extras: readonly Partial<RowFacts>[]
) => pure(family, Object.assign({ call: true }, ...extras));
const armed = (
	family: FunctionFamily,
	arms: readonly Expression["kind"][],
	...extras: readonly Partial<RowFacts>[]
) => pure(family, Object.assign({ arms }, ...extras));
const dialect = { recordDialect: true } as const;
const caseStore = (group: CaseStoreGroup) => ({ caseStore: group }) as const;
const searchScalar = { searchScalar: true } as const;
const caseChange = { caseChange: "member" } as const;

/**
 * Every row, in the order the authoring surfaces list functions. Core rows
 * are keyed by `CoreFunctionName`, so a Core function without a row fails to
 * compile.
 */
export const FUNCTION_ROWS = {
	// ── Constants ─────────────────────────────────────────────────────
	true: row(bool(0, 0), armed("constant", ["term"], dialect)),
	false: row(bool(0, 0), armed("constant", ["term"], dialect)),
	pi: row(
		{ ...num(0, 0), finiteNumber: true },
		called("math", dialect, caseStore("math"), searchScalar),
	),

	// ── Date/Time (dates are numbers internally — days since epoch) ──
	today: row(num(0, 0), {
		...armed("date", ["today"], dialect),
		effect: "clock",
	}),
	now: row(num(0, 0), { ...armed("date", ["now"], dialect), effect: "clock" }),
	// string → date-as-number
	date: row(num(1, 1), armed("date", ["date-coerce"], dialect)),
	"format-date": row(
		str(2, 2, ["number", "string"]),
		armed("date", ["format-date"], dialect),
	),
	"format-date-for-calendar": row(
		str(2, 3, ["number", "string"]),
		called("date"),
	),

	// ── Type conversion ───────────────────────────────────────────────
	// any → boolean (explicit cast)
	boolean: row(
		{ ...bool(1, 1), booleanCoercion: [0] },
		called("conversion", dialect, caseStore("boolean"), searchScalar),
	),
	// XPathNumberFunc: FunctionUtils.toNumeric of its argument.
	number: row(
		{ ...num(1, 1), integralOverIntegers: true },
		called("conversion", dialect, caseStore("datum-numeric"), searchScalar),
	),
	// XPathIntFunc: FunctionUtils.toInt truncates through long.
	int: row(
		{ ...num(1, 1), integral: true },
		called("conversion", dialect, caseStore("datum-numeric"), searchScalar),
	),
	double: row(num(1, 1), armed("conversion", ["double"], searchScalar)),
	// any → string (explicit cast). The record dialect states its own arity.
	string: row(
		str(1, 1),
		called("conversion", caseStore("scalar"), searchScalar),
	),
	"boolean-from-string": row(
		bool(1, 1),
		called("conversion", dialect, caseStore("boolean"), searchScalar),
	),

	// ── Boolean / Logic ───────────────────────────────────────────────
	not: row(bool(1, 1, ["boolean"]), armed("logic", ["not"], dialect)),
	"is-blank": row(bool(1, 1), {
		...armed("logic", ["is-blank"], dialect),
		// `fromExpression.ts::emitExpression`, the `is-blank` arm.
		surface: { kind: "lowered", to: ["string", "count", "string-length"] },
	}),

	// ── Numeric (1 arg) ───────────────────────────────────────────────
	abs: row(
		num(1, 1, ["number"]),
		called("math", dialect, caseStore("datum-numeric"), searchScalar),
	),
	// XPathCeilingFunc: Math.ceil.
	ceiling: row(
		{ ...num(1, 1, ["number"]), integral: true },
		called("math", dialect, caseStore("datum-numeric"), searchScalar),
	),
	// XPathFloorFunc: Math.floor.
	floor: row(
		{ ...num(1, 1, ["number"]), integral: true },
		called("math", dialect, caseStore("datum-numeric"), searchScalar),
	),
	// XPathRoundFunc: Math.floor(x + 0.5); Core has no two-argument round.
	round: row(
		{ ...num(1, 1, ["number"]), integral: true },
		called("math", dialect, caseStore("datum-numeric"), searchScalar),
	),
	log: row(
		num(1, 1, ["number"]),
		called("math", dialect, caseStore("math"), searchScalar),
	),
	log10: row(
		num(1, 1, ["number"]),
		called("math", dialect, caseStore("math"), searchScalar),
	),
	sqrt: row(
		num(1, 1, ["number"]),
		called("math", dialect, caseStore("math"), searchScalar),
	),
	exp: row(
		num(1, 1, ["number"]),
		called("math", dialect, caseStore("math"), searchScalar),
	),
	sin: row(
		num(1, 1, ["number"]),
		called("math", dialect, caseStore("math"), searchScalar),
	),
	cos: row(
		num(1, 1, ["number"]),
		called("math", dialect, caseStore("math"), searchScalar),
	),
	tan: row(
		num(1, 1, ["number"]),
		called("math", dialect, caseStore("math"), searchScalar),
	),
	asin: row(
		num(1, 1, ["number"]),
		called("math", dialect, caseStore("math"), searchScalar),
	),
	acos: row(
		num(1, 1, ["number"]),
		called("math", dialect, caseStore("math"), searchScalar),
	),
	atan: row(
		num(1, 1, ["number"]),
		called("math", dialect, caseStore("math"), searchScalar),
	),

	// ── Numeric (2 args) ──────────────────────────────────────────────
	pow: row(
		num(2, 2, ["number", "number"]),
		called("math", dialect, caseStore("math"), searchScalar),
	),
	atan2: row(
		num(2, 2, ["number", "number"]),
		called("math", dialect, caseStore("math"), searchScalar),
	),

	// ── String functions ──────────────────────────────────────────────
	// XPathStringLengthFunc: Double.valueOf(s.length()).
	"string-length": row(
		{ ...num(1, 1, ["string"]), integral: true, finiteNumber: true },
		called(
			"text",
			dialect,
			caseStore("datum-numeric"),
			searchScalar,
			caseChange,
		),
	),
	"upper-case": row(str(1, 1, ["string"]), called("text", searchScalar)),
	"lower-case": row(str(1, 1, ["string"]), called("text", searchScalar)),
	"normalize-space": row(str(1, 1, ["string"]), {
		...called("text", dialect, searchScalar),
		// Two `replace` calls (`fromExpression.ts::emitExpression`).
		surface: { kind: "lowered", to: ["replace"] },
	}),
	contains: row(
		bool(2, 2, ["string", "string"]),
		called("text", dialect, caseStore("boolean"), searchScalar),
	),
	"starts-with": row(
		bool(2, 2, ["string", "string"]),
		armed("text", ["match"], dialect),
	),
	"ends-with": row(
		bool(2, 2, ["string", "string"]),
		called("text", dialect, caseStore("boolean"), searchScalar),
	),
	"substring-before": row(
		str(2, 2, ["string", "string"]),
		called("text", dialect, caseStore("utf16"), searchScalar),
	),
	"substring-after": row(
		str(2, 2, ["string", "string"]),
		called("text", dialect, caseStore("utf16"), searchScalar),
	),
	translate: row(
		str(3, 3, ["string", "string", "string"]),
		called("text", dialect, caseStore("utf16"), searchScalar),
	),
	replace: row(str(3, 3, ["string", "string", "string"]), called("text")),
	substr: row(
		str(2, 3, ["string", "number"]),
		called("text", dialect, caseStore("scalar"), searchScalar, caseChange),
	),
	regex: row(
		bool(2, 2, ["string", "string"]),
		armed("text", ["matches-pattern"]),
	),

	// ── Nodeset / Aggregation ─────────────────────────────────────────
	// XPathCountFunc / XPathSumFunc: a non-node-set argument throws.
	count: row(
		{ ...num(1, 1), manyArguments: onlyWith(1, 0) },
		armed("aggregate", ["count"]),
	),
	// XPathSumFunc adds each node's toNumeric.
	sum: row(
		{ ...num(1, 1), manyArguments: onlyWith(1, 0), integralOverIntegers: true },
		called("aggregate", dialect),
	),
	// XPathPositionFunc casts its argument to XPathNodeset and reads its first
	// reference, so several nodes are read; the result is an integral Double.
	position: row(
		{
			...num(0, 1),
			manyArguments: onlyWith(1, 0),
			integral: true,
			finiteNumber: true,
		},
		called("aggregate"),
	),

	// ── Multi-select helpers ──────────────────────────────────────────
	selected: row(
		bool(2, 2, ["string", "string"]),
		armed("selection", ["multi-select-contains"]),
	),
	// XPathSelectedFunc: each argument must unpack to a String.
	"is-selected": row(
		{ ...bool(2, 2, ["string", "string"]), textArguments: [0, 1] },
		called("selection", dialect, caseStore("selection"), searchScalar),
	),
	// XPathCountSelectedFunc: Double.valueOf(splitOnSpaces(s).length).
	"count-selected": row(
		{
			...num(1, 1, ["string"]),
			integral: true,
			finiteNumber: true,
			textArguments: [0],
		},
		called("selection", dialect, caseStore("selection"), searchScalar),
	),
	// XPathSelectedAtFunc casts its first argument to String.
	"selected-at": row(
		{ ...str(2, 2, ["string", "number"]), textArguments: [0] },
		called("selection", dialect, caseStore("utf16"), searchScalar),
	),

	// ── Variadic (all-any params) ─────────────────────────────────────
	// XPathConcatFunc: one node-set argument is joined; otherwise each unpacks.
	concat: row(
		{ ...str(0, -1), manyArguments: onlyWith(1, 0) },
		armed("text", ["concat"], dialect),
	),
	// XPathJoinFunc: the second of two may be a node-set or a sequence.
	join: row(
		{ ...str(1, -1), manyArguments: onlyWith(2, 1) },
		called("text", dialect, caseStore("scalar")),
	),
	// XPathJoinChunkFunc: the third of three may be a node-set.
	"join-chunked": row(
		{ ...str(3, -1), manyArguments: onlyWith(3, 2) },
		called("text", dialect, caseStore("utf16")),
	),
	// XpathCoalesceFunc: arguments before the last unpack; the last is returned
	// as it evaluates.
	coalesce: row(
		{
			...any(1, -1),
			passThrough: (argumentCount) => new Set([argumentCount - 1]),
		},
		armed("logic", ["coalesce"], dialect),
	),
	// XPathDependFunc: returns its first argument as evaluated and never reads
	// the rest.
	depend: row(
		{
			...any(1, -1),
			manyArguments: fromSecond,
			passThrough: () => new Set([0]),
		},
		{ ...called("utility"), effect: "dependency" },
	),
	// XPathMinFunc / XPathMaxFunc: one node-set argument is read whole;
	// otherwise each argument goes through toNumeric.
	min: row(
		{
			...num(1, -1),
			manyArguments: onlyWith(1, 0),
			integralOverIntegers: true,
		},
		called("math", dialect, caseStore("math"), searchScalar),
	),
	max: row(
		{
			...num(1, -1),
			manyArguments: onlyWith(1, 0),
			integralOverIntegers: true,
		},
		called("math", dialect, caseStore("math"), searchScalar),
	),

	// ── Conditionals (polymorphic return) ─────────────────────────────
	if: row(
		{
			...any(3, 3, ["boolean"]),
			evaluation: "lazy",
			// XPathIfFunc: the branch taken is returned without unpacking.
			passThrough: () => new Set([1, 2]),
		},
		armed("conditional", ["if", "switch"], dialect),
	),
	cond: row(
		{
			...any(3, -1),
			evaluation: "lazy",
			argumentStep: 2,
			// XPathCondFunc: each condition goes through toBoolean; the branch
			// taken (an odd argument, or the last) is returned as it evaluates.
			returnsBranch: true,
			passThrough: (argumentCount) =>
				new Set(
					Array.from({ length: argumentCount }, (_, index) => index).filter(
						(index) => index % 2 === 1 || index === argumentCount - 1,
					),
				),
		},
		called("conditional", dialect, {
			caseChange: "write-value",
			caseRowTest: true,
		}),
	),

	// ── Volatile ──────────────────────────────────────────────────────
	random: row(num(0, 0), { ...called("random"), effect: "fresh" }),
	uuid: row(str(0, 1), {
		...called("random", dialect, caseChange),
		effect: "fresh",
	}),
	// A saved starting value whose DateTime cast belongs to XForms setvalue:
	// printed as its argument alone (`fromExpression.ts::toWire`).
	"device-datetime-default": row(any(1, 1), {
		...called("date"),
		surface: { kind: "lowered", to: [] },
	}),

	// ── Geo ───────────────────────────────────────────────────────────
	// Each geo function casts both arguments to String.
	distance: row(
		{ ...num(2, 2, ["string", "string"]), textArguments: [0, 1] },
		called("geo"),
	),
	"closest-point-on-polygon": row(
		{ ...str(2, 2, ["string", "string"]), textArguments: [0, 1] },
		called("geo"),
	),
	"is-point-inside-polygon": row(
		{ ...bool(2, 2, ["string", "string"]), textArguments: [0, 1] },
		called("geo"),
	),

	// ── Sort / Collection ─────────────────────────────────────────────
	sort: row(
		{ ...str(1, 2), booleanCoercion: [1] },
		called("sequence", dialect, caseStore("utf16")),
	),
	"sort-by": row(
		{ ...str(2, 3), booleanCoercion: [2] },
		called("sequence", dialect, caseStore("utf16")),
	),
	// XPathDistinctValuesFunc reads its argument through getSequence.
	"distinct-values": row(
		{
			minArgs: 1,
			maxArgs: 1,
			returnType: "sequence",
			manyArguments: onlyWith(1, 0),
			textArguments: [0],
		},
		called("sequence", dialect, caseStore("sequence")),
	),
	// XPathIndexOfFunc reads its first argument through getSequence and returns
	// a zero-based integral Double when found, the empty string otherwise, so
	// it is not integral.
	"index-of": row(
		{ ...any(2, 2), manyArguments: onlyWith(2, 0), textArguments: [0] },
		called("sequence", dialect, caseStore("sequence")),
	),

	// ── Checklist ─────────────────────────────────────────────────────
	// XPathChecklistFunc: the third of three may be a node-set.
	checklist: row(
		{ ...bool(2, -1), manyArguments: onlyWith(3, 2) },
		called("checklist", dialect, caseStore("boolean")),
	),
	// XPathWeightedChecklistFunc: the third and fourth of four are read as
	// node-sets only when both are; otherwise every argument unpacks.
	"weighted-checklist": row(
		{
			...bool(2, -1),
			argumentStep: 2,
			manyArguments: onlyWith(4, 2, 3),
			manyArgumentsJointly: true,
		},
		called("checklist", dialect, caseStore("boolean")),
	),

	// ── Secondary Instances ──────────────────────────────────────────
	instance: row(
		{
			minArgs: 1,
			maxArgs: 1,
			returnType: "nodeset",
			paramTypes: ["string"],
		},
		{ ...pure("instance"), surface: { kind: "path-initializer" } },
	),
	current: row(
		{ minArgs: 0, maxArgs: 0, returnType: "nodeset" },
		{ ...pure("instance"), surface: { kind: "path-initializer" } },
	),

	// ── Crypto / Utility ──────────────────────────────────────────────
	checksum: row(
		str(2, 2, ["string", "string"]),
		called("data", dialect, caseStore("data")),
	),
	"encrypt-string": row(
		str(3, 3, ["string", "string", "string"]),
		called("data"),
	),
	"decrypt-string": row(
		str(3, 3, ["string", "string", "string"]),
		called("data"),
	),
	"json-property": row(
		str(2, 2, ["string", "string"]),
		called("data", dialect, caseStore("data")),
	),
	"id-compress": row(str(5, 5), called("data", dialect, caseStore("data"))),
	// XPathSleepFunc: returns its second argument as evaluated.
	sleep: row(
		{ ...any(2, 2, ["number", "any"]), passThrough: () => new Set([1]) },
		{ ...called("utility"), effect: "delay" },
	),

	// ── Handlers a Core site installs ─────────────────────────────────
	// The worker's location: Android's entity list and detail and
	// Formplayer's menu session install it (`sites.ts`).
	here: row(str(0, 0), {
		...armed("location", ["here"]),
		surface: { kind: "handler", installedBy: "entity" },
	}),
	// `FormDef.initEvalContext` installs both form text handlers.
	"jr:itext": row(str(1, 1, ["string"]), {
		...armed("text", ["itext"]),
		surface: { kind: "handler", installedBy: "form" },
	}),
	"jr:choice-name": row(str(2, 2, ["string", "string"]), {
		...armed("text", ["choice-name"]),
		surface: { kind: "handler", installedBy: "form" },
	}),
	// `Text.evaluate` installs both for a detail's display text alone; no
	// expression slot evaluates there.
	format_date: row(str(2, 2, ["number", "string"]), {
		...pure("date"),
		surface: { kind: "handler", installedBy: "detail-text" },
	}),
	// `Text.evaluate` returns `String.valueOf(Calendar.DAY_OF_WEEK)`.
	dow: row(str(0, 0), {
		...pure("date"),
		surface: { kind: "handler", installedBy: "detail-text" },
	}),
} as const satisfies Record<CoreFunctionName, FunctionRow> &
	Record<string, FunctionRow>;

export type FunctionName = keyof typeof FUNCTION_ROWS;

/** Every row, in table order. */
export const FUNCTION_ROW_ENTRIES: readonly (readonly [
	FunctionName,
	FunctionRow,
])[] = Object.entries(FUNCTION_ROWS) as [FunctionName, FunctionRow][];

/** The row of `name`, if the table holds one. */
export function functionRow(name: string): FunctionRow | undefined {
	return Object.hasOwn(FUNCTION_ROWS, name)
		? (FUNCTION_ROWS as Record<string, FunctionRow>)[name]
		: undefined;
}

/** The names whose rows match `test`, in table order. */
export function functionNames(
	test: (row: FunctionRow, name: FunctionName) => boolean,
): FunctionName[] {
	return FUNCTION_ROW_ENTRIES.filter(([name, entry]) => test(entry, name)).map(
		([name]) => name,
	);
}
