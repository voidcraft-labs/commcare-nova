// lib/domain/expression/slotConstraints.ts
//
// The downward-flowing TYPE CONSTRAINT the card editor threads to every
// value slot. A `SlotConstraint` answers, for one position in a
// Predicate / Expression tree, "what may go here and stay
// type-correct?" — the editor's pickers consume it to offer ONLY valid
// choices (disable-with-reason, never dim), so the authored AST is valid
// by construction and the commit gate is never surprised.
//
// Every constraint's accept-set is computed from the SAME forward rules
// the type checker rejects against (`compatibleTypesFor` →
// `typesCompatible`, `MATCH_PROPERTY_TYPES_BY_MODE`, `ORDERED_TYPES`,
// `isNumeric` / `isDateOrDatetime` / `TEXT_SHAPED_TYPES`) — co-located in
// `typeChecker.ts` — so the offered-set can never drift from the
// accept-set. This module adds NO second table; it only shapes the
// checker's verdicts into per-slot descriptors.

import type { CasePropertyDataType } from "@/lib/domain/casePropertyTypes";
import type { ExpressionContext } from "./context";
import {
	isValueStorageAssignable,
	isWriteAssignable,
	matchValueTypes,
	permitsBlankMatchValue,
} from "./ruleSets";
import {
	ALL_RESOLVED_TYPES,
	ANY_TYPE,
	comparisonObjectTypesFor,
	comparisonOperatorsFor,
	compatibleTypesFor,
	isDateOrDatetime,
	isNumeric,
	type ResolvedType,
	TEXT_SHAPED_TYPES,
	type ValueExpressionResultClass,
	valueExpressionKindResultClass,
	wholeExpressionPosition,
} from "./typeChecker";
import type { ComparisonKind, Expression, MatchMode } from "./types";

// ── The descriptor ────────────────────────────────────────────────

/**
 * A type constraint on one tree slot.
 *
 *   - `accepts` — the result types admissible here, or `"any"` for no
 *     narrowing (a slot whose subject is unresolved, or a position like
 *     `concat`'s parts where every value coerces to the result type).
 *   - `nonEmpty` — a literal placed here may not be the empty string
 *     (`match.value`: every match mode collapses an empty value to a
 *     non-match).
 *   - `termOnly` — an explicitly restricted slot admits only a `term`
 *     arm. Match values may contain composed expressions.
 */
export interface SlotConstraint {
	readonly accepts: ReadonlySet<ResolvedType> | "any";
	/** The owner can explain a narrower requirement than the types alone. */
	readonly reason?: string;
	readonly nonEmpty?: boolean;
	readonly termOnly?: boolean;
	/** Inherited by alternatives a detail template prints, including in text. */
	readonly columnOutput?: true;
	/** An arithmetic operand can accept any scalar in a calculated column.
	 * Start new literals as numbers without narrowing the author's choices. */
	readonly numericSeed?: true;
}

/** The unconstrained slot — the additive default while plumbing, and
 *  the constraint for a Predicate-clause slot (a Predicate has no result
 *  type to narrow). */
export const ANY_CONSTRAINT: SlotConstraint = { accepts: "any" };

export function outputSlotConstraint(
	ctx: ExpressionContext,
	constraint: SlotConstraint = ANY_CONSTRAINT,
): SlotConstraint {
	return wholeExpressionPosition(ctx) === "column-output"
		? { ...constraint, columnOutput: true }
		: constraint;
}

// ── Type sets the factories draw on (built from the checker's rules) ──

const NUMERIC_TYPES: ReadonlySet<ResolvedType> = new Set(
	ALL_RESOLVED_TYPES.filter(isNumeric),
);
/** What `date-coerce` / `datetime-coerce` read: text, a date or a date and
 *  time, or a number of days since 1 January 1970. */
const COERCE_OPERAND_TYPES: ReadonlySet<ResolvedType> = new Set([
	...TEXT_SHAPED_TYPES,
	"date",
	"datetime",
	...NUMERIC_TYPES,
]);

const DATE_TYPES: ReadonlySet<ResolvedType> = new Set(
	ALL_RESOLVED_TYPES.filter(isDateOrDatetime),
);
const DATE_OPERAND_CONSTRAINT: SlotConstraint = { accepts: DATE_TYPES };
/** Anything `double` reads — a text-shaped string or an already-numeric
 *  value (mirrors `checkExpression`'s `double` arm). */
const TEXT_OR_NUMERIC_TYPES: ReadonlySet<ResolvedType> = new Set<ResolvedType>([
	...TEXT_SHAPED_TYPES,
	...NUMERIC_TYPES,
]);

/** Result types that have at least one compatible counterpart under
 * the checker's own `typesCompatible` table. */
