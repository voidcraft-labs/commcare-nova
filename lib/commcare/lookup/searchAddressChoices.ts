/** The Web Apps Search screen builds a JS dictionary from Core's sorted choices.
 * A repeated key takes its last label. The address picker assigns the zero-based
 * position of a unique matching label as the option value, or "-1" on a miss. */
export interface AddressChoiceRow {
	readonly value: string;
	readonly label: string;
	readonly sort: string;
	readonly position: number;
	readonly ordinal: number;
}

export const ANDROID_SPINNER_DUPLICATE_MESSAGE =
	"Android cannot reopen this Search picker after a worker chooses a saved value shared by two visible rows. You can give the rows different values or filter them so only one is offered at a time.";

export const ADDRESS_CHOICE_POSITION_MESSAGE =
	"Web Apps can fill a different answer or clear this Search field when a worker picks an address. Each uniquely matching label needs its displayed position as its saved value, starting at 0. A saved value of -1 can be selected when the address has no match.";

export function webOptionIndex(key: string): number | undefined {
	const n = Number(key);
	return Number.isInteger(n) && n >= 0 && n < 0xffffffff && String(n) === key
		? n
		: undefined;
}

export function compareOptionValue(left: string, right: string) {
	const a = webOptionIndex(left);
	const b = webOptionIndex(right);
	if (a !== undefined || b !== undefined)
		return (a ?? Infinity) - (b ?? Infinity);
	return left < right ? -1 : left > right ? 1 : 0;
}

export function addressPositionOffences(
	rows: readonly AddressChoiceRow[],
): number[] {
	const options = new Map<string, AddressChoiceRow>();
	for (const row of rows) {
		if (row.value === "__proto__") continue;
		const previous = options.get(row.value);
		if (
			!previous ||
			row.sort > previous.sort ||
			(row.sort === previous.sort && row.ordinal > previous.ordinal)
		)
			options.set(row.value, row);
	}
	const counts = new Map<string, number>();
	for (const { label } of options.values())
		counts.set(label.trim(), (counts.get(label.trim()) ?? 0) + 1);
	const ordered = [...options.values()].sort((a, b) =>
		compareOptionValue(a.value, b.value),
	);
	return ordered
		.filter(
			(row, i) =>
				row.value === "-1" ||
				(row.value !== String(i) &&
					row.label.trim() !== "" &&
					counts.get(row.label.trim()) === 1),
		)
		.map((row) => row.position);
}
