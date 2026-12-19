/**
 * How each side of a comparison holds a date and time on a device, and
 * whether the comparison is an instant comparison. The checker reads it to
 * refuse a comparison no device can answer as one between moments; the
 * on-device emitter reads it to choose each operand's instant text. Both read
 * this one classification, so neither can lower or refuse what the other does
 * not.
 *
 * A comparison is classified by its operands' leaves: an `if`, `coalesce` or
 * `switch` passes the value of one branch through unchanged
 * (`XPathIfFunc.evalBody`, `XpathCoalesceFunc.evalBody`), so each branch keeps
 * its own held representation, and the composite's type alone cannot say what
 * a device holds (a form rule set types `if(c, now(), #form/dt)` as nothing,
 * since `now()` is a scalar and the read a node).
 */
import { partAnswerBy } from "../answers";
import {
	type ExpressionContext,
	type RecordQueryContext,
	recordFieldHeld,
	type TypingContext,
} from "./context";
import { readsSearchRow } from "./csqlPositions";
import {
	ANY_TYPE,
	literalShape,
	literalType,
	TEXT_SHAPED_TYPES,
} from "./ruleSets";
import {
	formComparisonOperandTypes,
	formLiteralsShaped,
	inferRecordQuery,
	type NodeType,
	type ScalarType,
	scalarDataType,
	submissionKeepsCoreComparison,
	typeOf,
	usesDeviceNumericOrdering,
	visitAssignmentOutputs,
} from "./typeChecker";
import type { Expression, Literal } from "./types";

const LITERAL_INSTANT =
	/^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?([Zz]|[+-]\d{2}(?::?\d{2})?)?)?$/;

/** Days since 1970-01-01 of a proleptic Gregorian date (era arithmetic, the
 * same days the device parse computes,
 * `lib/commcare/xpath/wire/instant.ts::instantMicros`). */
function daysFromCivil(year: number, month: number, day: number): number {
	const y = year - (month <= 2 ? 1 : 0);
	const era = Math.floor(y / 400);
	const yearOfEra = y - era * 400;
	const dayOfYear = Math.floor((153 * ((month + 9) % 12) + 2) / 5) + day - 1;
	const dayOfEra =
		yearOfEra * 365 +
		Math.floor(yearOfEra / 4) -
		Math.floor(yearOfEra / 100) +
		dayOfYear;
	return era * 146097 + dayOfEra - 719468;
}

function daysInMonth(year: number, month: number): number {
	return month === 2
		? year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
			? 29
			: 28
		: [4, 6, 9, 11].includes(month)
			? 30
			: 31;
}

/** A date-and-time literal read by its fields: the authored date and clock,
 * the fraction's digits, and the written offset in seconds east of UTC with
 * its hours and minutes as written. */
interface LiteralInstant {
	readonly date: string;
	readonly hour: string;
	readonly minute: string;
	readonly second: string;
	readonly fraction: string | undefined;
	readonly offset: {
		readonly seconds: number;
		readonly hours: string;
		readonly minutes: string;
	};
	readonly days: number;
}

/**
 * A literal's fields, or undefined when it names no moment. It reads a date
 * (its UTC midnight) or a date and time with a `T`, `t` or space, minutes,
 * seconds and any fraction, and `Z`, `z`, `±HH`, `±HHMM`, `±HH:MM` or no
 * offset (UTC). The month and day must exist and the clock run to 23:59:59,
 * as Core's `DateFields.check` requires; an offset's hours and minutes are
 * any two digits, which Core reads as integers and adds to the clock
 * (`DateUtils.parseTimeAndStore`).
 */
function parseLiteralInstant(text: string): LiteralInstant | undefined {
	const match = LITERAL_INSTANT.exec(text);
	if (match === null) return undefined;
	const [, y, mo, d, h = "00", mi = "00", s = "00", fraction, zone] = match;
	const year = Number(y),
		month = Number(mo),
		day = Number(d);
	if (
		month < 1 ||
		month > 12 ||
		day < 1 ||
		day > daysInMonth(year, month) ||
		Number(h) > 23 ||
		Number(mi) > 59 ||
		Number(s) > 59
	)
		return undefined;
	let offset = { seconds: 0, hours: "00", minutes: "00" };
	if (zone !== undefined && zone !== "Z" && zone !== "z") {
		const digits = zone.slice(1).replace(":", "");
		const hours = digits.slice(0, 2);
		const minutes = digits.slice(2) || "00";
		offset = {
			seconds:
				(zone[0] === "-" ? -1 : 1) *
				(Number(hours) * 3600 + Number(minutes) * 60),
			hours,
			minutes,
		};
	}
	return {
		date: `${y}-${mo}-${d}`,
		hour: h,
		minute: mi,
		second: s,
		fraction,
		offset,
		days: daysFromCivil(year, month, day),
	};
}

/**
 * A literal's moment in integer microseconds, or undefined when the literal
 * names none (`parseLiteralInstant`). A fraction is rounded to the
 * microsecond as the device parse rounds it. This reads a literal's value,
 * never expression text.
 */
export function literalInstantMicros(text: string): number | undefined {
	const literal = parseLiteralInstant(text);
	if (literal === undefined) return undefined;
	const seconds =
		literal.days * 86400 +
		Number(literal.hour) * 3600 +
		Number(literal.minute) * 60 +
		Number(literal.second) -
		literal.offset.seconds;
	const micros =
		literal.fraction === undefined
			? 0
			: Math.floor(Number(`0.${literal.fraction}`) * 1_000_000 + 0.5);
	// The device parse's own double operations, in its order: past 2^53
	// microseconds (the year 2255) both round alike.
	return seconds * 1_000_000 + micros;
}

/**
 * The text a device prints for a literal, or undefined when it names no
 * moment: the authored date and clock with seconds, the fraction's own
 * digits (at least three), and the literal's own offset, `Z` or `±HH:MM`.
 * Keeping the authored date and offset spells every literal with its own
 * four-digit year, which the device parse reads by position
 * (`lib/commcare/xpath/wire/instant.ts::instantMicros`) to the same
 * microseconds `literalInstantMicros` gives, and which Core's own parse reads
 * with the authored date (`DateUtils.parseTimeAndStore` applies an offset to
 * the clock only).
 */
export function literalInstantText(text: string): string | undefined {
	const literal = parseLiteralInstant(text);
	if (literal === undefined) return undefined;
	const { offset } = literal;
	const zone =
		offset.seconds === 0
			? "Z"
			: `${offset.seconds < 0 ? "-" : "+"}${offset.hours}:${offset.minutes}`;
	return `${literal.date}T${literal.hour}:${literal.minute}:${literal.second}.${(literal.fraction ?? "").padEnd(3, "0")}${zone}`;
}

