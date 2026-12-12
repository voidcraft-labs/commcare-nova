import { v4 as uuidv4 } from "uuid";
import { JAVAROSA_PATH_INITIALIZERS } from "@/lib/commcare/xpath/functionCapabilities";
import { FUNCTION_REGISTRY } from "@/lib/domain/expressionFunctions";
import {
	expandDateSafe,
	toBoolean,
	toDateRounding,
	toDouble,
	toNumber,
	XPathDateConversionError,
	xpathToString,
} from "./coerce";
import type { DayNumberEpoch } from "./coreDays";
import { formatCommCareDate } from "./dateFormatting";
import { javaRosaPow } from "./javaMathRuntime";
import { javaRosaFormatDateForCalendar } from "./javaRosaAlternateCalendar";
import {
	javaRosaClosestPointOnPolygon,
	javaRosaDistance,
	javaRosaIsPointInsidePolygon,
} from "./javaRosaGeo";
import { javaRosaSplitOnSpaces, javaTrim } from "./javaString";
import { nodeSetJavaRosaFunctions } from "./nodeSetJavaRosaFunctions";
import {
	unpackXPathRuntimeValue,
	XPathCoreNull,
	XPathFunctionArgumentError,
	XPathFunctionRangeError,
	type XPathRuntimeValue,
} from "./runtimeValues";
import { scalarJavaRosaFunctions } from "./scalarJavaRosaFunctions";
import type { XPathFormText, XPathFunctionInvocation } from "./types";
import { isXPathDate, XPathDate } from "./types";
import type { ObserveVolatile } from "./volatileValues";

export interface XPathFunctionContext {
	readonly observeVolatile?: ObserveVolatile;
	readonly locale?: string;
	/** The midnight a day number counts from, which every numeric coercion of
	 * a date reads (`coreDays.ts::DayNumberEpoch`). */
	readonly dayNumberEpoch: DayNumberEpoch;
}

type XPathFn = (
	args: XPathRuntimeValue[],
	context: XPathFunctionContext,
) => XPathRuntimeValue;

/** Registry of supported XPath/CommCare functions. */
const registry = new Map<string, XPathFn>();

function register(name: string, fn: XPathFn) {
	if (!FUNCTION_REGISTRY.has(name) || JAVAROSA_PATH_INITIALIZERS.has(name)) {
		throw new Error(
			`Preview registered ${name}(), but the authored XPath contract does not admit it as an ordinary function.`,
		);
	}
	registry.set(name, fn);
}

/** Test/audit surface: the implementation must equal the carrier contract. */
export function registeredPreviewFunctions(): ReadonlySet<string> {
	return new Set(registry.keys());
}

/**
 * Invoke only a function registered by this module.
 *
 * XPath text is user-authored, so the parsed function name is untrusted. Keep
 * the membership and callable checks adjacent to invocation: an unknown name
 * (including an Object prototype method) can never become a dynamic call.
 */
export function invokeFunction(
	name: string,
	args: XPathRuntimeValue[],
	context: XPathFunctionContext,
): XPathFunctionInvocation {
	/* User-authored Java Pattern calls belong to the async worker. The sync
	 * evaluator gets one further chance through its generated-pattern seam,
	 * which accepts only Nova's finite, reviewed machine output. */
	if (name === "regex" || name === "replace") return { kind: "unsupported" };
	if (!registry.has(name)) return { kind: "unsupported" };

	const fn = registry.get(name);
	if (typeof fn !== "function") return { kind: "unsupported" };
	if (context.observeVolatile !== undefined) {
		if (name === "now" || name === "today") {
			const instant = Number(context.observeVolatile(name, args, Date.now));
			return {
				kind: "handled",
				value:
					name === "now"
						? XPathDate.fromInstant(instant)
						: XPathDate.localDateOf(instant),
			};
		}
		if (name === "uuid" || name === "random")
			return {
				kind: "handled",
				value: context.observeVolatile(name, args, () => {
					const value = fn(args, context);
					if (typeof value !== "number" && typeof value !== "string")
						throw new Error("Expected the worker's scalar entropy value.");
					return value;
				}),
			};
	}

	return { kind: "handled", value: fn(args, context) };
}

