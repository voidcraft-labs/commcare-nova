/**
 * The interval column's shown text, as a sort key.
 *
 * A case list orders a shown interval column by the text it shows on every
 * path (`lib/domain/caseListOrder.ts`, rules 3 and 6), and an unsorted list
 * whose first field is an interval column is ordered by that text too. The
 * text is a date difference, which `arith` refuses as a `DomainExpression`
 * (`lib/domain/expression/typeChecker.ts::checkExpression`), so this one key
 * has its own compiler entry, built from typed-builder calls inside the
 * compiler package, which stays the only evaluator.
 *
 * It spells the branches the device evaluates
 * (`lib/commcare/suite/case-list/columns.ts::intervalAlwaysXpath` and
 * `intervalFlagXpath`) and Preview shows
 * (`lib/preview/columnDisplay.ts::formatIntervalForPreview`):
 *
 *   - `v` is the property's stored text, trimmed, read as text whatever its
 *     declared type, so a malformed stored value never fails the query. A
 *     standard property is the text its reading holds
 *     (`compileReadingText`). XML Results show `last_modified` as HQ's
 *     `json_format_datetime` text, indexed Results as the date.
 *   - `d` is its calendar day as Core's `date()` gives it
 *     (`compileCoreDateDay`): Core reads the authored day and keeps it, and
 *     only an authored offset's clock moves into the viewer's zone.
 *   - `today` is the viewer's date (`compileToday`).
 *   - The guard comes before any cast: a value that is no date yields its
 *     raw text, as Preview shows it. A date is what Core's `date()` reads, a
 *     `year-month-day` of whole numbers, alone or followed by `T` and a time
 *     (`DateUtils.parseDateTime`), that Postgres also reads as an instant
 *     (`pg_input_is_valid`, Postgres 16 and later). The shape comes first
 *     because Postgres reads words Core does not: `infinity`, `-infinity`,
 *     `epoch`, `now`, `today`, `tomorrow` and `yesterday` are text on a
 *     device, and an infinite date would fail the query's date arithmetic.
 *
 * `always`: blank for a blank value, the raw text where unreadable, `text`
 * past the threshold, and otherwise the whole number of units, truncated
 * toward zero. `flag`: `text` for a blank value, the raw text where
 * unreadable, `text` past the threshold, and otherwise blank.
 */

import { type AliasableExpression, expressionBuilder } from "kysely";
import { prop, term } from "@/lib/domain/expression/builders";
import type { PropertyRef, RelationStep } from "@/lib/domain/expression/types";
import { bindOnce } from "./bindOnce";
import {
	compileReadingText,
	compileToday,
	type ExpressionCompileContext,
} from "./compileExpression";
import { compileStoredText, reservedColumnFor } from "./compileTerm";
import type { Database } from "./database";
import { javaLocalTimestamp, javaWallInstant } from "./javaZone";
import { sqlViewerTimeZone } from "./viewerTimeZone";

const eb = expressionBuilder<Database, keyof Database>();

/** The shape of a value Core's `date()` reads: a `year-month-day` of whole
 *  numbers, alone or before a `T` and a time. */
const CORE_DATE_SHAPE = "^[0-9]+-[0-9]+-[0-9]+(T|$)";

export interface IntervalTextKey {
	/** The type of the listed row, where the column's walk starts. */
	readonly caseType: string;
	readonly property: string;
	readonly readFrom?: "worker-record";
	/** The walk from the row to the case whose property it reads. */
	readonly via?: readonly [RelationStep, ...RelationStep[]];
	readonly display: "always" | "flag" | "count";
	/** The threshold in days: the authored count times `divisorDays`. */
	readonly thresholdDays: number;
	/** Days in one unit (`TIME_SINCE_UNIT_DAYS`). */
	readonly divisorDays: number;
	/** The column's text in the worker's language. */
	readonly text: string;
}

