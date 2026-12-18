/**
 * Each use of an instant's text is a separate evaluation. A shared term
 * keeps the plan small, never the value: a second use draws again. The
 * operations below build expressions in the two readers, including the
 * short-circuit tests that decide which fields a reader reaches.
 */
export interface InstantFields<T> {
	num(value: number): T;
	str(value: string): T;
	add(a: T, b: T): T;
	sub(a: T, b: T): T;
	mul(a: T, b: T): T;
	div(a: T, b: T): T;
	mod(a: T, b: T): T;
	floor(value: T): T;
	round(value: T): T;
	number(value: T): T;
	text(value: T): T;
	flag(condition: T): T;
	eq(a: T, b: T): T;
	ne(a: T, b: T): T;
	lt(a: T, b: T): T;
	lte(a: T, b: T): T;
	gt(a: T, b: T): T;
	gte(a: T, b: T): T;
	and(a: T, b: T): T;
	or(a: T, b: T): T;
	choose(condition: T, yes: T, no: T): T;
	join(...values: T[]): T;
	length(value: T): T;
	piece(value: T, start: number, end?: number): T;
	tail(value: T, start: T): T;
	translate(value: T, from: string, to: string): T;
	contains(value: T, mark: string): T;
	starts(value: T, mark: string): T;
	before(value: T, mark: string): T;
	after(value: T, mark: string): T;
	clock(value: T, part: "hour" | "minute" | "zone"): T;
}

/** The guard and the branch it selects each evaluate the source. */
export function blankInstantGuard<T>(
	p: InstantFields<T>,
	value: T,
	text: T,
): T {
	return p.choose(p.eq(value, p.str("")), p.str(""), text);
}

export function textOrMidnight<T>(
	p: InstantFields<T>,
	value: T,
	suffix: string,
	lengthSource: T = value,
): T {
	return p.choose(
		p.eq(p.length(lengthSource), p.num(10)),
		p.join(value, p.str(suffix)),
		value,
	);
}

/** Zone-free microseconds. A March-based year puts the leap day last.
 * Keep the binary64 operations in order, including above 2^53. */
export function instantFieldMicros<T>(p: InstantFields<T>, text: T): T {
	const { add, sub, mul, div, mod, num, floor, choose, str, piece, number } = p;
	const field = (start: number, end: number) => number(piece(text, start, end));
	const year = field(0, 4);
	const month = field(5, 7);
	const y = sub(year, p.flag(p.lte(month, num(2))));
	const era = floor(div(y, num(400)));
	const yearOfEra = sub(y, mul(era, num(400)));
	const dayOfYear = sub(
		add(
			floor(
				div(
					add(mul(num(153), mod(add(month, num(9)), num(12))), num(2)),
					num(5),
				),
			),
			field(8, 10),
		),
		num(1),
	);
	const dayOfEra = add(
		sub(
			add(mul(yearOfEra, num(365)), floor(div(yearOfEra, num(4)))),
			floor(div(yearOfEra, num(100))),
		),
		dayOfYear,
	);
	const days = sub(add(mul(era, num(146097)), dayOfEra), num(719468));
	const tail = piece(text, 19);
	const marked = p.translate(tail, "Zz+-", "||||");
	const offset = choose(p.contains(marked, "|"), p.after(marked, "|"), str(""));
	const length = p.length(offset);
	const offsetSeconds = choose(
		p.eq(offset, str("")),
		num(0),
		mul(
			choose(p.contains(tail, "-"), num(-1), num(1)),
			add(
				mul(number(piece(offset, 0, 2)), num(3600)),
				choose(
					p.gt(length, num(2)),
					mul(number(p.tail(offset, sub(length, num(2)))), num(60)),
					num(0),
				),
			),
		),
	);
	const seconds = sub(
		add(
			add(
				add(mul(days, num(86400)), mul(field(11, 13), num(3600))),
				mul(field(14, 16), num(60)),
			),
			field(17, 19),
		),
		offsetSeconds,
	);
	const fraction = choose(
		p.starts(tail, "."),
		p.round(
			mul(
				number(p.join(str("0"), p.before(p.join(marked, str("|")), "|"))),
				num(1_000_000),
			),
		),
		num(0),
	);
	return add(mul(seconds, num(1_000_000)), fraction);
}

/** The written offset uses the positions in the device expression, even
 * for text a form supplied. Keep the original seconds until the reader
 * parses them. A fresh source must run again at each use of a field. */