function ownText<T>(
	record: Readonly<Record<string, T>>,
	key: string,
): T | undefined {
	return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * `jr:itext(id)` and `jr:choice-name(value, path)`, the two handlers Core
 * installs on a form's evaluation context
 * (`org/javarosa/core/model/FormDef.java::initEvalContext`). Each argument
 * is converted to text first, as the handlers' `String` prototypes ask.
 *
 * - `jr:itext` returns the localizer's text for the id, `[itext:<id>]` when
 *   the form has no entry for it.
 * - `jr:choice-name` finds the question at the absolute path: `''` unless it
 *   is a select; otherwise the text of the first written choice whose value
 *   equals the value exactly (so a multi-select's whole `"a b"` matches
 *   nothing), `''` when none does. A select whose choices come from a table
 *   or cases holds no written choices on Core, whose handler then fails.
 *
 * Outside a form (`formText` absent) neither function exists, as on Core.
 */
export function invokeFormTextFunction(
	name: string,
	args: readonly XPathRuntimeValue[],
	formText: XPathFormText | undefined,
): XPathFunctionInvocation {
	if (formText === undefined) return { kind: "unsupported" };
	if (name === "jr:itext") {
		if (args.length !== 1)
			throw new Error("jr:itext() takes one argument, the text id.");
		const id = xpathToString(unpackXPathRuntimeValue(args[0] ?? ""));
		return {
			kind: "handled",
			value: ownText(formText.itext, id) ?? `[itext:${id}]`,
		};
	}
	if (name === "jr:choice-name") {
		if (args.length !== 2)
			throw new Error(
				"jr:choice-name() takes two arguments, a value and a question's path.",
			);
		const value = xpathToString(unpackXPathRuntimeValue(args[0] ?? ""));
		const path = xpathToString(unpackXPathRuntimeValue(args[1] ?? ""));
		const choices = ownText(formText.selects, path);
		if (choices === undefined) return { kind: "handled", value: "" };
		if (choices === null)
			throw new Error("error in evaluation of xpath function [choice-name]");
		const match = choices.find(([choiceValue]) => choiceValue === value);
		return { kind: "handled", value: match?.[1] ?? "" };
	}
	return { kind: "unsupported" };
}

// ── Boolean / Logic ──────────────────────────────────────────────────

register("true", () => true);
register("false", () => false);
register("not", (args) => !toBoolean(args[0] ?? ""));
register("boolean", (args) => toBoolean(args[0] ?? ""));

// ── CommCare if() — if(cond, then, else) ────────────────────────────

register("if", (args) => {
	const cond = toBoolean(args[0] ?? "");
	return cond ? (args[1] ?? "") : (args[2] ?? "");
});

// ── Type conversion ─────────────────────────────────────────────────

register("string", (args) => xpathToString(args[0] ?? ""));
register("number", (args, { dayNumberEpoch }) =>
	toNumber(args[0] ?? "", dayNumberEpoch),
);
register("double", (args, { dayNumberEpoch }) =>
	toDouble(args[0] ?? "", dayNumberEpoch),
);
register("int", (args, { dayNumberEpoch }) => {
	const n = toNumber(args[0] ?? "", dayNumberEpoch);
	return Number.isNaN(n) ? NaN : Math.trunc(n);
});
register("round", (args, { dayNumberEpoch }) => {
	const n = toDouble(args[0] ?? "", dayNumberEpoch);
	if (Number.isNaN(n)) return NaN;
	// Core's one-argument round is `Math.floor(x + 0.5)` on the double
	// (`XPathRoundFunc.evalBody`), which differs from Math.round only where
	// `x + 0.5` itself rounds (0.49999999999999994).
	if (args.length <= 1) return Math.floor(n + 0.5);
	const factor = 10 ** toNumber(args[1] ?? 0, dayNumberEpoch);
	return Math.round(n * factor) / factor;
});

// ── String functions ────────────────────────────────────────────────

register("concat", (args) => args.map((arg) => xpathToString(arg)).join(""));
register("string-length", (args) => xpathToString(args[0] ?? "").length);
register("contains", (args) =>
	xpathToString(args[0] ?? "").includes(xpathToString(args[1] ?? "")),
);
register("starts-with", (args) =>
	xpathToString(args[0] ?? "").startsWith(xpathToString(args[1] ?? "")),
);
register("normalize-space", (args) =>
	xpathToString(args[0] ?? "")
		.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "")
		.replace(/[ \t\r\n]+/g, " "),
);
register("translate", (args) => {
	const str = xpathToString(args[0] ?? "");
	const from = xpathToString(args[1] ?? "");
	const to = xpathToString(args[2] ?? "");
	const replacementLimit = Math.min(from.length, to.length);
	const replacements = new Map<string, string>();
	for (let index = 0; index < replacementLimit; index += 1) {
		const fromUnit = from[index] ?? "";
		if (!replacements.has(fromUnit)) {
			replacements.set(fromUnit, to[index] ?? "");
		}
	}
	const toDelete = from.slice(replacementLimit);
	let result = "";
	// Java iterates UTF-16 `char` units, not Unicode code points. Indexed JS
	// strings expose the same units, including the two halves of an astral char.
	for (let index = 0; index < str.length; index += 1) {
		const ch = str[index] ?? "";
		if (toDelete.includes(ch)) continue;
		result += replacements.get(ch) ?? ch;
	}
	return result;
});
register("substr", (args, { dayNumberEpoch }) => {
	const str = xpathToString(args[0] ?? "");
	// JavaRosa uses zero-based UTF-16 offsets, with negative offsets from
	// the end. An end after the string returns blank. An end still negative
	// after adjustment throws when Java calls String.substring.
	if (str.length === 0) return "";
	let start = javaIntValue(toNumber(args[1] ?? 0, dayNumberEpoch));
	let end =
		args.length > 2
			? javaIntValue(toNumber(args[2] ?? 0, dayNumberEpoch))
			: str.length;
	if (start < 0) start = str.length + start;
	if (end < 0) end = str.length + end;
	start = Math.min(Math.max(0, start), end);
	if (end < 0)
		throw new XPathFunctionRangeError(
			"The substring end is before the start of the text.",
		);
	return start <= end && end <= str.length ? str.slice(start, end) : "";
});
register("join", (args) => {
	const separator = xpathToString(args[0] ?? "");
	return args
		.slice(1)
		.map((arg) => xpathToString(arg))
		.join(separator);
});
// ── CommCare selected() — multi-select check ────────────────────────

