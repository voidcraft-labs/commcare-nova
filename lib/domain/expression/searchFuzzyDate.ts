import { hqAsciiDecimalDigits, hqDecimalCharacters } from "./hqDecimalText";

// CPython's %Y uses Unicode decimal digits. %m uses ASCII and %d accepts
// Unicode only after an ASCII 1 or 2. Keep these distinctions for permutations.
const digit = `[0-9${hqDecimalCharacters}]`;
export const SEARCH_DATE_TEXT_PATTERN = `^(${digit}{4})-(1[0-2]|0[1-9]|[1-9])-(3[01]|[12]${digit}|0[1-9]|[1-9]| [1-9])$`;
const searchDateText = new RegExp(SEARCH_DATE_TEXT_PATTERN, "u");

/**
 * Generate CCHQ's 16 digit-permutation variants from a
 * `YYYY-MM-DD` string (year-decade reversals + month-string
 * reversals + day-string reversals), filtered to structurally
 * valid dates. JS's `Date.parse` is too permissive for parity
 * (accepts `2026-13-01`); the regex + range check matches CCHQ's
 * `datetime.strptime(value, '%Y-%m-%d')` strictness.
 */
export function generateDatePermutations(value: string): string[] {
	const match = searchDateText.exec(value);
	if (match === null || match[0] !== value) {
		return [];
	}
	const [, year, month, day] = match;
	if (!isValidDate(year, month, day)) {
		return [];
	}

	// `reverse_decade` swaps the third and fourth year digits
	// (`2026` → `2062`); `reverse_month` / `reverse_day` reverse
	// two-digit strings (`12` → `21`).
	const [first, second, third, fourth] = year;
	const reverseDecade = `${first}${second}${fourth}${third}`;
	const reverseMonth = [...month].reverse().join("");
	const reverseDay = [...day].reverse().join("");

	// CCHQ's literal 16-variant list. CCHQ's `boost_first=True` is
	// an ES relevance signal; Postgres's `IN` returns a flat
	// boolean, so list order is immaterial to the row set.
	const candidates = [
		value,
		`${year}-${day}-${month}`,
		`${year}-${reverseMonth}-${day}`,
		`${year}-${day}-${reverseMonth}`,
		`${year}-${month}-${reverseDay}`,
		`${year}-${reverseDay}-${month}`,
		`${year}-${reverseMonth}-${reverseDay}`,
		`${year}-${reverseDay}-${reverseMonth}`,
		`${reverseDecade}-${month}-${day}`,
		`${reverseDecade}-${day}-${month}`,
		`${reverseDecade}-${reverseMonth}-${day}`,
		`${reverseDecade}-${day}-${reverseMonth}`,
		`${reverseDecade}-${month}-${reverseDay}`,
		`${reverseDecade}-${reverseDay}-${month}`,
		`${reverseDecade}-${reverseMonth}-${reverseDay}`,
		`${reverseDecade}-${reverseDay}-${reverseMonth}`,
	];

	// CCHQ filters via `[p for p in permutations if
	// validate_date(p)]`; same filter here. The `Set` deduplicates
	// the variants that collapse to the same string (e.g.
	// `2026-11-11`'s many self-equal swaps).
	return Array.from(
		new Set(
			candidates.filter((p) => {
				const m = searchDateText.exec(p);
				return m !== null && isValidDate(m[1], m[2], m[3]);
			}),
		),
	);
}

/**
 * Calendar-day validation: month 1-12, day 1-(month length with
 * Gregorian leap-year). Mirrors CCHQ's
 * `datetime.strptime(s, '%Y-%m-%d')` strictness.
 */
function isValidDate(year: string, month: string, day: string): boolean {
	const y = Number(hqAsciiDecimalDigits(year));
	const m = Number(month);
	const d = Number(hqAsciiDecimalDigits(day));
	// Python's `datetime.strptime(..., "%Y-%m-%d")` admits years 1–9999.
	// The four-digit regex alone would otherwise let year 0000 diverge from
	// both HQ and the dynamic SQL guard above.
	if (y < 1 || y > 9999 || m < 1 || m > 12 || d < 1) return false;
	const isLeap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
	const monthLengths = [
		31,
		isLeap ? 29 : 28,
		31,
		30,
		31,
		30,
		31,
		31,
		30,
		31,
		30,
		31,
	];
	return d <= monthLengths[m - 1];
}