/**
 * A literal's moment as the text CommCare HQ stores for it, UTC with six
 * fraction digits and `Z` (`json_format_datetime`), or undefined when it
 * names no moment. A literal whose UTC year has no four digits (a moment
 * past 9999-12-31 or before 0000-01-01 in UTC) keeps `literalInstantText`,
 * the only spelling of it a device reads back. A fraction finer than the
 * microsecond is rounded as the device parse rounds it
 * (`literalInstantMicros`), so the text names the moment the fold does.
 */
export function literalStoredInstantText(text: string): string | undefined {
	const literal = parseLiteralInstant(text);
	if (literal === undefined) return undefined;
	// Whole seconds and the microseconds apart, each an exact integer, so the
	// text is exact past 2^53 microseconds too.
	let fraction =
		literal.fraction === undefined
			? 0
			: Math.floor(Number(`0.${literal.fraction}`) * 1_000_000 + 0.5);
	let total =
		literal.days * 86400 +
		Number(literal.hour) * 3600 +
		Number(literal.minute) * 60 +
		Number(literal.second) -
		literal.offset.seconds;
	if (fraction === 1_000_000) {
		fraction = 0;
		total += 1;
	}
	const days = Math.floor(total / 86400);
	const seconds = total - days * 86400;
	const civil = civilFromDays(days);
	if (civil.year < 0 || civil.year > 9999) return literalInstantText(text);
	const pad = (value: number, width: number) =>
		String(value).padStart(width, "0");
	return `${pad(civil.year, 4)}-${pad(civil.month, 2)}-${pad(civil.day, 2)}T${pad(
		Math.floor(seconds / 3600),
		2,
	)}:${pad(Math.floor((seconds % 3600) / 60), 2)}:${pad(seconds % 60, 2)}.${pad(
		fraction,
		6,
	)}Z`;
}

const MICROS_PER_SECOND = BigInt(1_000_000);
const MICROS_PER_MILLI = BigInt(1000);
const SECONDS_PER_DAY = BigInt(86_400);
const ZERO = BigInt(0);
const ONE = BigInt(1);

/**
 * The canonical literal text of a moment: UTC, `YYYY-MM-DDTHH:MM:SS.fffZ`,
 * with three fraction digits where the microseconds are whole milliseconds and
 * six otherwise. Where the UTC year is past 9999, the same moment in the
 * smallest whole-hour offset behind UTC that keeps a four-digit year (`-01:00`
 * to `-99:00`, the two digits `literalInstantMicros` reads). Undefined where
 * neither spelling has a four-digit year, or for a count that is not an
 * integer. It is the inverse of `literalInstantMicros`: a moment past 2^53
 * microseconds is a double the fold computed, and the count is decomposed
 * exactly, so the text reads back to the same double.
 */
export function instantTextOfMicros(micros: number): string | undefined {
	if (!Number.isInteger(micros)) return undefined;
	const total = BigInt(micros);
	let seconds = total / MICROS_PER_SECOND;
	let fraction = total % MICROS_PER_SECOND;
	if (fraction < ZERO) {
		fraction += MICROS_PER_SECOND;
		seconds -= ONE;
	}
	const pad = (value: number | bigint, width: number) =>
		String(value).padStart(width, "0");
	const spell = (local: bigint, zone: string): string | undefined => {
		let days = local / SECONDS_PER_DAY;
		let ofDay = local % SECONDS_PER_DAY;
		if (ofDay < ZERO) {
			ofDay += SECONDS_PER_DAY;
			days -= ONE;
		}
		const civil = civilFromDays(Number(days));
		if (civil.year < 0 || civil.year > 9999) return undefined;
		const clock = Number(ofDay);
		const digits =
			fraction % MICROS_PER_MILLI === ZERO
				? pad(fraction / MICROS_PER_MILLI, 3)
				: pad(fraction, 6);
		return `${pad(civil.year, 4)}-${pad(civil.month, 2)}-${pad(civil.day, 2)}T${pad(
			Math.floor(clock / 3600),
			2,
		)}:${pad(Math.floor((clock % 3600) / 60), 2)}:${pad(clock % 60, 2)}.${digits}${zone}`;
	};
	let text = spell(seconds, "Z");
	if (
		text === undefined &&
		civilFromDays(Number(seconds / SECONDS_PER_DAY)).year > 9999
	)
		for (let hours = 1; hours <= 99 && text === undefined; hours++)
			text = spell(seconds - BigInt(hours * 3600), `-${pad(hours, 2)}:00`);
	return text !== undefined && literalInstantMicros(text) === micros
		? text
		: undefined;
}

/** The proleptic Gregorian date of a day count since 1970-01-01, the inverse
 * of `daysFromCivil`. */