register("selected", (args) => {
	const value = requireJavaString(args[0] ?? "", "selected", 1);
	const option = javaTrim(requireJavaString(args[1] ?? "", "selected", 2));
	return ` ${value} `.includes(` ${option} `);
});
register("count-selected", (args) => {
	const value = requireJavaString(args[0] ?? "", "count-selected", 1);
	return javaRosaSplitOnSpaces(value).length;
});
register("selected-at", (args, { dayNumberEpoch }) => {
	// Mirrors commcare-core `XPathSelectedAtFunc.selectedAt`: the selection
	// splits per `DataUtil.splitOnSpaces` ("" → zero entries; runs of spaces
	// collapse; Java's split drops trailing empty tokens), and an
	// out-of-range index THROWS — the device errors the evaluating screen
	// rather than rendering an empty string, and Preview must fail the same
	// way instead of green-lighting an expression that crashes the real app.
	const selection = requireJavaString(args[0] ?? "", "selected-at", 1);
	const index = javaIntValue(toNumber(args[1] ?? 0, dayNumberEpoch));
	const entries = javaRosaSplitOnSpaces(selection);
	if (index < 0 || entries.length <= index) {
		throw new XPathFunctionArgumentError(
			`Attempting to select element ${index} of a list with only ${entries.length} elements.`,
		);
	}
	return entries[index];
});

function requireJavaString(
	value: XPathRuntimeValue,
	name: string,
	position: number,
): string {
	const unpacked = unpackXPathRuntimeValue(value);
	if (typeof unpacked !== "string") {
		throw new XPathFunctionArgumentError(
			`${name}() argument #${position} must be a string.`,
		);
	}
	return unpacked;
}

// ── Coalesce ────────────────────────────────────────────────────────

