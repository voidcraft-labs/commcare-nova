import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import {
	coalesce,
	concat,
	dateCoerce,
	datetimeCoerce,
	datetimeLiteral,
	eq,
	formatDate,
	gt,
	ifExpr,
	literal,
	lt,
	neq,
	now,
	term,
	today,
} from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";

const random: Expression = { kind: "call", fn: "random", args: [] };
const text = (value: string) => term(literal(value));

/** Keep the spelling supplied, even a missing offset or fraction. The
 * conversion reads the text once for its length and once for its value. */
export function freshClock(
	clock: string,
	test: Expression = lt(random, literal(1)),
) {
	return datetimeCoerce(
		concat(text("2026-01-15T"), ifExpr(test, text(clock), text("15:45:00Z"))),
	);
}

/** The hour is read 17th and the minute 18th. Different branches can
 * therefore supply a clock neither of them holds. */
export function mixedClock(threshold: number) {
	return ifExpr(
		lt(random, literal(threshold)),
		term(datetimeLiteral("2026-01-15T05:00:00Z")),
		term(datetimeLiteral("2026-01-15T06:30:00Z")),
	);
}

// The year and month are read seven times apiece in the era and year
// terms. One more month and the day finish the calendar. Three clock
// fields bring that to 19. An absent offset costs one read, Z two, the
// hour alone seven and an offset with minutes eleven. The fraction costs
// one read when absent and two when present.
export const instantDrawFilters = [
	{ clock: "05:00:00", utc: "05:00:00", reads: 21 },
	{ clock: "05:00:00Z", utc: "05:00:00", reads: 22 },
	{ clock: "06:00:00+01", utc: "05:00:00", reads: 27 },
	{ clock: "03:30:00.1230004-01:30", utc: "05:00:00.123", reads: 32 },
].map(({ clock, utc, reads }) => ({
	clock,
	draws: 2 * reads,
	filter: eq(freshClock(clock), datetimeLiteral(`2026-01-15T${utc}Z`)),
}));

const epoch = datetimeLiteral("1970-01-01T00:00:00Z");
const midnight = datetimeCoerce(dateCoerce(random));
const early = datetimeLiteral("2026-01-15T05:00:00Z");
const late = datetimeLiteral("2026-01-15T06:00:00Z");
const badDate = datetimeCoerce(dateCoerce(text("nope")));
const pending = datetimeCoerce(concat(text("pen"), text("ding")));
const passThrough = (
	value: Expression,
	wait: Expression = term(literal(0)),
): Expression => ({
	kind: "call",
	fn: "sleep",
	args: [wait, value],
});

const local = datetimeCoerce(concat(text("2026-01-15T"), text("05:00:00")));
const crossing = datetimeCoerce(concat(text("2026-01-15T"), text("01:00:00Z")));
const stableClock = (clock: string) =>
	datetimeCoerce(concat(text("2026-01-15T"), text(clock)));

// Each comparison reads the preceding test once per timestamp field.
// Exercise three parses without expanding two local time formatters.
export function nestedClockFilter(test: Expression = lt(random, literal(1))) {
	const matches = (condition: Expression) =>
		eq(ifExpr(condition, term(early), term(late)), early);
	return matches(matches(matches(test)));
}

function hasFractionalDay(clock: Expression) {
	return gt(
		{ kind: "call", fn: "abs", args: [dateCoerce(clock)] },
		{ kind: "call", fn: "floor", args: [dateCoerce(clock)] },
	);
}

// January 15 at 19:00 in New York is midnight in the Formplayer JVM.
export const stableFraction = hasFractionalDay(stableClock("19:00:00"));
export const freshFraction = hasFractionalDay(freshClock("19:00:00"));

