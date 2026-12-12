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
} from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";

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
const passThrough = (value: Expression): Expression => ({
	kind: "call",
	fn: "sleep",
	args: [term(literal(0)), value],
});

/** Each printed coalesce first evaluates every argument, then reads
 * through the first nonblank argument again. A typed day prints a
 * coalesce of its own inside format-date. */
export const instantBranchFilters = [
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
export const typedClockFilter = gt(
	{
		kind: "call",
		fn: "cond",
		args: [term(literal(1)), ifExpr(random, now(), now()), now()],
	},
	epoch,
);

export const failingInstantFilters = [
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