register("is-blank", (args) => xpathToString(args[0]) === "");

// A Date and time answer's starting value as the device reads it, with no cast:
// the export writes the inner expression alone (`fromExpression.ts::toWire`).
register("device-datetime-default", (args) => args[0] ?? "");

register("coalesce", () => {
	throw new Error("coalesce() must be evaluated through the XPath dispatcher.");
});

// `cond()` is evaluated lazily by evaluator.ts before ordinary eager
// dispatch reaches this table. Register the specialized implementation name
// here so the executable inventory still proves every admitted function has
// an owning runtime path.
register("cond", () => {
	throw new Error(
		"cond() must be evaluated through the lazy XPath dispatcher.",
	);
});

// ── Math ────────────────────────────────────────────────────────────

register("ceiling", (args, { dayNumberEpoch }) =>
	Math.ceil(toDouble(args[0] ?? "", dayNumberEpoch)),
);
register("floor", (args, { dayNumberEpoch }) =>
	Math.floor(toDouble(args[0] ?? "", dayNumberEpoch)),
);
register("abs", (args, { dayNumberEpoch }) =>
	Math.abs(toDouble(args[0] ?? "", dayNumberEpoch)),
);
register("pow", (args, { dayNumberEpoch }) =>
	javaRosaPow(
		toDouble(args[0] ?? 0, dayNumberEpoch),
		toDouble(args[1] ?? 0, dayNumberEpoch),
	),
);
register("min", (args, { dayNumberEpoch }) =>
	Math.min(...args.map((arg) => toNumber(arg, dayNumberEpoch))),
);
register("max", (args, { dayNumberEpoch }) =>
	Math.max(...args.map((arg) => toNumber(arg, dayNumberEpoch))),
);

// ── Position ────────────────────────────────────────────────────────
// Handled directly by the evaluator via context.position; registered so the
// implementation table still names every supported function.
register("position", () => 1);

// ── Date / Time ─────────────────────────────────────────────────────

/**
 * today() → XPathDate representing midnight of the current day.
 * Matches CommCare core's XPathTodayFunc: `DateUtils.roundDate(new Date())`.
 */
register("today", () => XPathDate.localDateOf(Date.now()));

/**
 * now() → XPathDate holding the current instant (XPathNowFunc's
 * `new Date()`). Core's ordinary string/number coercions still use the local
 * calendar date; double() and format-date() read the clock.
 */
register("now", () => XPathDate.fromInstant(Date.now()));

/**
 * date(value) → `FunctionUtils.toDate` (XPathDateFunc): a number is Core's
 * day number, text is parsed and keeps its clock, a Date (a node holding one
 * included) is rounded to its local date, and `""` and NaN pass through.
 * Where Core's rounding returns Java's null (a Julian February 29 its date
 * check refuses), `date()` gives that null (`XPathCoreNull`), which
 * `coalesce` skips and every other read refuses.
 */
register("date", (args, { dayNumberEpoch }) => {
	try {
		const date = toDateRounding(args[0] ?? "");
		if (date !== null) return date;
		const value = unpackXPathRuntimeValue(args[0] ?? "");
		return new XPathCoreNull(
			isXPathDate(value)
				? `the date ${value.toISOString()}`
				: `day number ${xpathToString(Math.trunc(toNumber(value, dayNumberEpoch)))}`,
		);
	} catch (error) {
		if (error instanceof XPathDateConversionError) {
			throw new Error("The XPath date() value is invalid in Preview.");
		}
		throw error;
	}
});

/**
 * format-date(date, format) — format a date value with %-tokens.
 *
 * The first argument goes through `FunctionUtils.expandDateSafe`
 * (XPathFormatDateFunc.dateStr): a direct Date keeps its clock, anything else
 * (a node, text, a day number) goes through `toDate`, and a value that is not
 * a date (`""`, NaN) formats as `""`.
 */
register("format-date", (args) => {
	const format = xpathToString(args[1] ?? "%Y-%m-%d");
	const xd = expandPreviewDate(args[0] ?? "", "format-date");
	if (!xd) return "";
	const result = formatCommCareDate(xd, format);
	if (result.kind === "formatted") return result.text;
	throw new Error("The XPath format-date() pattern is unsupported in Preview.");
});