// A typed call prints format-date(coalesce(call, ''), ...). Its bare
// parser takes an unzoned clock as local. For a zoned clock it keeps the
// written day even when adjusting the clock crosses midnight.
export const passedClockFilters = [
	{
		reader: "UTC",
		utc: "2026-01-15T05:00:00Z",
		suffix: "Z",
		shifted: "01:00",
		draws: 46,
	},
	{
		reader: "America/New_York",
		utc: "2026-01-15T10:00:00Z",
		suffix: "-05",
		shifted: "20:00",
		draws: 56,
	},
	{
		reader: "Asia/Kolkata",
		utc: "2026-01-14T23:30:00Z",
		suffix: "+05:30",
		shifted: "06:30",
		draws: 64,
	},
	{
		reader: "Pacific/Kiritimati",
		utc: "2026-01-14T15:00:00Z",
		suffix: "+14",
		shifted: "15:00",
		draws: 56,
	},
].flatMap(({ reader, utc, suffix, shifted, draws }) => {
	const copied = datetimeLiteral(
		reader === "America/New_York"
			? "2026-01-16T01:00:00Z"
			: "2026-01-15T01:00:00Z",
	);
	return [
		{
			reader,
			clock: "bare comparison after converting a call",
			draws: 3,
			filter: {
				...eq(
					datetimeCoerce(passThrough(local, random)),
					datetimeLiteral(`2026-01-15T05:00:00.000${suffix}`),
				),
				heldCoreComparison: true as const,
			},
		},
		// The printer slices offset minutes after a colon. A compact
		// +0530 has no such slice, so its 06:00 corrects to 01:00 UTC.
		{
			reader,
			clock: "date corrects a stable compact offset",
			draws: 0,
			filter: eq(
				formatDate(dateCoerce(stableClock("06:00:00+0530")), "%H:%M"),
				literal(shifted),
			),
		},
		{
			reader,
			clock: "date corrects a fresh compact offset",
			draws: 118,
			filter: eq(
				formatDate(dateCoerce(freshClock("06:00:00+0530")), "%H:%M"),
				literal(shifted),
			),
		},
		{
			reader,
			clock: "date retains the clock parsed from a call's returned text",
			draws: 1,
			filter: eq(
				formatDate(dateCoerce(passThrough(crossing, random)), "%H:%M"),
				literal(shifted),
			),
		},
		{
			reader,
			clock: "date retains the clock parsed from corrected instant text",
			draws: 118,
			filter: eq(
				formatDate(dateCoerce(freshClock("01:00:00Z")), "%H:%M"),
				literal(shifted),
			),
		},
		{
			reader,
			clock: "fresh local clock",
			draws,
			filter: eq(passThrough(local, random), datetimeLiteral(utc)),
		},
		{
			reader,
			clock: "stable local clock",
			draws: 0,
			filter: eq(passThrough(local), datetimeLiteral(utc)),
		},
		{
			reader,
			clock: "conditional copied day",
			draws,
			filter: eq(
				{
					kind: "call",
					fn: "cond",
					// cond's scalar test has no row draws. Its selected
					// value can choose afresh each time the call runs.
					args: [term(literal(1)), ifExpr(random, crossing, now()), now()],
				},
				copied,
			),
		},
	];
});

/** The 17th draw is in the eager pass. Only the second read supplies
 * the value that reaches the bare formatter. */
export function eagerClockFilter(seventeenth: number) {
	return eq(
		passThrough(ifExpr(eq(random, literal(seventeenth)), pending, term(early))),
		early,
	);
}

/** Each printed coalesce first evaluates every argument, then reads
 * through the first nonblank argument again. A typed day prints a
 * coalesce of its own inside format-date. */
