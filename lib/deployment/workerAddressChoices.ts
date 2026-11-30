import "server-only";
import type { DatabaseSync } from "node:sqlite";
import {
	compareOptionValue,
	webOptionIndex,
} from "@/lib/commcare/lookup/searchAddressChoices";
import {
	orderedWorkerEntries,
	type PositionedChoiceRow,
} from "./workerChoiceOrder";

type Option = { group: string; value: string; label: string; sort: string };
type OptionAt = { position: number; ordinal: number; key: Option };
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Read the actual widget twice, first in dictionary-key order and then in
 * label order. Only ordinals, reachability and a mismatch bit go to SQLite.
 * Even a large managed table never copies its text to scratch storage. */
export async function verifyAddressChoicePositions(
	db: DatabaseSync,
	ordered: AsyncIterable<PositionedChoiceRow>,
	read: (
		item: PositionedChoiceRow,
		ordinal: number,
	) => Promise<Option | undefined>,
	reopen: (position: number) => Promise<PositionedChoiceRow>,
	onIssue: (position: number) => void,
) {
	db.exec(
		"CREATE TEMP TABLE address_rows(pos INTEGER PRIMARY KEY, ordinal INTEGER, mismatch INTEGER)",
	);
	const add = db.prepare(
		"INSERT INTO address_rows(pos, ordinal) VALUES (?, ?)",
	);
	const rank = db.prepare("SELECT ordinal FROM address_rows WHERE pos=?");
	const winner = db.prepare("UPDATE address_rows SET mismatch=? WHERE pos=?");
	try {
		let ordinal = 0;
		// One ordinary list with keys 0 through N is correct for every label,
		// independent of sorting or duplicate source rows. Prove it in the
		// first sequential read. Sparse high keys consume one small block.
		const blocks = new Map<number, Uint32Array>();
		let firstGroup: string | undefined;
		let denseCandidate = true;
		let distinctCodes = 0,
			greatest = -1;
		for await (const item of ordered) {
			ordinal++;
			const option = await read(item, ordinal);
			if (!option || option.value === "__proto__") continue;
			add.run(item.position, ordinal);
			if (!denseCandidate) continue;
			firstGroup ??= option.group;
			const index = webOptionIndex(option.value);
			if (
				option.group !== firstGroup ||
				index === undefined ||
				index > 16_777_215
			) {
				denseCandidate = false;
				blocks.clear();
				continue;
			}
			const blockNumber = index >>> 10;
			const block = blocks.get(blockNumber) ?? new Uint32Array(32);
			const word = (index >>> 5) & 31;
			const bit = 1 << (index & 31);
			if (!(block[word] & bit)) {
				blocks.set(blockNumber, block);
				block[word] |= bit;
				distinctCodes++;
				greatest = Math.max(greatest, index);
			}
		}
		if (denseCandidate && distinctCodes === greatest + 1) return;
		const at = async (
			position: number,
			ordinal: number,
		): Promise<OptionAt | undefined> => {
			const key = await read(await reopen(position), ordinal);
			return key && key.value !== "__proto__"
				? { key, position, ordinal }
				: undefined;
		};
		const get = async (position: number) => {
			const item = await at(position, Number(rank.get(position)?.ordinal));
			if (!item)
				throw new Error(
					"The worker’s address choices changed during verification.",
				);
			return item;
		};
		async function* scan(winners: boolean) {
			const query = winners
				? "SELECT pos,ordinal FROM address_rows WHERE mismatch IS NOT NULL"
				: "SELECT pos,ordinal FROM address_rows";
			for (const row of db.prepare(query).iterate()) {
				const item = await at(Number(row.pos), Number(row.ordinal));
				if (item) yield item;
			}
		}
		const size = ({ key }: OptionAt) =>
			(key.group.length +
				key.value.length +
				key.label.length +
				key.sort.length) *
			2;
		const compareValue = (a: Option, b: Option) =>
			cmp(a.group, b.group) || compareOptionValue(a.value, b.value);
		let positionInList = 0;
		let last: OptionAt | undefined;
		let hasMismatch = false;
		const record = (item: OptionAt) => {
			const mismatch = item.key.value !== String(positionInList++);
			if (item.key.value === "-1") onIssue(item.position);
			winner.run(Number(mismatch), item.position);
			hasMismatch ||= mismatch;
		};
		for await (const item of orderedWorkerEntries(
			db,
			scan(false),
			get,
			compareValue,
			size,
		)) {
			if (last && compareValue(last.key, item.key) === 0) {
				if (
					last.key.sort > item.key.sort ||
					(last.key.sort === item.key.sort && last.ordinal > item.ordinal)
				)
					continue;
			} else if (last) {
				record(last);
				if (last.key.group !== item.key.group) positionInList = 0;
			}
			last = item;
		}
		if (last) record(last);
		if (!hasMismatch) return;
		const compareLabel = (a: Option, b: Option) =>
			cmp(a.group, b.group) || cmp(a.label.trim(), b.label.trim());
		const wrong = db.prepare("SELECT mismatch FROM address_rows WHERE pos=?");
		const unique = (item: OptionAt, n: number) => {
			if (
				n === 1 &&
				item.key.label.trim() &&
				wrong.get(item.position)?.mismatch
			)
				onIssue(item.position);
		};
		last = undefined;
		let n = 0;
		for await (const item of orderedWorkerEntries(
			db,
			scan(true),
			get,
			compareLabel,
			size,
		)) {
			if (last && compareLabel(last.key, item.key) !== 0) {
				unique(last, n);
				n = 0;
			}
			last = item;
			n++;
		}
		if (last) unique(last, n);
	} finally {
		db.exec("DROP TABLE address_rows");
	}
}
