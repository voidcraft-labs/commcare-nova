// components/builder/shared/functionCallModel.ts
//
// The function card's state model: which functions a place offers (the
// admission cells, `lib/domain/expression/functionOffers.ts`), each
// function's arguments as the table types them, and the edits the card
// makes (choose another function, add or remove an argument). The card
// renders this model; `__tests__/functionCallModel.test.ts` holds it to the
// cells and to the commit gate.

import {
	ANY_CONSTRAINT,
	acceptsType,
	arithOperandConstraint,
	CALL_ROWS,
	type CallFunction,
	convertsColumnOperands,
	type Expression,
	type ExpressionContext,
	type ExpressionOfKind,
	type FunctionOffer,
	functionCallSeed,
	leastAuthoredArity,
	offeredCalls,
	outputSlotConstraint,
	printedValueConstraint,
	type ScalarType,
	type SlotConstraint,
	term,
} from "@/lib/domain/expression";
import {
	textArgumentPositions,
	textArgumentSentence,
} from "@/lib/domain/expression/functionAvailability";
import type {
	FunctionFamily,
	FunctionRow,
} from "@/lib/domain/expression/vocabulary/functions";
import { seedLiteralForSlot } from "./cards/reseed";
import { argumentName, FUNCTION_COPY } from "./functionCallCopy";

/** How the card edits one argument: a value, typed by the row's parameter
 *  type, or a condition (`cond()`'s tests). */
export type ArgumentUse =
	| {
			readonly kind: "value";
			readonly name: string;
			readonly constraint: SlotConstraint;
	  }
	| { readonly kind: "condition"; readonly name: string };

export function callRow(fn: CallFunction): FunctionRow {
	const row = CALL_ROWS.find(([name]) => name === fn)?.[1];
	if (row === undefined) throw new Error(`${fn} is not a stored call.`);
	return row;
}

/** A conversion in a column always asks Core to read the selected
 * scalar, including inside a test. A cond() only passes the caller's
 * result position on to its answers. Keep a Search sequence intact. */
export function editedCallArguments(
	call: ExpressionOfKind<"call">,
	ctx: ExpressionContext,
	constraint: SlotConstraint = ANY_CONSTRAINT,
): readonly ArgumentUse[] {
	const operands = convertsColumnOperands(call)
		? outputSlotConstraint(ctx, constraint)
		: call.fn === "cond"
			? constraint
			: ANY_CONSTRAINT;
	return functionArguments(call.fn, call.args.length, operands);
}

/** Each argument of a call of `fn` with `count` arguments. */
export function functionArguments(
	fn: CallFunction,
	count: number,
	operands: SlotConstraint = ANY_CONSTRAINT,
): readonly ArgumentUse[] {
	const row = callRow(fn);
	return Array.from({ length: count }, (_, index): ArgumentUse => {
		const name = argumentName(fn, index, count);
		// `XPathCondFunc` reads each test through `toBoolean` and returns
		// the value after the first that holds, or the last.
		if (fn === "cond" && index % 2 === 0 && index < count - 1)
			return { kind: "condition", name };
		// Only cond returns an argument as-is. A string conversion starts
		// a fresh text slot even when arithmetic consumes its result.
		if (fn === "cond" && operands.columnOutput)
			return { kind: "value", name, constraint: operands };
		return {
			kind: "value",
			name,
			constraint:
				row.paramTypes?.[index] === "number"
					? arithOperandConstraint(operands)
					: printedValueConstraint(operands),
		};
	});
}

/** The argument counts a card may give `fn`: the least an author gives
 *  (`leastAuthoredArity`), the most (none for a variadic function) and the
 *  step a variadic function grows by. */
export function argumentBounds(fn: CallFunction): {
	readonly least: number;
	readonly most: number | undefined;
	readonly step: number;
} {
	const row = callRow(fn);
	return {
		least: leastAuthoredArity(fn, row),
		most: row.maxArgs === -1 ? undefined : row.maxArgs,
		step: row.argumentStep ?? 1,
	};
}