function civilFromDays(days: number): {
	year: number;
	month: number;
	day: number;
} {
	const z = days + 719468;
	const era = Math.floor(z / 146097);
	const dayOfEra = z - era * 146097;
	const yearOfEra = Math.floor(
		(dayOfEra -
			Math.floor(dayOfEra / 1460) +
			Math.floor(dayOfEra / 36524) -
			Math.floor(dayOfEra / 146096)) /
			365,
	);
	const dayOfYear =
		dayOfEra -
		(365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
	const mp = Math.floor((5 * dayOfYear + 2) / 153);
	const day = dayOfYear - Math.floor((153 * mp + 2) / 5) + 1;
	const month = mp < 10 ? mp + 3 : mp - 9;
	return { year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day };
}

export type InstantComparisonKind = "eq" | "neq" | "lt" | "lte" | "gt" | "gte";

/** What one leaf of an operand holds on a device:
 * - `literal-instant`: a date-and-time literal, or a `datetime-coerce` of a
 *   date literal, folded at emission (`dayAligned` for the latter);
 * - `text`: date-and-time text (a case property, a Hidden Value holding text,
 *   a lookup column, a Search answer, a worker or session value);
 * - `typed`: a typed date and time (a date-and-time question, a Hidden Value
 *   bound `xsd:dateTime`, `now()`);
 * - `coerced-date-typed` / `coerced-date-text`: a `datetime-coerce` of a typed
 *   date or of date text, the date's UTC midnight;
 * - `coerced-text`: a `datetime-coerce` of text, a date or a date and time;
 * - `epoch-days`: a `datetime-coerce` of a number of days since 1970-01-01;
 * - `day-only`: `date_opened` or `last_modified` read from `casedb`, which
 *   Core holds as the device's day (`CaseChildElement.java`, `DateData`),
 *   `held` `date`; or a search result's `date_opened`, text HQ writes as the
 *   UTC day, `held` `string`;
 * - `clock-lost`: a date and time some value of which kept only its day;
 * - `not-instant`: a value that names no moment (blank, text, a number, a
 *   date), `data` its type;
 * - `unknown`: a value of no known type, `held` what its node holds. */
export type InstantLeaf =
	| {
			readonly kind: "leaf";
			readonly class: "literal-instant";
			readonly value: Expression;
			readonly literal: Literal & { readonly value: string };
			readonly dayAligned: boolean;
	  }
	| {
			readonly kind: "leaf";
			readonly class:
				| "text"
				| "typed"
				| "clock-lost"
				| "coerced-date-typed"
				| "coerced-date-text"
				| "coerced-text"
				| "epoch-days";
			readonly value: Expression;
	  }
	| {
			readonly kind: "leaf";
			readonly class: "day-only";
			readonly value: Expression;
			readonly property: "date_opened" | "last_modified";
			readonly held: "date" | "string";
	  }
	| {
			readonly kind: "leaf";
			readonly class: "not-instant";
			readonly value: Expression;
			readonly data?: ScalarType;
	  }
	| {
			readonly kind: "leaf";
			readonly class: "unknown";
			readonly value: Expression;
			readonly held?: "boolean" | "number" | "string" | "date";
	  };
export type InstantLeafClass = InstantLeaf["class"];

/** An operand's tree of branches. `source` is the composite whose condition
 * (or switch subject) chooses the branch; a `datetime-coerce` of a composite
 * distributes over its branches, so its branches are coerced leaves. */
export type InstantOperand =
	| InstantLeaf
	| {
			readonly kind: "if";
			readonly source: Extract<Expression, { kind: "if" }>;
			readonly whenTrue: InstantOperand;
			readonly whenFalse: InstantOperand;
	  }
	| {
			readonly kind: "coalesce";
			readonly source: Extract<Expression, { kind: "coalesce" }>;
			readonly values: readonly InstantOperand[];
	  }
	| {
			readonly kind: "switch";
			readonly source: Extract<Expression, { kind: "switch" }>;
			readonly cases: readonly InstantOperand[];
			readonly fallback: InstantOperand;
	  };

/** Whether any leaf of `operand` can hold date-and-time text with a written
 * offset, which Core's date-and-time parse misreads on a device whose date
 * for the moment is not the written one (`deviceInstantText`). A typed leaf
 * holds a `Date`, and a value that names no moment holds no such text. */
export function mayHoldInstantText(operand: InstantOperand): boolean {
	switch (operand.kind) {
		case "if":
			return (
				mayHoldInstantText(operand.whenTrue) ||
				mayHoldInstantText(operand.whenFalse)
			);
		case "coalesce":
			return operand.values.some(mayHoldInstantText);
		case "switch":
			return (
				operand.cases.some(mayHoldInstantText) ||
				mayHoldInstantText(operand.fallback)
			);
		case "leaf":
			break;
	}
	switch (operand.class) {
		case "typed":
		case "clock-lost":
		case "not-instant":
			return false;
		case "day-only":
		case "unknown":
			return operand.held !== "date";
		case "literal-instant":
		case "text":
		case "coerced-date-typed":
		case "coerced-date-text":
		case "coerced-text":
		case "epoch-days":
			return true;
	}
}

const INSTANT_CLASSES: ReadonlySet<InstantLeafClass> = new Set([
	"literal-instant",
	"text",
	"typed",
	"coerced-date-typed",
	"coerced-date-text",
	"coerced-text",
	"epoch-days",
	"day-only",
	"clock-lost",
]);

const SYSTEM_DATES: ReadonlySet<string> = new Set([
	"date_opened",
	"last_modified",
]);

function heldOf(
	type: NodeType | undefined,
): "boolean" | "number" | "string" | "date" | undefined {
	if (type === undefined || type.held === "sequence") return undefined;
	return typeof type.held === "object" ? type.held.nodes : type.held;
}

/** A form question's held class when its read has no type of its own. */
function fieldHeld(
	expression: Expression,
	ctx: TypingContext,
): "boolean" | "number" | "string" | "date" | undefined {
	if (expression.kind !== "term" || expression.term.kind !== "field")
		return undefined;
	const held =
		"bindings" in ctx
			? recordFieldHeld(expression.term, ctx.bindings)
			: ctx.form?.fields.get(expression.term.uuid)?.held;
	return held === undefined || typeof held === "object" || held === "sequence"
		? undefined
		: held;
}

/** `date_opened` or `last_modified` read as one case row's value. */
function systemDateRead(
	expression: Expression,
): "date_opened" | "last_modified" | undefined {
	const read =
		expression.kind === "term"
			? expression.term
			: expression.kind === "project"
				? expression.value
				: undefined;
	if (
		read === undefined ||
		(read.kind !== "prop" && read.kind !== "form-case") ||
		!SYSTEM_DATES.has(read.property)
	)
		return undefined;
	return read.property as "date_opened" | "last_modified";
}

function directLiteral(expression: Expression): Literal | undefined {
	return expression.kind === "term" && expression.term.kind === "literal"
		? expression.term
		: undefined;
}

function literalInstant(
	value: Expression,
	literal: Literal,
	dayAligned: boolean,
): InstantLeaf {
	return typeof literal.value === "string" && literal.value !== ""
		? {
				kind: "leaf",
				class: "literal-instant",
				value,
				literal: literal as Literal & { readonly value: string },
				dayAligned,
			}
		: { kind: "leaf", class: "not-instant", value, data: "datetime" };
}

/**
 * How one operand's leaves are typed:
 * - `literals`: in form logic, how an untyped literal leaf is typed, branch or
 *   direct operand alike. `shaped` where the comparison types a string literal
 *   by the ISO shape it spells (`typeChecker.ts::formLiteralsShaped`), `text`
 *   where it stays text; absent in a record slot, where a literal has the type
 *   its `data_type` names and no other.
 * - `typeOf`: the type of a leaf, where the caller already holds it; the
 *   checker's own inference otherwise.
 */
export interface InstantOperandTyping {
	readonly literals?: "shaped" | "text";
	readonly typeOf?: (expression: Expression) => NodeType | undefined;
}

/** A leaf classified by its type and held representation. */
function byType(
	value: Expression,
	type: NodeType | undefined,
	ctx: TypingContext,
): InstantLeaf {
	const data = scalarDataType(type?.data);
	const held = heldOf(type) ?? fieldHeld(value, ctx);
	if (
		type?.clockLost === true &&
		(data === "datetime" || data === ANY_TYPE || data === undefined)
	)
		return { kind: "leaf", class: "clock-lost", value };
	if (data === "datetime") {
		// A casedb system date is held as Core's day; a search result's
		// `date_opened` is text that names a day.
		if (held === "date") {
			const property = systemDateRead(value);
			if (property !== undefined)
				return { kind: "leaf", class: "day-only", value, property, held };
		} else if (type?.dayText !== undefined)
			return {
				kind: "leaf",
				class: "day-only",
				value,
				property: type.dayText,
				held: "string",
			};
		if (held === "date") return { kind: "leaf", class: "typed", value };
		if (held === "string") return { kind: "leaf", class: "text", value };
		return {
			kind: "leaf",
			class: "unknown",
			value,
			...(held === undefined ? {} : { held }),
		};
	}
	if (data === undefined || data === ANY_TYPE)
		return {
			kind: "leaf",
			class: "unknown",
			value,
			...(held === undefined ? {} : { held }),
		};
	return { kind: "leaf", class: "not-instant", value, data };
}

/** A literal leaf's type: its `data_type`, or in form logic the type the
 * form rule set gives it (`literalType`, a string by its shape where the
 * comparison shapes it). */
function literalLeafType(
	literal: Literal,
	literals: InstantOperandTyping["literals"],
): ScalarType | undefined {
	if (literal.data_type !== undefined) return literal.data_type;
	if (literals === undefined) return undefined;
	if (literals === "shaped" && typeof literal.value === "string")
		return literalShape(literal.value)?.type ?? literalType(literal);
	return literalType(literal);
}

/** The leaves a `datetime-coerce` of `inner` holds. */
function coerced(
	inner: Expression,
	ctx: TypingContext,
	typeOfLeaf: (expression: Expression) => NodeType | undefined,
): InstantOperand {
	switch (inner.kind) {
		case "if":
			return {
				kind: "if",
				source: inner,
				whenTrue: coerced(inner.then, ctx, typeOfLeaf),
				whenFalse: coerced(inner.else, ctx, typeOfLeaf),
			};
		case "coalesce":
			return {
				kind: "coalesce",
				source: inner,
				values: inner.values.map((value) => coerced(value, ctx, typeOfLeaf)),
			};
		case "switch":
			return {
				kind: "switch",
				source: inner,
				cases: inner.cases.map((entry) => coerced(entry.then, ctx, typeOfLeaf)),
				fallback: coerced(inner.fallback, ctx, typeOfLeaf),
			};
		case "datetime-coerce":
			return coerced(inner.value, ctx, typeOfLeaf);
		default:
			break;
	}
	const literal = directLiteral(inner);
	if (literal !== undefined) {
		if (typeof literal.value === "number")
			return { kind: "leaf", class: "epoch-days", value: inner };
		if (typeof literal.value !== "string" || literal.value === "")
			return { kind: "leaf", class: "not-instant", value: inner };
		const shape = literalShape(literal.value)?.type;
		if (
			literal.data_type === "date" ||
			literal.data_type === "datetime" ||
			shape === "date" ||
			shape === "datetime"
		)
			return literalInstant(
				inner,
				literal,
				literal.data_type === "date" ||
					(literal.data_type === undefined && shape === "date"),
			);
		return { kind: "leaf", class: "coerced-text", value: inner };
	}
	const type = typeOfLeaf(inner);
	const data = scalarDataType(type?.data);
	const held = heldOf(type) ?? fieldHeld(inner, ctx);
	if (type?.clockLost === true)
		return { kind: "leaf", class: "clock-lost", value: inner };
	if (data === "date")
		return {
			kind: "leaf",
			class: held === "date" ? "coerced-date-typed" : "coerced-date-text",
			value: inner,
		};
	if (data === "datetime") return byType(inner, type, ctx);
	if (data === "int" || data === "decimal")
		return { kind: "leaf", class: "epoch-days", value: inner };
	if (data !== undefined && TEXT_SHAPED_TYPES.has(data))
		return { kind: "leaf", class: "coerced-text", value: inner };
	if (data === undefined || data === ANY_TYPE) {
		if (held === "date") return { kind: "leaf", class: "typed", value: inner };
		if (held === "string")
			return { kind: "leaf", class: "coerced-text", value: inner };
		if (held === "number")
			return { kind: "leaf", class: "epoch-days", value: inner };
		return {
			kind: "leaf",
			class: "unknown",
			value: inner,
			...(held === undefined ? {} : { held }),
		};
	}
	return { kind: "leaf", class: "not-instant", value: inner, data };
}

/**
 * One operand's leaves. A literal leaf, a direct operand or a branch of an
 * `if`, `coalesce` or `switch`, is typed as `typing.literals` says, so a form
 * string literal shaped as a date and time is one wherever its comparison
 * types it so, and is folded as one.
 */
export function instantOperand(
	expression: Expression,
	ctx: TypingContext,
	typing: InstantOperandTyping = {},
): InstantOperand {
	return typing.typeOf === undefined
		? classifiedOperand(expression, ctx, typing.literals)
		: classifyOperand(expression, ctx, typing);
}

/**
 * An operand typed by the checker's own inference, kept for the expression
 * where it is settled, by the context and the literal typing
 * (`answers.ts::partAnswerBy`), so a caller that meets one expression several
 * times (a `switch` subject, a side shared by `in` or `between`) classifies
 * it once. The context is an identity its maker never writes once made. An
 * operand typed by a caller's own `typeOf` is classified each time: a
 * function is no key.
 *
 * Classifying asks the checker for a leaf's type, and the checker asks for a
 * calculation's operand when a selection reads it
 * (`typeChecker.ts::checkSelectionOperand`), so a calculation that reads
 * itself asks for its own operand again. That ask classifies afresh and is
 * not kept: its own ask of the checker meets the checker's cycle stand-in,
 * which ends the loop and reports the cycle.
 */
const classifiedOperand = partAnswerBy(
	"instant operand",
	(ctx: TypingContext, literals: "shaped" | "text" | undefined) => [
		ctx,
		literals,
	],
	(
		expression: Expression,
		ctx: TypingContext,
		literals: "shaped" | "text" | undefined,
	): InstantOperand =>
		classifyOperand(
			expression,
			ctx,
			literals === undefined ? {} : { literals },
		),
	{
		onReentry: (
			expression: Expression,
			ctx: TypingContext,
			literals: "shaped" | "text" | undefined,
		): InstantOperand =>
			classifyOperand(
				expression,
				ctx,
				literals === undefined ? {} : { literals },
			),
		heldWhileDeriving: true,
	},
);
// A row query can use one numeric column for integer and decimal arms.
// The printer still sees two types in a pass-through call and reads its
// result as text. Share that reading for every leaf in the same context.
const wireQueries = new WeakMap<RecordQueryContext, RecordQueryContext>();
function wireQuery(ctx: RecordQueryContext): RecordQueryContext {
	if (ctx.operandPosition !== "case-node-test" || ctx.branchReading === "wire")
		return ctx;
	let wire = wireQueries.get(ctx);
	if (!wire) {
		wire = { ...ctx, branchReading: "wire" };
		wireQueries.set(ctx, wire);
	}
	return wire;
}

function classifyOperand(
	expression: Expression,
	ctx: TypingContext,
	typing: InstantOperandTyping,
): InstantOperand {
	const typeOfLeaf =
		typing.typeOf ??
		((value: Expression) =>
			"kind" in ctx
				? inferRecordQuery(value, wireQuery(ctx)).type
				: typeOf(value, ctx));
	const branch = (value: Expression): InstantOperand =>
		instantOperand(value, ctx, typing);
	switch (expression.kind) {
		case "if":
			return {
				kind: "if",
				source: expression,
				whenTrue: branch(expression.then),
				whenFalse: branch(expression.else),
			};
		case "coalesce":
			return {
				kind: "coalesce",
				source: expression,
				values: expression.values.map(branch),
			};
		case "switch":
			return {
				kind: "switch",
				source: expression,
				cases: expression.cases.map((entry) => branch(entry.then)),
				fallback: branch(expression.fallback),
			};
		case "datetime-coerce":
			return coerced(expression.value, ctx, typeOfLeaf);
		default:
			break;
	}
	const literal = directLiteral(expression);
	if (literal !== undefined) {
		const data = literalLeafType(literal, typing.literals);
		return data === "datetime"
			? literalInstant(expression, literal, false)
			: {
					kind: "leaf",
					class: "not-instant",
					value: expression,
					...(data === undefined ? {} : { data }),
				};
	}
	return byType(expression, typeOfLeaf(expression), ctx);
}

/** Both sides of a comparison, each literal leaf typed as the form rule set
 * types the comparison's own literals (`typeChecker.ts::formLiteralsShaped`).
 * `typing.typeOf` serves the types the caller already holds. */
export function comparisonOperands(
	expression: Extract<Expression, { kind: InstantComparisonKind }>,
	ctx: ExpressionContext,
	typing: Omit<InstantOperandTyping, "literals"> = {},
): { readonly left: InstantOperand; readonly right: InstantOperand } {
	if (ctx.ruleSet !== "form")
		return {
			left: instantOperand(expression.left, ctx, typing),
			right: instantOperand(expression.right, ctx, typing),
		};
	const typeOfLeaf =
		typing.typeOf ?? ((value: Expression) => typeOf(value, ctx));
	const shaped = formLiteralsShaped(
		expression,
		scalarDataType(typeOfLeaf(expression.left)?.data),
		scalarDataType(typeOfLeaf(expression.right)?.data),
	);
	return {
		left: instantOperand(expression.left, ctx, {
			...typing,
			literals: shaped.left ? "shaped" : "text",
		}),
		right: instantOperand(expression.right, ctx, {
			...typing,
			literals: shaped.right ? "shaped" : "text",
		}),
	};
}

export function instantLeaves(operand: InstantOperand): readonly InstantLeaf[] {
	switch (operand.kind) {
		case "leaf":
			return [operand];
		case "if":
			return [
				...instantLeaves(operand.whenTrue),
				...instantLeaves(operand.whenFalse),
			];
		case "coalesce":
			return operand.values.flatMap(instantLeaves);
		case "switch":
			return [
				...operand.cases.flatMap(instantLeaves),
				...instantLeaves(operand.fallback),
			];
	}
}

/** Some value the operand can take names a moment. */
export function holdsInstant(operand: InstantOperand): boolean {
	return instantLeaves(operand).some((leaf) => INSTANT_CLASSES.has(leaf.class));
}

function instantClasses(operand: InstantOperand): readonly InstantLeaf[] {
	return instantLeaves(operand).filter((leaf) =>
		INSTANT_CLASSES.has(leaf.class),
	);
}

/** Every moment the operand names is a system date a device holds as a
 * day. */
export function isDayOnly(operand: InstantOperand): boolean {
	const leaves = instantClasses(operand);
	return leaves.length > 0 && leaves.every((leaf) => leaf.class === "day-only");
}

/** Every moment the operand names is a day's start, or a system date's day:
 * a `datetime-coerce` of a date, of a date literal or of a day number. */
export function isDayAligned(operand: InstantOperand): boolean {
	const leaves = instantClasses(operand);
	return (
		leaves.length > 0 &&
		leaves.every(
			(leaf) =>
				leaf.class === "day-only" ||
				leaf.class === "coerced-date-typed" ||
				leaf.class === "coerced-date-text" ||
				leaf.class === "epoch-days" ||
				(leaf.class === "literal-instant" && leaf.dayAligned),
		)
	);
}

/** Some value the operand can take is of no known type, which takes the row
 * of its held representation against a moment. */
function holdsUnknown(operand: InstantOperand): boolean {
	return instantLeaves(operand).some((leaf) => leaf.class === "unknown");
}

/**
 * How a comparison runs on a device:
 * - `lowered`: both sides compared as instants, in integer microseconds;
 * - `day`: a system date a device holds as a day ordered against a
 *   day-aligned operand, or two system dates, which compare by day as Core
 *   reads them (`date(x)` for a coerced side);
 * - `bare`: as written, where no side is a moment, or (an equality) one side
 *   is neither a moment nor of unknown type: `x = ''` is the blank test.
 *
 * A side of unknown type against a moment takes the row of its held
 * representation, under an ordering and an equality alike, so an untyped
 * Hidden Value holding a moment's text equals that moment in every spelling.
 */
export function comparisonPlan(
	kind: InstantComparisonKind,
	left: InstantOperand,
	right: InstantOperand,
): "lowered" | "day" | "bare" {
	const ordering = kind !== "eq" && kind !== "neq";
	const leftInstant = holdsInstant(left),
		rightInstant = holdsInstant(right);
	if (!leftInstant && !rightInstant) return "bare";
	if (isDayOnly(left) && isDayOnly(right)) return "day";
	if (!ordering)
		return (leftInstant || holdsUnknown(left)) &&
			(rightInstant || holdsUnknown(right))
			? "lowered"
			: "bare";
	if (
		(isDayOnly(left) && isDayAligned(right)) ||
		(isDayOnly(right) && isDayAligned(left))
	)
		return "day";
	return "lowered";
}

/** A quoted timestamp, direct or in a branch, with more digits than a
 * comparison of moments can hold. A bare operator takes the full text. */
export function hasFineFormTimestamp(side: InstantOperand): boolean {
	return instantLeaves(side).some(
		(leaf) =>
			leaf.class === "literal-instant" &&
			leaf.literal.data_type === undefined &&
			(literalShape(leaf.literal.value)?.fractionDigits ?? 0) > 3,
	);
}

/** A bare device test that a typed comparison would change or refuse.
 * Save to Case can compare a number with Text. For calendar values,
 * the operator is significant even between two Dates (Core
 * compares their days) or two texts (Core compares their exact spellings).
 * Record comparisons of a day with a moment also need this distinction:
 * only a device's own test can compare them directly. Form equality keeps
 * text that a typed comparison would refuse. A form's mixed ordering
 * already has its own rule (`coreNumericOrdering`). */
export function readingHoldsCoreComparison(
	expression: Extract<Expression, { kind: InstantComparisonKind }>,
	ctx: ExpressionContext,
): boolean {
	if (
		ctx.profile.targets.has("CS") &&
		!ctx.profile.targets.has("SU") &&
		!ctx.runsOnDevice &&
		readsSearchRow(expression)
	)
		return false;
	if (submissionKeepsCoreComparison(expression, ctx)) return true;
	// The record reader types the literals of two literal-only sides after
	// binding (`typedWhereRequired`). An ordering gives them their calendar
	// types, while equality of two quoted literals stays a text comparison.
	const { left, right } =
		ctx.ruleSet === "record" &&
		expression.kind !== "eq" &&
		expression.kind !== "neq"
			? {
					left: instantOperand(expression.left, ctx, { literals: "shaped" }),
					right: instantOperand(expression.right, ctx, { literals: "shaped" }),
				}
			: comparisonOperands(expression, ctx);
	const plan = comparisonPlan(expression.kind, left, right);
	if (plan === "day") return false;
	const moment = (side: InstantOperand) =>
		holdsInstant(side) || holdsUnknown(side);
	if (plan === "lowered" && moment(left) && moment(right)) return true;
	const date = (side: InstantOperand) =>
		instantLeaves(side).some(
			(leaf) => leaf.class === "not-instant" && leaf.data === "date",
		);
	if (ctx.ruleSet === "form") {
		if (expression.kind !== "eq" && expression.kind !== "neq") {
			// A conditional can return a number on one path and a date on
			// another. No single type tells the numeric ordering rule how
			// Core will read that side. Keep the source comparison in that
			// case too, so a moment on the other side stays a day number.
			return (
				plan === "lowered" &&
				!usesDeviceNumericOrdering(
					{ ...expression, kind: expression.kind },
					scalarDataType(typeOf(expression.left, ctx)?.data),
					scalarDataType(typeOf(expression.right, ctx)?.data),
				)
			);
		}
		// A direct or branch literal stays text even opposite an ordinary
		// answer. It never needs to become a millisecond instant.
		if (hasFineFormTimestamp(left) || hasFineFormTimestamp(right)) return true;
		// Two Dates already compare by day. Only a date against timestamp
		// text needs a mark to retain an otherwise refused equality.
		if (!date(left) && !date(right)) return false;
		const a = typeOf(expression.left, ctx);
		const b = typeOf(expression.right, ctx);
		const types = formComparisonOperandTypes(
			expression,
			scalarDataType(a?.data),
			scalarDataType(b?.data),
		);
		return (
			(types.left === "date" &&
				types.right === "datetime" &&
				heldOf(b) !== "date") ||
			(types.left === "datetime" &&
				types.right === "date" &&
				heldOf(a) !== "date")
		);
	}
	// In a suite's case predicate or detail, an ordered comparison with
	// a number reads the day of a Date. Lowering the number as a count of
	// microseconds would change the selected cases. The bare comparison
	// also preserves the unordered result for timestamp text.
	if (
		plan === "lowered" &&
		ctx.profile.scope === "case" &&
		ctx.profile.targets.has("SU") &&
		expression.kind !== "eq" &&
		expression.kind !== "neq"
	) {
		const numeric = (side: InstantOperand) =>
			instantLeaves(side).some(
				(leaf) =>
					leaf.class === "not-instant" &&
					(leaf.data === "int" || leaf.data === "decimal"),
			);
		if (numeric(left) || numeric(right)) return true;
	}
	return (
		(holdsInstant(left) && date(right)) || (holdsInstant(right) && date(left))
	);
}

/** A literal of a known kind other than a date and time that is not blank
 * (text that spells no moment, a number, a date): a lowered comparison would
 * read it as no moment. A blank literal names no moment and reads as none. */
function otherKindLiteral(leaf: InstantLeaf): boolean {
	if (leaf.class !== "not-instant") return false;
	const literal = directLiteral(leaf.value);
	return (
		literal !== undefined &&
		literal.value !== null &&
		literal.value !== "" &&
		leaf.data !== undefined &&
		leaf.data !== ANY_TYPE &&
		leaf.data !== "datetime"
	);
}

/** Where a leaf stands in one side of a comparison a device lowers: the whole
 * side (`operand`), a branch of an `if` or a `switch` (`branch`), or a value
 * of a `coalesce` or a branch inside one (`coalesced`), where a blank must
 * stay blank so the next value is chosen. */
export type InstantPlace = "operand" | "branch" | "coalesced";

/**
 * What a device prints for one leaf of a lowered comparison's side, the one
 * decision three readers share: the emitter prints it
 * (`lib/commcare/xpath/wire/instant.ts::instantOperandWire`), the checker
 * refuses a comparison with a `refused` leaf (`unlowerableLeaves`), and the
 * reader of CommCare HQ's apps and the canonical form of a document both
 * take the member `instantSpellingMember` gives for it, so two trees whose
 * leaves spell alike print alike and read back as one.
 *
 * - `count`: an integer, a folded literal or a day number's microseconds;
 * - `scaled-days`: a day number times the microseconds of a day;
 * - `as-written`: a value that names no moment, as itself;
 * - the rest are instant text the device parses: `literal-text`, a literal's
 *   own date, clock and offset; `own-text`, the value's own text; `typed-text`,
 *   a typed date and time formatted with its offset; `midnight`, a date's or
 *   a day number's UTC midnight (`guarded` inside a `coalesce`, where a blank
 *   stays blank); `text-or-midnight`, text that starts at its UTC midnight
 *   where it is a date.
 */
export type InstantSpelling =
	| { readonly kind: "refused"; readonly leaf: InstantLeaf }
	| { readonly kind: "count"; readonly micros: number }
	| { readonly kind: "scaled-days"; readonly value: Expression }
	| { readonly kind: "as-written"; readonly value: Expression }
	| { readonly kind: "literal-text"; readonly text: string }
	| { readonly kind: "own-text"; readonly value: Expression }
	| { readonly kind: "typed-text"; readonly value: Expression }
	| {
			readonly kind: "midnight";
			readonly of: "typed-date" | "date-text" | "day-number";
			readonly value: Expression;
			readonly guarded: boolean;
	  }
	| { readonly kind: "text-or-midnight"; readonly value: Expression };

const MICROS_PER_DAY = 86_400_000_000;

/** A leaf a lowered comparison cannot print as an instant: a system date
 * held as a day, a clock-lost value, a date, a date-and-time literal that
 * names no moment, a literal of another kind, and a value of unknown type
 * whose node holds neither text nor a typed date. */
function unlowerable(leaf: InstantLeaf): boolean {
	return (
		leaf.class === "day-only" ||
		(leaf.class === "literal-instant" &&
			literalInstantMicros(leaf.literal.value) === undefined) ||
		leaf.class === "clock-lost" ||
		(leaf.class === "not-instant" && leaf.data === "date") ||
		otherKindLiteral(leaf) ||
		(leaf.class === "unknown" && leaf.held !== "string" && leaf.held !== "date")
	);
}

/** The spelling a device prints for `leaf` standing at `place` of a lowered
 * comparison's side. */
export function instantLeafSpelling(
	leaf: InstantLeaf,
	place: InstantPlace,
): InstantSpelling {
	if (unlowerable(leaf)) return { kind: "refused", leaf };
	const guarded = place === "coalesced";
	switch (leaf.class) {
		case "literal-instant": {
			if (place === "operand") {
				const micros = literalInstantMicros(leaf.literal.value);
				if (micros !== undefined) return { kind: "count", micros };
			}
			const text = literalInstantText(leaf.literal.value);
			return text === undefined
				? { kind: "refused", leaf }
				: { kind: "literal-text", text };
		}
		case "epoch-days": {
			if (place !== "operand")
				return {
					kind: "midnight",
					of: "day-number",
					value: leaf.value,
					guarded,
				};
			const days = directLiteral(leaf.value)?.value;
			return typeof days === "number"
				? { kind: "count", micros: days * MICROS_PER_DAY }
				: { kind: "scaled-days", value: leaf.value };
		}
		case "not-instant":
			return place === "operand"
				? { kind: "as-written", value: leaf.value }
				: { kind: "own-text", value: leaf.value };
		case "text":
			return { kind: "own-text", value: leaf.value };
		case "typed":
			return { kind: "typed-text", value: leaf.value };
		case "unknown":
			return leaf.held === "date"
				? { kind: "typed-text", value: leaf.value }
				: { kind: "own-text", value: leaf.value };
		case "coerced-date-typed":
			return { kind: "midnight", of: "typed-date", value: leaf.value, guarded };
		case "coerced-date-text":
			return { kind: "midnight", of: "date-text", value: leaf.value, guarded };
		case "coerced-text":
			return { kind: "text-or-midnight", value: leaf.value };
		case "day-only":
		case "clock-lost":
			return { kind: "refused", leaf };
	}
}

/** Whether a side spelled `spelling` is read through the device's parse of
 * instant text, rather than printed as a number or as itself. */
export function spellsInstantText(spelling: InstantSpelling): boolean {
	return (
		spelling.kind !== "refused" &&
		spelling.kind !== "count" &&
		spelling.kind !== "scaled-days" &&
		spelling.kind !== "as-written"
	);
}

/**
 * The one expression a reading gives for a leaf spelled `spelling`, which
 * the canonical form gives too: every tree whose leaf spells so prints the
 * same text there. A count is the canonical text of its moment
 * (`instantTextOfMicros`), a literal's text that literal, a value's own text
 * or a typed date and time's formatted text the value itself, a midnight or
 * a text that may be a date the value's `datetime-coerce`. `bare`: neither
 * side of the comparison is parsed, so a device compares the printed numbers
 * as they stand and a reading reads them as numbers. A record literal is
 * typed as a date and time; form logic types no literal and has no
 * `datetime-coerce`. Undefined where no tree spells so (a refused leaf, a
 * count with no canonical text or, for `bare`, past 2^53).
 */
export function instantSpellingMember(
	spelling: InstantSpelling,
	record: boolean,
	bare = false,
): Expression | undefined {
	const moment = (value: string): Expression => ({
		kind: "term",
		term: record
			? { kind: "literal", value, data_type: "datetime" }
			: { kind: "literal", value },
	});
	switch (spelling.kind) {
		case "refused":
			return undefined;
		case "count": {
			if (bare)
				return Number.isSafeInteger(spelling.micros)
					? { kind: "term", term: { kind: "literal", value: spelling.micros } }
					: undefined;
			const text = instantTextOfMicros(spelling.micros);
			return text === undefined ? undefined : moment(text);
		}
		case "scaled-days":
			if (bare)
				return {
					kind: "arith",
					op: "*",
					left: spelling.value,
					right: {
						kind: "term",
						term: { kind: "literal", value: MICROS_PER_DAY },
					},
				};
			return record
				? { kind: "datetime-coerce", value: spelling.value }
				: undefined;
		case "as-written":
		case "own-text":
		case "typed-text":
			return spelling.value;
		case "literal-text":
			return moment(spelling.text);
		case "midnight":
		case "text-or-midnight":
			return record
				? { kind: "datetime-coerce", value: spelling.value }
				: undefined;
	}
}

/**
 * The tree a lowered comparison's side reads back as: each leaf the member
 * its spelling gives at its place (`instantSpellingMember`), inside the
 * branch nodes the side holds, a `datetime-coerce` of a branch node moved
 * onto its branches as a device distributes it. `bare` as for one leaf.
 * Undefined where a leaf has no member.
 */
export function instantOperandMember(
	operand: InstantOperand,
	record: boolean,
	bare = false,
	place: InstantPlace = "operand",
): Expression | undefined {
	const inner: InstantPlace = place === "operand" ? "branch" : place;
	switch (operand.kind) {
		case "leaf":
			return instantSpellingMember(
				instantLeafSpelling(operand, place),
				record,
				bare,
			);
		case "if": {
			const then = instantOperandMember(operand.whenTrue, record, false, inner);
			const otherwise = instantOperandMember(
				operand.whenFalse,
				record,
				false,
				inner,
			);
			return then === undefined || otherwise === undefined
				? undefined
				: { ...operand.source, then, else: otherwise };
		}
		case "coalesce": {
			const values = operand.values.map((value) =>
				instantOperandMember(value, record, false, "coalesced"),
			);
			const [first, ...rest] = values;
			return first === undefined || rest.some((value) => value === undefined)
				? undefined
				: { ...operand.source, values: [first, ...(rest as Expression[])] };
		}
		case "switch": {
			const cases = operand.cases.map((branch) =>
				instantOperandMember(branch, record, false, inner),
			);
			const fallback = instantOperandMember(
				operand.fallback,
				record,
				false,
				inner,
			);
			if (fallback === undefined || cases.some((then) => then === undefined))
				return undefined;
			return {
				...operand.source,
				cases: operand.source.cases.map((entry, index) => ({
					...entry,
					// biome-ignore lint/suspicious/noThenProperty: The persisted branch is data, not a callable thenable.
					then: cases[index] as Expression,
				})) as unknown as typeof operand.source.cases,
				fallback,
			};
		}
	}
}

/**
 * The two sides of a comparison a device lowers as the trees they read back
 * as: each side's member (`instantOperandMember`), and where neither side is
 * parsed as instant text (two folded literals, a day number), the numbers a
 * device compares. Undefined where a side has no member.
 */
export function loweredComparisonMembers(
	left: InstantOperand,
	right: InstantOperand,
	record: boolean,
): { readonly left: Expression; readonly right: Expression } | undefined {
	const bare =
		record &&
		left.kind === "leaf" &&
		right.kind === "leaf" &&
		!spellsInstantText(instantLeafSpelling(left, "operand")) &&
		!spellsInstantText(instantLeafSpelling(right, "operand"));
	const leftMember = instantOperandMember(left, record, bare);
	const rightMember = instantOperandMember(right, record, bare);
	return leftMember === undefined || rightMember === undefined
		? undefined
		: { left: leftMember, right: rightMember };
}

/** The leaves a lowered comparison cannot print as an instant
 * (`instantLeafSpelling`'s `refused`). Empty when every leaf has an instant
 * text. */
export function unlowerableLeaves(
	operand: InstantOperand,
): readonly InstantLeaf[] {
	return instantLeaves(operand).filter(unlowerable);
}

/** Whether a device prints the `datetime-coerce` of `leaf`, as a value,
 * as Core's `date()` of it, a day (`instant.ts::datetimeCoerceValue`): a
 * value that names no moment as text or a typed date, a system date, and a
 * value whose clock is lost. */
export function coercesToDay(leaf: InstantLeaf): boolean {
	return (
		leaf.class === "not-instant" ||
		leaf.class === "day-only" ||
		leaf.class === "clock-lost" ||
		(leaf.class === "unknown" && leaf.held !== "date" && leaf.held !== "string")
	);
}

/**
 * Why a device prints no one value for a `datetime-coerce` of `operand`
 * printed as a value, the one test the checker refuses by and the emitter
 * throws by (`instant.ts::datetimeCoerceValue`): a literal that names no
 * moment (`unreadable`); a blank or a yes or no, whose coercion prints as
 * Core's `date()` of a value that names no day (`blank`, `value` its text);
 * and a branch node whose coercion gives a
 * day in some branches and a moment in others (`mixed-days`), which then
 * gives values of two types.
 */
export function coercedValueRefusal(operand: InstantOperand):
	| {
			readonly kind: "unreadable";
			readonly leaf: Extract<InstantLeaf, { class: "literal-instant" }>;
	  }
	| { readonly kind: "blank"; readonly value: string }
	| { readonly kind: "mixed-days" }
	| undefined {
	const [unreadable] = unreadableInstantLiterals(operand);
	if (unreadable !== undefined) return { kind: "unreadable", leaf: unreadable };
	if (operand.kind === "leaf") {
		const literal = directLiteral(operand.value);
		return literal !== undefined &&
			(literal.value === null ||
				literal.value === "" ||
				typeof literal.value === "boolean")
			? {
					kind: "blank",
					value: literal.value === null ? "" : String(literal.value),
				}
			: undefined;
	}
	const days = new Set(instantLeaves(operand).map(coercesToDay));
	return days.size > 1 ? { kind: "mixed-days" } : undefined;
}

/**
 * Whether the branches of an `if`, `coalesce` or `switch` give a day in
 * some and a date and time in another on a device: a branch gives a day
 * where every value it can end with is a `datetime-coerce` a device prints
 * as `date()` (`coercesToDay`), and a date and time where it is no such
 * branch and is typed one. The node then gives values of two types, as
 * `coalesce(now(), date(x))` does. The checker refuses it (`branch-values`)
 * and the emitter throws on it; record rules only, since form logic holds no
 * `datetime-coerce`.
 */
export function branchesMixCoercedDays(
	branches: readonly Expression[],
	ctx: ExpressionContext,
): boolean {
	if (ctx.ruleSet !== "record") return false;
	const day = (branch: Expression): boolean => {
		let every = true;
		let any = false;
		visitAssignmentOutputs(branch, [], (output) => {
			any = true;
			const operand =
				output.kind === "datetime-coerce"
					? instantOperand(output, ctx)
					: undefined;
			if (operand?.kind !== "leaf" || !coercesToDay(operand)) every = false;
		});
		return any && every;
	};
	const days = branches.map(day);
	if (!days.some(Boolean)) return false;
	return branches.some(
		(branch, index) =>
			!days[index] && scalarDataType(typeOf(branch, ctx)?.data) === "datetime",
	);
}

/** The literal leaves of an operand that name no moment though written as a
 * date or a date and time: what a `datetime-coerce` printed as a value
 * cannot spell (`instant.ts::datetimeCoerceValue`). */
export function unreadableInstantLiterals(
	operand: InstantOperand,
): readonly Extract<InstantLeaf, { class: "literal-instant" }>[] {
	return instantLeaves(operand).filter(
		(leaf): leaf is Extract<InstantLeaf, { class: "literal-instant" }> =>
			leaf.class === "literal-instant" &&
			literalInstantMicros(leaf.literal.value) === undefined,
	);
}