const COMPARABLE_SUBJECT_TYPES: ReadonlySet<ResolvedType> = new Set(
	ALL_RESOLVED_TYPES.filter((type) => compatibleTypesFor(type).size > 0),
);

/** Result types the editor can author as a non-null literal. Select values
 * author through their text representation, while a geopoint has no literal
 * control (only a property/input read can produce one). Membership requires
 * at least one non-null value at the schema layer, so a subject whose only
 * literal-compatible value is null must not be offered by the editor. */
const AUTHORABLE_NON_NULL_LITERAL_TYPES: ReadonlySet<ResolvedType> = new Set([
	"text",
	"int",
	"decimal",
	"date",
	"datetime",
	"time",
]);

const IN_SUBJECT_TYPES: ReadonlySet<ResolvedType> = new Set(
	ALL_RESOLVED_TYPES.filter((subjectType) => {
		const compatible = compatibleTypesFor(subjectType);
		return [...AUTHORABLE_NON_NULL_LITERAL_TYPES].some((literalType) =>
			compatible.has(literalType),
		);
	}),
);

function comparisonSubjectTypes(
	kind: ComparisonKind,
): ReadonlySet<ResolvedType> {
	return new Set(
		ALL_RESOLVED_TYPES.filter(
			(type) =>
				COMPARABLE_SUBJECT_TYPES.has(type) &&
				comparisonOperatorsFor(type).has(kind),
		),
	);
}

/** Stable descriptors keep picker memoization intact across renders. */
const COMPARISON_SUBJECT_CONSTRAINTS: Readonly<
	Record<ComparisonKind, SlotConstraint>
> = {
	eq: { accepts: comparisonSubjectTypes("eq") },
	neq: { accepts: comparisonSubjectTypes("neq") },
	gt: { accepts: comparisonSubjectTypes("gt") },
	gte: { accepts: comparisonSubjectTypes("gte") },
	lt: { accepts: comparisonSubjectTypes("lt") },
	lte: { accepts: comparisonSubjectTypes("lte") },
};

const IN_SUBJECT_CONSTRAINT: SlotConstraint = {
	accepts: IN_SUBJECT_TYPES,
};
// ── Per-slot constraint factories ─────────────────────────────────
//
// One per typed slot family. Each delegates its accept-set to the
// checker's forward rules; the structural flags encode the per-operator
// shape rules the checker enforces.

/** A comparison's subject slot (`left`). The allowed result types are the
 * exact inverse of `checkComparison`: the operator must admit the type, and
 * that type must have at least one compatible value on the other side. */
export function comparisonSubjectConstraint(
	kind: ComparisonKind,
): SlotConstraint {
	return COMPARISON_SUBJECT_CONSTRAINTS[kind];
}

/** An `in` subject must be scalar-comparable with at least one literal type. */
export function inSubjectConstraint(): SlotConstraint {
	return IN_SUBJECT_CONSTRAINT;
}

/** A `between` subject follows the same ordered-type rule as the four
 * ordering comparisons. Deriving through the comparison inverse keeps the
 * two authoring surfaces locked to the checker. */
export function betweenSubjectConstraint(): SlotConstraint {
	return COMPARISON_SUBJECT_CONSTRAINTS.gte;
}

/** Any value can be tested for blankness. */
export function absenceSubjectConstraint(): SlotConstraint {
	return ANY_CONSTRAINT;
}

/** A comparison's object slot (`eq`/`neq`/`gt`/… right): any value type
 *  compatible with the subject. */
export function comparisonObjectConstraint(
	kind: ComparisonKind,
	subjectType: ResolvedType | undefined,
): SlotConstraint {
	return { accepts: comparisonObjectTypesFor(kind, subjectType) };
}

/** A `between` bound (`lower`/`upper`): compatible with the ordered
 *  subject. */
export function betweenBoundConstraint(
	subjectType: ResolvedType | undefined,
): SlotConstraint {
	return { accepts: compatibleTypesFor(subjectType) };
}

/** An `in` membership literal: compatible with the subject. */
export function inValueConstraint(
	subjectType: ResolvedType | undefined,
): SlotConstraint {
	return { accepts: compatibleTypesFor(subjectType) };
}

/** A `match` value: an expression whose result type the mode admits. */
export function matchValueConstraint(
	mode: MatchMode,
	searchOnly = false,
): SlotConstraint {
	return {
		accepts: matchValueTypes(mode, searchOnly),
		nonEmpty: !permitsBlankMatchValue(mode, searchOnly),
	};
}

/** A `within-distance` center: a geopoint or a text-encoded coordinate. */
export function withinCenterConstraint(): SlotConstraint {
	return { accepts: new Set<ResolvedType>(["geopoint", "text"]) };
}