/** A literal for an argument the card adds. */
function argumentSeed(use: ArgumentUse): Expression {
	if (use.kind === "condition") return { kind: "match-all" };
	return term(seedLiteralForSlot(use.constraint));
}

/** Whether the card can add an argument to `call`. */
export function canAddArgument(call: ExpressionOfKind<"call">): boolean {
	const { most, step } = argumentBounds(call.fn);
	return most === undefined
		? true
		: call.args.length + step <= most &&
				// A function with a fixed tail (`substr`'s end, `uuid`'s length)
				// grows to its most and no further.
				call.args.length < most;
}

/** `call` with one more argument, or one more group for a function that
 *  grows by several (`cond`'s test and value, a weighted checklist's
 *  condition and weight). `cond` keeps its last value last. */
export function addArgument(
	call: ExpressionOfKind<"call">,
	constraint: SlotConstraint = ANY_CONSTRAINT,
): ExpressionOfKind<"call"> {
	if (!canAddArgument(call)) return call;
	const { step } = argumentBounds(call.fn);
	const count = call.args.length + step;
	const uses = functionArguments(
		call.fn,
		count,
		call.fn === "cond" ? constraint : ANY_CONSTRAINT,
	);
	if (call.fn === "cond") {
		const last = call.args[call.args.length - 1];
		const head = call.args.slice(0, -1);
		const added = uses
			.slice(head.length, head.length + step)
			.map((use) => argumentSeed(use));
		return {
			...call,
			args: [...head, ...added, ...(last === undefined ? [] : [last])],
		};
	}
	return {
		...call,
		args: [
			...call.args,
			...uses.slice(call.args.length).map((use) => argumentSeed(use)),
		],
	};
}

/** Whether argument `index` of `call` can be removed: the call keeps at
 *  least its least arity, and a function that grows by groups loses a whole
 *  group beyond its fixed head. */
export function canRemoveArgument(
	call: ExpressionOfKind<"call">,
	index: number,
): boolean {
	const { least, step } = argumentBounds(call.fn);
	if (call.args.length - step < least) return false;
	const row = callRow(call.fn);
	// A fixed optional tail (`substr`'s end) is removed only from the end.
	if (row.maxArgs !== -1) return index === call.args.length - 1;
	if (call.fn === "cond") return index < call.args.length - 1;
	return index >= row.minArgs;
}

/** The position the groups of a function that grows by several begin at.
 *  `cond`'s one fixed argument is its last, the fallback (`addArgument`
 *  keeps it last), so its test and value pairs begin at the front; another
 *  function's fixed arguments lead (a weighted checklist's range). */
function firstGroupAt(fn: CallFunction, step: number): number {
	return fn === "cond" ? 0 : callRow(fn).minArgs % step;
}

/** `call` without argument `index` (with its group's partner). */
export function removeArgument(
	call: ExpressionOfKind<"call">,
	index: number,
): ExpressionOfKind<"call"> {
	if (!canRemoveArgument(call, index)) return call;
	const { step } = argumentBounds(call.fn);
	if (step === 1)
		return { ...call, args: call.args.filter((_, at) => at !== index) };
	const first = firstGroupAt(call.fn, step);
	const start = index - ((index - first) % step);
	return {
		...call,
		args: call.args.filter((_, at) => at < start || at >= start + step),
	};
}

/** A call of `fn` that keeps the arguments of `from` its arguments can
 *  hold, in order, and seeds the rest. */
export function changeFunction(
	from: ExpressionOfKind<"call">,
	fn: CallFunction,
): ExpressionOfKind<"call"> {
	const seed = functionCallSeed(fn);
	// The source row position reads a row, or one question's repeat, never
	// a value: it starts as the row the place reads.
	if (fn === "position") return seed;
	const { least, most } = argumentBounds(fn);
	const count = Math.max(
		least,
		Math.min(from.args.length, most ?? from.args.length),
	);
	const uses = functionArguments(fn, count);
	const before = functionArguments(from.fn, from.args.length);
	return {
		kind: "call",
		fn,
		args: uses.map((use, index) => {
			const kept = from.args[index];
			const was = before[index];
			return kept !== undefined && was !== undefined && was.kind === use.kind
				? kept
				: (seed.args[index] ?? argumentSeed(use));
		}),
	};
}

