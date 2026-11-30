import type {
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import type { FixtureAtomBytes } from "./streamFixture";

/** HQ's ItemListsProvider serializes literal line breaks in element text.
 * XML parsers normalize them on receipt. Attributes use character references. */
export function hqFixtureElementText(text: string): string {
	return text.replace(/\r\n?/g, "\n");
}

/** Preserve the inventory and workbook spelling. Only the worker's copy sees
 * XML line ends, including each occurrence of a repeated field. */
export function hqWorkerRow(
	table: Pick<LookupTableDefinition, "columns">,
	row: LookupFixtureRow,
): LookupFixtureRow {
	let values = row.values;
	let occurrences = row.occurrences;
	for (const { id } of table.columns) {
		const value = values[id];
		if (typeof value === "string" && value.includes("\r")) {
			if (values === row.values) values = { ...values };
			values[id] = hqFixtureElementText(value);
		}
		const items = occurrences?.[id];
		if (items?.some((item) => item.text.includes("\r"))) {
			if (occurrences === row.occurrences) occurrences = { ...occurrences };
			if (occurrences)
				occurrences[id] = items.map((item) => ({
					...item,
					text: hqFixtureElementText(item.text),
				}));
		}
	}
	return values === row.values && occurrences === row.occurrences
		? row
		: { ...row, values, occurrences };
}

/** CR and LF are single-byte code points in UTF-8. A CR at the end of one
 * chunk still consumes the LF at the start of the next nonempty chunk. */
async function* hqElementBytes(source: AsyncIterable<Uint8Array>) {
	let endedWithCr = false;
	for await (const bytes of source) {
		if (!bytes.length) continue;
		const start = endedWithCr && bytes[0] === 10 ? 1 : 0;
		endedWithCr = bytes[bytes.length - 1] === 13;
		if (!bytes.includes(13)) {
			if (start < bytes.length) yield bytes.subarray(start);
			continue;
		}
		const out = new Uint8Array(bytes.length - start);
		let n = 0;
		for (let i = start; i < bytes.length; i++) {
			const b = bytes[i];
			out[n++] = b === 13 ? 10 : b;
			if (b === 13 && bytes[i + 1] === 10) i++;
		}
		if (n) yield out.subarray(0, n);
	}
}

export function hqWorkerValueReader(
	read: FixtureAtomBytes | undefined,
): FixtureAtomBytes | undefined {
	return (
		read &&
		((atom) => {
			const bytes = read(atom);
			return bytes &&
				(atom.slot.kind === "cell" || atom.slot.kind === "occurrence")
				? hqElementBytes(bytes)
				: bytes;
		})
	);
}