export const instantBranchFilters = [
	{
		clock: "date keeps the first three digits of a zoned clock",
		draws: 0,
		filter: eq(
			formatDate(dateCoerce(stableClock("05:00:00.000999Z")), "%3"),
			literal("000"),
		),
	},
	{
		clock: "date truncates binary seconds from stable text",
		draws: 0,
		filter: eq(
			formatDate(dateCoerce(stableClock("05:00:01.001")), "%3"),
			literal("000"),
		),
	},
	{
		clock: "date truncates binary seconds from fresh text",
		draws: 6,
		filter: eq(
			formatDate(dateCoerce(freshClock("05:00:01.001")), "%3"),
			literal("000"),
		),
	},
	{
		clock: "date retains an unzoned clock from a stable conversion",
		reader: "America/New_York",
		draws: 0,
		filter: eq(formatDate(dateCoerce(local), "%H:%M"), literal("05:00")),
	},
	{
		clock: "a direct formatter reads an unzoned conversion as local",
		reader: "America/New_York",
		draws: 0,
		filter: eq(
			formatDate(stableClock("01:00:00"), "%Y-%m-%d %H:%M"),
			literal("2026-01-15 01:00"),
		),
	},
	{
		clock: "date keeps the local day of an unzoned conversion",
		reader: "America/New_York",
		draws: 0,
		filter: eq(
			dateCoerce(stableClock("01:00:00")),
			dateCoerce(text("2026-01-15")),
		),
	},
	{
		clock: "date rounds the current moment",
		reader: "America/New_York",
		draws: 0,
		filter: eq(formatDate(dateCoerce(now()), "%H:%M"), literal("00:00")),
	},
	{
		clock: "date leaves today at midnight",
		draws: 0,
		filter: eq(formatDate(dateCoerce(today()), "%H:%M"), literal("00:00")),
	},
	{
		clock: "date parses the same clock after a Date is converted to text",
		draws: 0,
		filter: eq(
			formatDate(dateCoerce(datetimeCoerce(now())), "%H:%M"),
			formatDate(now(), "%H:%M"),
		),
	},
	{
		clock: "date rounds an existing Date returned by a call",
		reader: "America/New_York",
		draws: 1,
		filter: eq(
			formatDate(dateCoerce(passThrough(now(), random)), "%H:%M"),
			literal("00:00"),
		),
	},
	{
		clock: "date rounds a Date selected beside timestamp text",
		reader: "America/New_York",
		draws: 2,
		filter: eq(
			formatDate(dateCoerce(ifExpr(random, now(), term(early))), "%H:%M"),
			literal("00:00"),
		),
	},
	{
		clock: "a fractional day consumer sees the parsed clock",
		draws: 12,
		filter: hasFractionalDay(freshClock("05:00:00")),
	},
	{
		clock: "a bare formatter reads the returned unzoned text as a wall clock",
		reader: "America/New_York",
		draws: 1,
		filter: eq(
			formatDate(passThrough(local, random), "%H:%M"),
			literal("05:00"),
		),
	},
	{
		clock: "a bare formatter retains the day of returned offset text",
		reader: "America/New_York",
		draws: 1,
		filter: eq(
			formatDate(passThrough(crossing, random), "%Y-%m-%d"),
			literal("2026-01-15"),
		),
	},
	{
		clock: "date retains the written day of returned offset text",
		reader: "America/New_York",
		draws: 1,
		filter: eq(
			formatDate(dateCoerce(passThrough(crossing, random)), "%Y-%m-%d"),
			literal("2026-01-15"),
		),
	},
	{
		clock: "a typed conversion guards and then unpacks the returned clock",
		reader: "America/New_York",
		draws: 3,
		filter: eq(
			formatDate(datetimeCoerce(passThrough(local, random)), "%H:%M"),
			literal("05:00"),
		),
	},
	{
		clock: "a pass-through call keeps an unselected fallback as text",
		draws: 0,
		filter: eq(
			formatDate(coalesce(term(early), passThrough(pending)), "%Y"),
			literal("2026"),
		),
	},
	{
		clock: "only the selected clock reaches format-date",
		draws: 0,
		filter: eq(
			formatDate(coalesce(term(early), pending), "%Y"),
			literal("2026"),
		),
	},
	{
		clock: "only the selected clock reaches the instant comparison",
		draws: 0,
		filter: eq(coalesce(term(early), pending), early),
	},
	{
		clock: "a selected clock with no offset keeps the worker's wall time",
		draws: 0,
		filter: eq(
			formatDate(
				coalesce(
					datetimeCoerce(concat(text("2026-01-15T"), text("05:00:00"))),
					pending,
				),
				"%H:%M",
			),
			literal("05:00"),
		),
	},
	{
		clock: "a stable moment comparison chooses the formatted year",
		draws: 0,
		filter: eq(
			formatDate(
				ifExpr(
					eq(datetimeLiteral("2026-01-15T06:00:00+01:00"), early),
					term(early),
					term(datetimeLiteral("2027-01-15T05:00:00Z")),
				),
				"%Y",
			),
			literal("2026"),
		),
	},
	{
		clock: "typed midnight",
		draws: 22 * 2,
		filter: eq(midnight, epoch),
	},
	{
		clock: "blank guard and midnight",
		draws: 22 * 2 * (1 + 2),
		filter: eq(coalesce(midnight, term(late)), epoch),
	},
	{
		clock: "unselected fresh fallback",
		draws: 23 * 2,
		filter: eq(coalesce(term(early), freshClock("06:00:00Z")), early),
	},
	{
		clock: "a blank day skips the typed unpack and selects the middle clock",
		draws: 22 * (1 + 2 + 2 + 1 + 2),
		filter: eq(
			coalesce(
				datetimeCoerce(
					dateCoerce(ifExpr(random, text(""), text("2026-01-15"))),
				),
				freshClock("05:00:00Z"),
				freshClock("06:00:00Z"),
			),
			early,
		),
	},
	{
		clock: "local clock with a fresh fallback",
		draws: 3 * (2 + 2 + 2),
		filter: eq(
			formatDate(
				coalesce(freshClock("05:00:00"), freshClock("06:00:00")),
				"%Y",
			),
			literal("2026"),
		),
	},
	{
		clock: "numeric condition",
		draws: 23,
		filter: eq(ifExpr(random, term(early), term(late)), early),
	},
	{
		clock: "numeric condition in text",
		draws: 44,
		filter: eq(freshClock("05:00:00Z", random), early),
	},
	{
		clock: "two UTF-16 units before the hour",
		draws: 44,
		filter: neq(
			datetimeCoerce(
				concat(
					text("2026-01-15🙂"),
					ifExpr(random, text("05:00:00Z"), text("06:00:00Z")),
				),
			),
			early,
		),
	},
	{
		clock: "if skips a malformed date",
		draws: 23,
		filter: eq(ifExpr(random, term(early), badDate), early),
	},
];