const NUMBER_OPERAND: SlotConstraint = { accepts: NUMERIC_TYPES };
const DOUBLE_OPERAND: SlotConstraint = { accepts: TEXT_OR_NUMERIC_TYPES };
const PRINTED_VALUE: SlotConstraint = { accepts: "any", columnOutput: true };
const COLUMN_NUMBER_OPERAND: SlotConstraint = {
	...PRINTED_VALUE,
	numericSeed: true,
};

/** A calculated column converts its selected scalar to a number on the device. */
export function arithOperandConstraint(
	result?: SlotConstraint,
): SlotConstraint {
	return result?.columnOutput ? COLUMN_NUMBER_OPERAND : NUMBER_OPERAND;
}

/** A bare-numeric operand (`double` reads text-or-numeric; `date-add`'s
 *  quantity is numeric). */
export function numericConstraint(): SlotConstraint {
	return { accepts: NUMERIC_TYPES };
}

/** `double`'s operand — a text-shaped string or an already-numeric value. */
export function doubleOperandConstraint(
	result?: SlotConstraint,
): SlotConstraint {
	return result?.columnOutput ? PRINTED_VALUE : DOUBLE_OPERAND;
}

/** A `concat` part or `string` argument can have any scalar type. Only
 * the column's permission to print unlike alternatives passes through. */
export function printedValueConstraint(
	result: SlotConstraint = ANY_CONSTRAINT,
): SlotConstraint {
	return result.columnOutput ? PRINTED_VALUE : ANY_CONSTRAINT;
}

/** A `date-add` / `format-date` date operand: date or datetime. */
export function dateOperandConstraint(): SlotConstraint {
	return DATE_OPERAND_CONSTRAINT;
}

/**
 * The date operand of `date-add`, narrowed by the slot that consumes the
 * whole expression.
 *
 * `date-add` returns exactly the type of its date operand. A generic date
 * operand constraint therefore is not enough when the parent accepts only
 * `date` or only `datetime`: offering the other temporal arm would construct
 * an invalid result. This helper is the inverse of that result-following rule
 * in `checkExpression` — intersect the parent result set with the two legal
 * operand types. Structural flags belong to the outer slot and deliberately
 * do not flow into the calculated expression's child.
 */
export function dateAddOperandConstraint(
	resultConstraint: SlotConstraint,
): SlotConstraint {
	if (resultConstraint.accepts === "any") return DATE_OPERAND_CONSTRAINT;
	const acceptedResults: ReadonlySet<ResolvedType> = resultConstraint.accepts;
	return {
		accepts: new Set(
			[...DATE_TYPES].filter((type) => acceptedResults.has(type)),
		),
	};
}

/**
 * Narrow one branch slot by the types already established by its siblings.
 *
 * `if`, `switch`, and `coalesce` all use the type checker's same branch
 * agreement rule: concrete sibling results must be mutually compatible, and
 * a null (`_any`) sibling adds no restriction. The editor can pass every
 * sibling's resolved type here and give the returned constraint to the branch
 * picker, preventing a new branch from disagreeing with either the parent
 * result slot or its peers.
 *
 * `undefined` (an unresolved sibling) and `_any` (a null-only sibling) are
 * neutral. Structural flags stay attached to the returned descriptor because
 * they describe the branch slot itself. If already-concrete siblings disagree,
 * or no type satisfies both parent and sibling constraints, `accepts` is the
 * empty set — there is no replacement of this branch that can make the other
 * saved branches agree.
 */
export function branchConstraint(
	resultConstraint: SlotConstraint,
	...siblingTypes: readonly (ResolvedType | undefined)[]
): SlotConstraint {
	if (resultConstraint.columnOutput) return resultConstraint;
	const concreteSiblingTypes = siblingTypes.filter(
		(type): type is ResolvedType => type !== undefined && type !== ANY_TYPE,
	);
	if (concreteSiblingTypes.length === 0) return resultConstraint;

	const established = concreteSiblingTypes[0];
	if (
		concreteSiblingTypes.some(
			(type) => !compatibleTypesFor(established).has(type),
		)
	) {
		return { ...resultConstraint, accepts: new Set<ResolvedType>() };
	}

	const siblingCompatible = compatibleTypesFor(established);
	if (resultConstraint.accepts === "any") {
		return { ...resultConstraint, accepts: siblingCompatible };
	}
	return {
		...resultConstraint,
		accepts: new Set(
			[...resultConstraint.accepts].filter((type) =>
				siblingCompatible.has(type),
			),
		),
	};
}

