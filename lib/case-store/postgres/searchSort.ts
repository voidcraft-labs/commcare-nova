import { type RawBuilder, sql, type Transaction } from "kysely";
import type { Database } from "../sql/database";
import {
	presentSearchResultText,
	type SearchSortCell,
	type SearchSortColumn,
	type SearchSortValues,
} from "../store";

interface ProjectedColumn {
	readonly value: RawBuilder<string>;
	readonly failed?: RawBuilder<boolean>;
}
export type SearchSortProjection = ReadonlyMap<string, ProjectedColumn>;

/** Core can cut a UTF-16 pair in half. Only the first low and last high
 * surrogate of a shared value can pair with a neighboring piece. Move
 * those two units into the surrounding literals before replacing any
 * remaining lone units for Postgres, keeping the shared body stored once. */
function splitShared(text: string) {
	const first = text.charCodeAt(0);
	const last = text.charCodeAt(text.length - 1);
	const start = first >= 0xdc00 && first <= 0xdfff ? 1 : 0;
	const end = last >= 0xd800 && last <= 0xdbff ? text.length - 1 : text.length;
	return {
		leading: text.slice(0, start),
		body: presentSearchResultText(text.slice(start, end)),
		trailing: text.slice(end),
	};
}

type SharedPiece = ReturnType<typeof splitShared>;
type Entry = readonly [id: string, value: SearchSortCell];

function presentableSortText(
	cell: SearchSortCell,
	pieces: readonly SharedPiece[],
): SearchSortCell {
	if (typeof cell === "string") return presentSearchResultText(cell);
	const parts: (string | number)[] = [];
	let literal = "";
	for (const part of cell) {
		if (typeof part === "string") {
			literal += part;
			continue;
		}
		const piece = pieces[part];
		literal += piece.leading;
		if (piece.body) {
			if (literal) parts.push(presentSearchResultText(literal));
			parts.push(part);
			literal = "";
		}
		literal += piece.trailing;
	}
	if (!parts.length) return presentSearchResultText(literal);
	if (literal) parts.push(presentSearchResultText(literal));
	return parts;
}

function* projectedCells(
	first: SearchSortColumn,
	pieces: SharedPiece[],
	failures: Entry[],
): Generator<Entry> {
	let batch: SearchSortColumn | undefined = first;
	while (batch) {
		while (pieces.length < batch.shared.length)
			pieces.push(splitShared(batch.shared[pieces.length]));
		for (const id of batch.failedIds ?? []) failures.push([id, "failed"]);
		for (const [id, cell] of Object.entries(batch.cells))
			yield [id, presentableSortText(cell, pieces)];
		batch = batch.next?.();
	}
}

/** The ordinary page binds all its maps inline. A row-dependent transformation
 * can produce a different copy of the roster for every eligible case. Stream
 * those maps in bounded writes, keeping a single oversized cell intact.
 * Every lookup still reads the same case ID in the same Search transaction.
 * App Test can run several queries in one transaction, so only this read
 * names this table. It cannot shadow a test or application relation. */
const BATCH_BYTES = 512 * 1024;
function searchSortBindings(tx: Transaction<Database>) {
	let table: RawBuilder<unknown> | undefined;
	let nextSlot = 0;
	let inlineBytes = BATCH_BYTES;
	return async (entries: Iterable<Entry>, key: RawBuilder<unknown>) => {
		const slot = nextSlot++;
		let spilled = false;
		let bytes = 2;
		let parts: string[] = [];
		const serialize = () => `{${parts.join(",")}}`;
		const spill = async () => {
			if (!table) {
				const name = `nova_sort_${crypto.randomUUID()}`;
				await sql`create temp table ${sql.id(name)} (
					slot integer, id text, cell jsonb not null, primary key (slot, id)
				) on commit drop`.execute(tx);
				table = sql.id("pg_temp", name);
			}
			await sql`insert into ${table} (slot, id, cell)
				select ${slot}, key, value from jsonb_each(${serialize()}::jsonb)`.execute(
				tx,
			);
			spilled = true;
			parts = [];
			bytes = 2;
		};
		for (const [id, value] of entries) {
			const pair = `${JSON.stringify(id)}:${JSON.stringify(value)}`;
			const size = Buffer.byteLength(pair);
			if (parts.length && bytes + 1 + size > BATCH_BYTES) await spill();
			bytes += size + (parts.length ? 1 : 0);
			parts.push(pair);
		}
		if (!spilled && bytes <= inlineBytes) {
			inlineBytes -= bytes;
			return sql`(${serialize()}::jsonb -> ${key})`;
		}
		await spill();
		return sql`(select cell from ${table} where slot = ${slot} and id = ${key})`;
	};
}

/** Reassemble each cell before using the normal sort terms. A plain string
 * becomes one piece, and numeric pieces refer to shared text by index.
 * No worker-controlled text is interpreted as a delimiter or a reference. */
export async function prepareSearchSort(
	tx: Transaction<Database>,
	values: SearchSortValues,
): Promise<SearchSortProjection> {
	const bind = searchSortBindings(tx);
	const projected = new Map<string, ProjectedColumn>();
	for (const [uuid, first] of values) {
		const pieces: SharedPiece[] = [];
		const failures: Entry[] = [];
		const cell = await bind(
			projectedCells(first, pieces, failures),
			sql`c.case_id`,
		);
		const shared = pieces.length
			? await bind(
					pieces.map(({ body }, i): Entry => [String(i), body]),
					sql`(piece #>> '{}')`,
				)
			: undefined;
		const value = shared
			? sql<string>`(
					select string_agg(
						case when jsonb_typeof(piece) = 'number'
							then ${shared} #>> '{}'
							else piece #>> '{}' end,
						'' order by ordinal)
					from jsonb_array_elements('[]'::jsonb || ${cell})
						with ordinality as pieces(piece, ordinal)
				)`
			: sql<string>`${cell} #>> '{}'`;
		const failed = failures.length
			? sql<boolean>`${await bind(failures, sql`c.case_id`)} is not null`
			: undefined;
		projected.set(uuid, { value, failed });
	}
	return projected;
}