export function writtenClockFields<T>(
	p: Omit<InstantFields<T>, "clock">,
	text: T,
	hold: (field: T) => T = (field) => field,
) {
	const { add, sub, mul, num, str, number, join, choose, eq } = p;
	const piece = (start: number, end?: number) => p.piece(text, start, end);
	const zeroed = (value: T) => number(join(str("0"), value));
	const sign = (negative: T) => choose(negative, num(-1), num(1));
	const rest = hold(piece(16));
	const marked = hold(p.translate(rest, "Z+-", "|||"));
	const zoned = p.and(eq(piece(10, 11), str("T")), p.contains(marked, "|"));
	const digits = hold(p.after(marked, "|"));
	const writtenOffset = mul(
		sign(p.contains(rest, "-")),
		add(
			mul(zeroed(p.piece(digits, 0, 2)), num(60)),
			zeroed(p.piece(digits, 3, 5)),
		),
	);
	const utcMinute = sub(
		add(mul(number(piece(11, 13)), num(60)), number(piece(14, 16))),
		writtenOffset,
	);
	const clockTail = hold(p.before(marked, "|"));
	const seconds = choose(
		p.gte(p.length(clockTail), num(3)),
		p.piece(clockTail, 1, 3),
		str("00"),
	);
	const milliseconds = p.piece(join(p.piece(clockTail, 4), str("000")), 0, 3);
	return { zoned, utcMinute, seconds, milliseconds };
}

/** Text for a reader that shifts the clock into the worker's zone but keeps
 * the written day. See the derivation beside deviceInstantText in the wire
 * printer. The date may cross a month or year boundary in either direction. */
export function localInstantFields<T>(
	p: InstantFields<T>,
	text: T,
	value: T = text,
): { zoned: T; corrected: T } {
	const {
		add,
		sub,
		mul,
		div,
		mod,
		num,
		floor,
		choose,
		str,
		number,
		join,
		eq,
		gt,
	} = p;
	const piece = (start: number, end?: number) => p.piece(text, start, end);
	const zeroed = (value: T) => number(join(str("0"), value));
	const twoDigits = (value: T) => p.piece(add(num(100), value), 1);
	const sign = (negative: T) => choose(negative, num(-1), num(1));
	const { zoned, utcMinute, seconds, milliseconds } = writtenClockFields(
		p,
		text,
	);
	const deviceMinute = add(
		mul(number(p.clock(value, "hour")), num(60)),
		number(p.clock(value, "minute")),
	);
	const printedZone = p.clock(value, "zone");
	const printedOffset = mul(
		sign(p.starts(printedZone, "-")),
		mul(zeroed(p.translate(p.piece(printedZone, 1, 3), ":", "")), num(60)),
	);
	const days = p.round(
		div(add(sub(printedOffset, deviceMinute), utcMinute), num(1440)),
	);
	const offset = add(sub(deviceMinute, utcMinute), mul(days, num(1440)));
	const year = number(piece(0, 4));
	const month = number(piece(5, 7));
	const target = add(number(piece(8, 10)), days);
	const leap = (y: T) =>
		p.or(
			p.and(eq(mod(y, num(4)), num(0)), p.ne(mod(y, num(100)), num(0))),
			eq(mod(y, num(400)), num(0)),
		);
	const daysIn = (m: T, y: T) =>
		choose(
			eq(m, num(2)),
			add(num(28), p.flag(leap(y))),
			add(num(30), mod(add(m, floor(div(m, num(8)))), num(2))),
		);
	const yearText = (y: T) =>
		choose(gt(y, num(9999)), p.text(y), p.piece(add(num(10000), y), 1));
	const firstMonth = eq(month, num(1));
	const lastMonth = eq(month, num(12));
	const previousMonth = choose(firstMonth, num(12), sub(month, num(1)));
	const previousYear = choose(firstMonth, sub(year, num(1)), year);
	const monthDays = daysIn(month, year);
	const date = choose(
		p.lt(target, num(1)),
		join(
			yearText(previousYear),
			str("-"),
			twoDigits(previousMonth),
			str("-"),
			twoDigits(add(daysIn(previousMonth, previousYear), target)),
		),
		choose(
			gt(target, monthDays),
			join(
				yearText(choose(lastMonth, add(year, num(1)), year)),
				str("-"),
				twoDigits(choose(lastMonth, num(1), add(month, num(1)))),
				str("-"),
				twoDigits(sub(target, monthDays)),
			),
			join(piece(0, 8), twoDigits(target)),
		),
	);
	// The consumer chooses between corrected text and the original value.
	// In the latter arm a Date is still a Date, including its exact instant.
	return {
		zoned,
		corrected: join(
			date,
			str("T"),
			twoDigits(floor(div(deviceMinute, num(60)))),
			str(":"),
			twoDigits(mod(deviceMinute, num(60))),
			str(":"),
			seconds,
			str("."),
			milliseconds,
			str("5+00:"),
			offset,
		),
	};
}