// A conditional call holds a Date. Its typed-text print unpacks it through
// coalesce. The number of offset reads depends on the reader's zone.
function conditionalClock(selected: Expression, fallback: Expression) {
	return gt(
		{
			kind: "call",
			fn: "cond",
			args: [term(literal(1)), selected, fallback],
		},
		epoch,
	);
}
export const typedClockFilter = conditionalClock(
	ifExpr(random, now(), now()),
	now(),
);

// A day beside a timestamp leaves the call untyped in a device list test.
// The selected Date reaches substr directly, which reads only its ISO day.
export const mixedDrawClockFilter = conditionalClock(
	ifExpr(random, now(), now()),
	today(),
);
export const mixedStableClockFilter = conditionalClock(now(), today());

export const failingInstantFilters = [
	{
		clock:
			"a comparison formats the typed fallback during the outer eager pass",
		invalidText: "pending",
		draws: 0,
		filter: eq(coalesce(term(early), passThrough(pending)), early),
	},
	{
		clock: "a pass-through call still evaluates a failing date in its fallback",
		invalidText: "nope",
		draws: 0,
		filter: eq(
			formatDate(coalesce(term(early), passThrough(badDate)), "%Y"),
			literal("2026"),
		),
	},
	{
		clock: "the selected text must be a date for format-date",
		invalidText: "pending",
		draws: 0,
		filter: eq(
			formatDate(coalesce(pending, term(early)), "%Y"),
			literal("2026"),
		),
	},
	{
		clock: "format-date cannot skip a failing date call inside its fallback",
		invalidText: "nope",
		draws: 0,
		filter: eq(
			formatDate(coalesce(term(early), badDate), "%Y"),
			literal("2026"),
		),
	},
	{
		clock: "stable first date",
		invalidText: "nope",
		draws: 0,
		filter: eq(coalesce(term(epoch), badDate), epoch),
	},
	{
		clock: "fresh first date",
		invalidText: "nope",
		draws: 3,
		filter: eq(coalesce(midnight, badDate), epoch),
	},
];

/** Every filter the instant proof emits, including the inputs whose
 * evaluation must fail on the device after the app passes validation. */
export const instantProofFilters = {
	draws: [
		...instantDrawFilters,
		...instantBranchFilters,
		{
			clock: "local without offset",
			draws: 6,
			filter: eq(formatDate(freshClock("05:00:00"), "%Y"), literal("2026")),
		},
		{
			clock: "local with offset",
			draws: 118,
			filter: eq(
				formatDate(freshClock("06:00:00+01:00"), "%Y"),
				literal("2026"),
			),
		},
	],
	failingFallbacks: failingInstantFilters,
	passedClocks: passedClockFilters,
	single: {
		stableFraction,
		freshFraction,
		typedClock: typedClockFilter,
		mixedDrawClock: mixedDrawClockFilter,
		mixedStableClock: mixedStableClockFilter,
		eagerClock: eagerClockFilter(0.25),
		repeatedHour: eq(
			formatDate(
				ifExpr(
					lt(random, literal(1)),
					now(),
					term(datetimeLiteral("2026-11-01T05:30:00Z")),
				),
				"%H:%M %Z",
			),
			literal("01:30 -04"),
		),
		invalidFirstOffset: eq(
			formatDate(
				ifExpr(
					eq(random, literal(0.5)),
					passThrough(term(early), term(literal(-1))),
					ifExpr(eq(random, literal(0.25)), pending, term(early)),
				),
				"%H:%M %Z",
			),
			literal("05:00 Z"),
		),
		historicalMidnight: eq(
			datetimeCoerce(dateCoerce(term(datetimeLiteral("1500-12-25T05:00:00Z")))),
			datetimeLiteral("1500-12-25T00:00:00Z"),
		),
		historicalDayNumber: eq(
			coalesce(
				datetimeCoerce(term(literal(-171296))),
				term(datetimeLiteral("2000-01-01T00:00:00Z")),
			),
			datetimeLiteral("1500-12-25T00:00:00Z"),
		),
		mixed: eq(mixedClock(0.5), datetimeLiteral("2026-01-15T05:30:00Z")),
	},
};

export function instantFilterDoc(filter: Expression) {
	return buildDoc({
		caseTypes: [{ name: "visit", properties: [] }],
		modules: [
			{
				name: "Visits",
				caseType: "visit",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					filter,
				},
				forms: [
					{
						name: "Check",
						type: "followup",
						fields: [
							f({ kind: "text", id: "remark", label: proseText("Remark") }),
						],
					},
				],
			},
		],
	});
}
