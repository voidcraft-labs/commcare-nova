import {
	concat,
	datetimeCoerce,
	datetimeLiteral,
	eq,
	ifExpr,
	literal,
	lt,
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