/**
 * The calendar day Core's `date()` gives date text `v` (already guarded as
 * one) in the viewer's `zone`, as `today() - date(v)` counts it: Core's
 * `daysSinceEpoch` rounds the `Date` that `DateUtils.parseDateTime` returns to
 * its local day.
 *
 * `parseDateTime` keeps the authored `year-month-day` whatever the time says.
 * A time without an offset is a wall clock in the device's zone. A time with
 * one (`Z`, or a `+` or `-` after the `T`, `parseTimeAndStore`) is read as
 * its instant, and only that instant's local clock (hour, minute, second and
 * milliseconds) is copied back onto the authored day; the instant's own local
 * day is dropped. So `2026-10-22T02:30:00Z` is 22 October in Los Angeles,
 * where that instant falls on the 21st. The wall clock then resolves as
 * `java.util.Calendar` resolves it (`javaWallInstant`) and its day is taken
 * as `java.util.TimeZone` reads it (`javaLocalTimestamp`), as Preview's
 * `XPathDate.parse` does.
 */
function compileCoreDateDay(
	v: AliasableExpression<unknown>,
	zone: string,
): AliasableExpression<unknown> {
	const time = eb.fn<string>("split_part", [v, eb.val("T"), eb.val(2)]);
	const hasOffset = eb(time, "~", eb.val("(Z$|[-+])"));
	const authoredDay = eb.cast(
		eb.fn<string>("split_part", [v, eb.val("T"), eb.val(1)]),
		"date",
	);
	const localClock = eb.cast(
		javaLocalTimestamp(zone, eb.cast(v, "timestamptz")),
		"time",
	);
	const wallClock = eb
		.case()
		.when(hasOffset)
		.then(eb(authoredDay, "+", localClock))
		.else(eb.cast(v, "timestamp"))
		.end();
	return eb.cast(
		javaLocalTimestamp(zone, javaWallInstant(zone, wallClock)),
		"date",
	);
}

export function compileIntervalText(
	key: IntervalTextKey,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
	const read: PropertyRef | undefined =
		key.readFrom === "worker-record"
			? undefined
			: key.via === undefined
				? prop(key.caseType, key.property)
				: {
						...prop(key.caseType, key.property, {
							kind: "ancestor",
							via: [...key.via] as [RelationStep, ...RelationStep[]],
						}),
						readReached: true,
					};
	// Keep malformed historic dates visible. The guard below receives the
	// stored property's text before any cast. Reserved columns keep their
	// device reading, including HQ's timestamp spelling in Search results.
	// A worker-record property is the worker's own case's text as the
	// device holds it.
	const raw =
		read === undefined
			? compileReadingText(
					term({
						kind: "session-user",
						source: "worker-record",
						field: key.property,
					}),
					ctx,
				)
			: reservedColumnFor(key.property, ctx) === undefined
				? compileStoredText(read, ctx)
				: compileReadingText(term(read), ctx);
	// The stored text, and the days since its day, are each read once
	// (`bindOnce`); the days only where the text names a day.
	return bindOnce(
		"interval_text",
		eb.fn<string>("btrim", [eb.cast(raw, "text")]),
		(v) => {
			const blank = eb.or([eb(v, "is", null), eb(v, "=", eb.val(""))]);
			const unreadable = eb.not(
				eb.and([
					eb(v, "~", eb.val(CORE_DATE_SHAPE)),
					eb.fn<boolean>("pg_input_is_valid", [v, eb.val("timestamptz")]),
				]),
			);
			const text = eb.val(key.text);
			const sinceDay = bindOnce(
				"interval_elapsed",
				eb.cast(
					eb(compileToday(ctx), "-", compileCoreDateDay(v, zone)),
					"numeric",
				),
				(elapsed) => {
					// The threshold can be fractional (a month is 30.4375 days), so
					// it is compared as a number, never an integer parameter.
					const pastThreshold = eb(
						elapsed,
						">",
						eb.cast(eb.val(String(key.thresholdDays)), "numeric"),
					);
					const units = eb.cast(
						eb.fn("trunc", [
							eb(
								elapsed,
								"/",
								eb.cast(eb.val(String(key.divisorDays)), "numeric"),
							),
						]),
						"text",
					);
					if (key.display === "count") return units;
					return eb
						.case()
						.when(pastThreshold)
						.then(text)
						.else(key.display === "flag" ? eb.val("") : units)
						.end();
				},
			);
			return eb
				.case()
				.when(blank)
				.then(key.display === "flag" ? text : eb.val(""))
				.when(unreadable)
				.then(v)
				.else(sinceDay)
				.end();
		},
	);
}