/** The types a call of `fn` gives, for the slot's type admission; undefined
 *  when it gives whatever its arguments hold. */
export function functionResultTypes(
	fn: CallFunction,
): readonly ScalarType[] | undefined {
	const row = callRow(fn);
	if (row.integral === true) return ["int"];
	switch (row.returnType) {
		case "number":
			return ["int", "decimal"];
		case "string":
			return ["text"];
		case "boolean":
			return ["boolean"];
		default:
			return undefined;
	}
}

/** Whether a call of `fn` can stand where `constraint` admits values. */
export function functionFitsConstraint(
	fn: CallFunction,
	constraint: SlotConstraint,
): boolean {
	if (constraint.termOnly === true) return false;
	const types = functionResultTypes(fn);
	return (
		types === undefined ||
		constraint.accepts === "any" ||
		types.some((type) => acceptsType(constraint, type))
	);
}

/** The functions a place offers, grouped as the card's menu lists them. */
export interface FunctionMenuGroup {
	readonly family: FunctionFamily;
	readonly label: string;
	readonly offers: readonly FunctionOffer[];
}

const FAMILY_LABELS: { readonly [F in FunctionFamily]: string } = {
	constant: "Constants",
	date: "Dates",
	conversion: "Convert a value",
	logic: "Logic",
	math: "Math",
	text: "Text",
	aggregate: "Totals",
	selection: "Selected choices",
	conditional: "Choose a value",
	random: "Random values",
	geo: "Places and areas",
	sequence: "Lists",
	checklist: "Checklists",
	instance: "Data",
	data: "Codes and data",
	utility: "Timing and updates",
	location: "Location",
};

/** The menu of functions `ctx` offers, by family in table order. `admits`
 *  is the commit gate's verdict on a candidate at this place; `nested` says
 *  the place is inside the expression rather than at its root
 *  (`offeredCalls`). */
export function functionMenu(
	ctx: ExpressionContext,
	admits: (candidate: ExpressionOfKind<"call">) => boolean,
	nested: boolean,
): readonly FunctionMenuGroup[] {
	const groups = new Map<FunctionFamily, FunctionOffer[]>();
	for (const offer of offeredCalls(ctx, admits, { nested })) {
		const group = groups.get(offer.row.family) ?? [];
		group.push(offer);
		groups.set(offer.row.family, group);
	}
	return [...groups].map(([family, offers]) => ({
		family,
		label: FAMILY_LABELS[family],
		offers,
	}));
}

/** The menu group a function is listed under. */
export function functionFamilyLabel(fn: CallFunction): string {
	return FAMILY_LABELS[callRow(fn).family];
}

/** The card's title for a call of `fn`. */
export function functionLabel(fn: CallFunction): string {
	return FUNCTION_COPY[fn].label;
}

/** Whether a function's value changes each time CommCare evaluates it:
 *  the clock, a fresh value, a pause or a value that updates with others
 *  (Core's `VolatileXPathFuncExpr`). */
export function functionIsVolatile(fn: CallFunction): boolean {
	return callRow(fn).effect !== "pure";
}

/** What the card says beside a function that reads an argument as text
 *  and nothing else: CommCare holds a number, a yes or no or a date there
 *  and stops with an error when it runs (`functions.ts`, `textArguments`). */
export function functionTextArgumentNote(fn: CallFunction): string | undefined {
	return textArgumentSentence(
		textArgumentPositions(fn).map(
			(position) => FUNCTION_COPY[fn].args[position] ?? `Value ${position + 1}`,
		),
	);
}