/** `expandDateSafe`, with Core's conversion refusal in Preview's words. */
export function expandPreviewDate(
	value: XPathRuntimeValue,
	name: "format-date" | "format-date-for-calendar",
): XPathDate | null {
	try {
		return expandDateSafe(value);
	} catch (error) {
		if (error instanceof XPathDateConversionError) {
			throw new Error(`The XPath ${name}() value is invalid in Preview.`);
		}
		throw error;
	}
}

// ── Misc ────────────────────────────────────────────────────────────

register("uuid", (args, { dayNumberEpoch }) => {
	if (args.length === 0) return uuidv4();
	const length = Math.trunc(toNumber(args[0] ?? 0, dayNumberEpoch));
	let value = "";
	for (let index = 0; index < length; index += 1) {
		value += Math.floor(Math.random() * 36).toString(36);
	}
	return value.toUpperCase();
});

// Direct JavaRosa ports live in a separate, independently differential-tested
// table. Registering them here makes this module the one executable function
// surface the evaluator and the admission parity test inspect. Entries such as
// uuid() deliberately replace their historical implementation.
for (const [name, implementation] of scalarJavaRosaFunctions) {
	register(name, (args, { dayNumberEpoch }) =>
		implementation(args, dayNumberEpoch),
	);
}

// These entries replace the scalar fallbacks above when JavaRosa overloads a
// function for nodesets or sequences. The dispatcher receives the uncollapsed
// runtime value, so it can preserve Core's overload selection exactly.
for (const [name, implementation] of nodeSetJavaRosaFunctions) {
	register(name, (args, { dayNumberEpoch }) =>
		implementation(args, dayNumberEpoch),
	);
}

register("distance", (args) =>
	javaRosaDistance(xpathToString(args[0] ?? ""), xpathToString(args[1] ?? "")),
);
register("is-point-inside-polygon", (args) =>
	javaRosaIsPointInsidePolygon(
		xpathToString(args[0] ?? ""),
		xpathToString(args[1] ?? ""),
	),
);
register("closest-point-on-polygon", (args) =>
	javaRosaClosestPointOnPolygon(
		xpathToString(args[0] ?? ""),
		xpathToString(args[1] ?? ""),
	),
);
register("format-date-for-calendar", (args, context) => {
	// XPathFormatDateForCalendarFunc.formatDateForCalendar: expandDateSafe.
	const date = expandPreviewDate(args[0] ?? "", "format-date-for-calendar");
	if (!date) return "";
	// Core compares the evaluated argument directly with its two String
	// constants. In particular, a path remains an XPathNodeset here and must not
	// be made to work by Preview-only scalar coercion; authors can call string()
	// explicitly when the calendar comes from a field.
	const calendar = args[1] ?? "";
	if (typeof calendar !== "string") {
		throw new Error(`Unsupported calendar type: ${xpathToString(calendar)}`);
	}
	return args.length > 2
		? javaRosaFormatDateForCalendar(
				date,
				calendar,
				xpathToString(args[2] ?? ""),
				context.locale,
			)
		: javaRosaFormatDateForCalendar(date, calendar, undefined, context.locale);
});

// These functions execute in the bounded XPath worker. Keeping them in the
// ordinary registry makes the admission/execution parity invariant explicit,
// while refusing a main-thread fallback prevents catastrophic backtracking
// from freezing the builder.
for (const name of ["regex", "replace"] as const) {
	register(name, () => {
		throw new Error(
			`Unsupported XPath function in Preview: ${name}() requires the XPath worker.`,
		);
	});
}

/** Exact ordinary-function implementation set used by the parity invariant. */
export const PREVIEW_EXECUTABLE_FUNCTIONS: ReadonlySet<string> = new Set(
	registry.keys(),
);

/** Java's final `Double.intValue()` narrowing after FunctionUtils.toInt(). */
function javaIntValue(value: number): number {
	if (Number.isNaN(value)) return 0;
	if (value >= 2_147_483_647) return 2_147_483_647;
	if (value <= -2_147_483_648) return -2_147_483_648;
	return Math.trunc(value);
}
