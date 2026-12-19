import {
	type AliasableExpression,
	type Kysely,
	type RawBuilder,
	sql,
	type Transaction,
} from "kysely";
import type { Database } from "../sql/database";
import { withStatementCtes } from "../sql/statementDb";
import {
	presentSearchResultText,
	type SearchSortCell,
	type SearchSortColumn,
	type SearchSortValues,
} from "../store";

export interface ProjectedColumn {
	readonly value: AliasableExpression<unknown>;
	readonly failed?: RawBuilder<boolean>;
	/** With a dictionary, value is a JSONB cell. This reads its worker
	 * text without consulting the case or evaluating the calculation again. */
	readonly unpack?: (cell: RawBuilder<unknown>) => RawBuilder<string>;
	readonly displayPacked?: true;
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
	return async (
		entries: Iterable<Entry>,
		key: RawBuilder<unknown>,
		dictionary?: (slot: number, json: string) => RawBuilder<unknown>,
	) => {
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
			const source = dictionary
				? dictionary(slot, serialize())
				: sql`${serialize()}::jsonb`;
			return sql`(${source} -> ${key})`;
		}
		await spill();
		return sql`(select cell from ${table} where slot = ${slot} and id = ${key})`;
	};
}

/** Reassemble distinct cells before using the normal sort terms. A plain string
 * becomes one piece, and numeric pieces refer to shared text by index.
 * No worker-controlled text is interpreted as a delimiter or a reference. */
export async function prepareSearchSort(
	tx: Transaction<Database>,
	values: SearchSortValues,
	statement: Kysely<Database>,
) {
	const bind = searchSortBindings(tx);
	const projected = new Map<string, ProjectedColumn>();
	// The distinct sort values and the displayed page read the same
	// dictionary. Bind it once, within the statement's inline budget.
	let creator = statement;
	function dictionary(slot: number, json: string) {
		const name = `nova_sort_dictionary_${slot}`;
		creator = withStatementCtes(
			creator,
			creator.with(
				(cte) => cte(name).materialized(),
				() => sql`(select ${json}::jsonb as entries)`,
			),
		);
		return sql`(select entries from ${sql.id(name)})`;
	}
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
					dictionary,
				)
			: undefined;
		const unpack = shared
			? (token: RawBuilder<unknown>) => sql<string>`(
					select string_agg(
						case when jsonb_typeof(piece) = 'number'
							then ${shared} #>> '{}'
							else piece #>> '{}' end,
						'' order by ordinal)
					from jsonb_array_elements('[]'::jsonb || nullif(${token}, 'null'::jsonb))
						with ordinality as pieces(piece, ordinal)
				)`
			: undefined;
		const value = unpack ? cell : sql<string>`${cell} #>> '{}'`;
		const failed = failures.length
			? sql<boolean>`${await bind(failures, sql`c.case_id`)} is not null`
			: undefined;
		if (unpack && first.deferDisplay) {
			first.deferDisplay((cell) => {
				if (!Array.isArray(cell)) return typeof cell === "string" ? cell : null;
				return cell
					.map((part) => (typeof part === "number" ? pieces[part].body : part))
					.join("");
			});
			projected.set(uuid, { value, failed, unpack, displayPacked: true });
		} else projected.set(uuid, { value, failed, unpack });
	}
	return { creator, projected };
}