/** A `date-coerce` / `datetime-coerce` operand: a text-shaped value, an
 *  already-date-shaped one (identity / widening coercion), or a number of
 *  days since 1 January 1970. The checker's record coerce arms accept all
 *  three, and the offered set must match the accept set; the position rules
 *  (a whole number of days in CSQL, no fraction on a device) are the
 *  whole-rule verdict's. */
export function coerceOperandConstraint(): SlotConstraint {
	return { accepts: COERCE_OPERAND_TYPES };
}

/**
 * A value that will be STORED — a case-operation write, or an operation
 * facet whose result lands verbatim in the case block.
 *
 * Write assignability is deliberately narrower than comparison
 * compatibility (`isWriteAssignable`): `int` widens to `decimal`, text and
 * single-select interchange, and a number or a date saves to text as the
 * text a device submits for it, but nothing else crosses. The accept-set is
 * computed by asking that exact function about every resolved type, so the
 * picker's offered-set is the checker's own rule rather than a second table
 * that could drift from it. Several destinations (a property two writers
 * disagree about) intersect. A case's name, owner or id
 * (`identifierText`) takes text and a choice alone.
 */
export function storageAssignmentConstraint(
	destinationTypes: readonly CasePropertyDataType[],
	identifierText = false,
): SlotConstraint {
	const destinations = [...new Set(destinationTypes)];
	if (destinations.length === 0) {
		return {
			accepts: new Set(ALL_RESOLVED_TYPES.filter((type) => type !== ANY_TYPE)),
		};
	}
	return {
		accepts: new Set(
			ALL_RESOLVED_TYPES.filter((type) =>
				destinations.every((destination) =>
					identifierText
						? isValueStorageAssignable(type, destination)
						: isWriteAssignable(type, destination, false),
				),
			),
		),
	};
}

// ── Admission helpers (consumed by the pickers) ───────────────────

/** Does the constraint admit a value of resolved type `t`? `"any"`
 *  admits everything. Used to filter property / input / literal sources. */
export function acceptsType(c: SlotConstraint, t: ResolvedType): boolean {
	return c.accepts === "any" || c.accepts.has(t);
}

/** The concrete result types a hard-typed kind class can produce — the
 *  set a kind's result is tested against the slot's `accepts`. */
const RESULT_CLASS_TYPES: Record<
	Exclude<ValueExpressionResultClass, "depends">,
	readonly ResolvedType[]
> = {
	numeric: ["int", "decimal"],
	text: ["text"],
	date: ["date"],
	datetime: ["datetime"],
	"date-or-datetime": ["date", "datetime"],
	int: ["int"],
};

/**
 * Can a `Expression` of `kind` be placed in a slot with constraint
 * `c` and stay type-correct? `"depends"` kinds (`term`/`if`/`switch`/
 * `coalesce`) are always admissible — they propagate `c` to their inner
 * slots. A hard-typed kind is admitted iff its result class intersects
 * `c.accepts`. A `termOnly` slot admits only `term`.
 */
export function admitsValueExpressionKind(
	kind: Expression["kind"],
	c: SlotConstraint,
): { admitted: boolean; reason?: string } {
	if (c.termOnly && kind !== "term") {
		return { admitted: false, reason: "This spot takes a single value" };
	}
	const cls = valueExpressionKindResultClass(kind);
	if (cls === "depends") return { admitted: true };
	if (c.accepts === "any") return { admitted: true };
	const accepts = c.accepts;
	const admitted = RESULT_CLASS_TYPES[cls].some((t) => accepts.has(t));
	return admitted
		? { admitted: true }
		: { admitted: false, reason: reasonFor(c) };
}

// ── Reason copy ───────────────────────────────────────────────────
//
// Person-to-person phrasing for a disabled choice's tooltip — names what
// the slot WANTS, not the internal null-universal token.

const FRIENDLY_TYPE: Partial<Record<ResolvedType, string>> = {
	int: "a number",
	decimal: "a number",
	text: "text",
	single_select: "text",
	multi_select: "text",
	date: "a date",
	datetime: "a date and time",
	time: "a time",
	geopoint: "a place",
};

/** A short "needs X" phrase from a constraint's accept-set, for a
 *  disabled choice. `"any"` (unconstrained) returns a generic line. */
export function reasonFor(c: SlotConstraint): string {
	if (c.reason !== undefined) return c.reason;
	if (c.accepts === "any") return "Not available here";
	const names = new Set<string>();
	for (const t of c.accepts) {
		const friendly = FRIENDLY_TYPE[t];
		if (friendly) names.add(friendly);
	}
	if (names.size === 0) return "Not available here";
	const list = [...names];
	const phrase =
		list.length === 1
			? list[0]
			: `${list.slice(0, -1).join(", ")} or ${list[list.length - 1]}`;
	return `Needs ${phrase} to match what it's compared with`;
}
