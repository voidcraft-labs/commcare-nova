/**
 * The writes one publish of a table through CommCare HQ's JSON resources
 * makes, decided from three facts and nothing else: the table Nova holds, the
 * destination ledger of what Nova last put there, and CommCare HQ's table as
 * read just before (`lib/commcare/hq/lookupJson.ts` is the carrier).
 *
 * Pure. Identity is the ledger's mapping of a Nova row UUID to the row id
 * CommCare HQ minted for it, never a value or a rank: two rows that look the
 * same are two rows, and a row whose values match a stranger's is not
 * adopted. A rank is only order.
 *
 * What it refuses to plan, and answers `review` for instead, is every state
 * where a write could overwrite something Nova did not put there or cannot
 * account for: a tag another table holds, a held table moved or recreated,
 * a table CommCare HQ restricts to some workers, a definition or a row
 * changed in CommCare HQ since the ledger, a row the ledger does not know,
 * and any change to the definition of a table already there. A definition
 * write replaces every field (`LookupTableResource.obj_update` rebuilds each
 * `TypeField`), which drops an index a person set in CommCare HQ, and the
 * resource never shows whether a field is indexed, so no read can tell
 * that it would not; and over rows that already reach workers, a run of
 * separate REST commits cannot keep the intermediate states usable.
 *
 * A plan sends nothing for a table already as Nova holds it. Otherwise its
 * operations go in this order, one request each: the table's create; the deletes of rows Nova removed; the full PUT of each
 * kept row whose values or rank changed; then the appends of new rows. Every
 * row gets a distinct integer rank in Nova's order, keeping the rank of the
 * longest run of kept rows already in order, and the ranks it chooses are
 * `RANK_STEP` apart where they fit, so a move or an insert rewrites the moved
 * or new row alone where its neighbours left room, and otherwise also the
 * kept rows after it, up to the first whose rank leaves room. `LookupTableItemResource.obj_create` gives an appended row the
 * table's largest rank plus one whatever it is sent; a create's `sortKey` is
 * the rank the plan wants, and the executor moves the row there with a PUT
 * where CommCare HQ chose another.
 */

import type {
	HqLookupJsonDefinition,
	HqLookupJsonRow,
} from "@/lib/commcare/hq/lookupJson";
import { lookupJsonRowDigest } from "@/lib/commcare/lookup/jsonRows";
import type { PagedLookupJsonRow } from "@/lib/commcare/lookup/pagedJsonRows";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";

/** The lowest and highest rank `LookupTableRow.sort_key`, a Postgres `integer`, holds. */
const RANK_FLOOR = 0;
const RANK_CEILING = 2_147_483_647;

/**
 * How far apart the plan puts the ranks it chooses, where they fit: a later
 * insert or move between two of them then takes a free rank and rewrites no
 * neighbour. 2^31 / 1024 leaves room for two million rows so spaced.
 */
export const RANK_STEP = 1024;

/** A row's content as the JSON resource carries it, without its rank. */
export type HqLookupJsonContent = Omit<HqLookupJsonRow, "sortKey">;

export { lookupJsonRowDigest };

/** The digest of a definition, as the ledger records it. */
export function lookupJsonDefinitionDigest(
	definition: HqLookupJsonDefinition,
): string {
	return canonicalJsonDigest({
		tag: definition.tag,
		fields: definition.fields,
		itemAttributes: definition.itemAttributes,
	});
}

/** One row of the table Nova holds, in Nova's order. */
export type LookupJsonLocalRow =
	| { readonly novaRowId: string; readonly content: HqLookupJsonContent }
	| PagedLookupJsonRow;

export function lookupJsonLocalRowDigest(row: LookupJsonLocalRow): string {
	return "contentDigest" in row
		? row.contentDigest
		: lookupJsonRowDigest(row.content);
}

type LookupJsonPlannedRow =
	| HqLookupJsonRow
	| (Omit<PagedLookupJsonRow, "novaRowId"> & { readonly sortKey: number });

function plannedRow(
	row: LookupJsonLocalRow,
	sortKey: number,
): LookupJsonPlannedRow {
	return "content" in row
		? { ...row.content, sortKey }
		: {
				contentDigest: row.contentDigest,
				readContent: row.readContent,
				sortKey,
			};
}

/** What the ledger recorded of one row after its last acknowledged write. */
export interface LookupJsonLedgerRow {
	readonly novaRowId: string;
	readonly remoteId: string;
	readonly sortKey: number;
	readonly digest: string;
}

/** HQ sorts rows by rank and, within a tie, the native UUID. */
export function lookupJsonRowComesBefore(
	first: { readonly sortKey: number; readonly id: string },
	second: { readonly sortKey: number; readonly id: string },
) {
	return (
		first.sortKey < second.sortKey ||
		(first.sortKey === second.sortKey && first.id < second.id)
	);
}

/** The destination ledger of one table on one project space. */
export interface LookupJsonLedger {
	readonly remoteTableId: string;
	readonly tag: string;
	readonly definitionDigest: string;
	readonly rows: readonly LookupJsonLedgerRow[];
}

/** CommCare HQ's table as read whole just before the plan. */
export interface LookupJsonRemote {
	readonly id: string;
	readonly tag: string;
	readonly isGlobal: boolean;
	readonly definitionDigest: string;
	/** Every row, each by its id, rank and content digest. */
	readonly rows: readonly {
		readonly id: string;
		readonly sortKey: number;
		readonly digest: string;
	}[];
}

export type LookupJsonOperation =
	| {
			readonly kind: "update-distribution";
			readonly remoteId: string;
			readonly tag: string;
			readonly beforeGlobal: boolean;
			readonly isGlobal: boolean;
	  }
	| {
			readonly kind: "update-retained-attributes";
			readonly remoteId: string;
			readonly beforeDigest: string;
			readonly definition: HqLookupJsonDefinition;
	  }
	| {
			readonly kind: "update-table";
			readonly remoteId: string;
			readonly beforeDigest: string;
			readonly definition: HqLookupJsonDefinition;
			readonly retireItemAttributes?: true;
			readonly activateFixture?: {
				readonly count: number;
				readonly digest: string;
			};
	  }
	| {
			readonly kind: "create-table";
			readonly definition: HqLookupJsonDefinition;
	  }
	| {
			readonly kind: "delete-row";
			readonly novaRowId: string;
			readonly remoteId: string;
			readonly before: { readonly sortKey: number; readonly digest: string };
	  }
	| {
			readonly kind: "update-row";
			readonly novaRowId: string;
			readonly remoteId: string;
			readonly row: LookupJsonPlannedRow;
			readonly before: { readonly sortKey: number; readonly digest: string };
	  }
	| {
			readonly kind: "create-row";
			readonly novaRowId: string;
			readonly row: LookupJsonPlannedRow;
	  };

export type LookupJsonReviewReason =
	/** CommCare HQ holds the tag under a table the ledger does not name. */
	| "tag-held-elsewhere"
	/** The ledger's table is gone from the tag, or another id holds it. */
	| "table-moved"
	/** CommCare HQ's table is restricted to some workers. */
	| "not-global"
	/** The definition changed in CommCare HQ since Nova's last write. */
	| "definition-changed"
	/** A row was added, removed, changed or moved in CommCare HQ since the ledger. */
	| "rows-changed"
	/** Nova's definition is no longer the one it put there. */
	| "schema-change"
	/** No integer rank is free where Nova's order puts a row. */
	| "no-rank-room";

export type LookupJsonPlan =
	| {
			readonly kind: "operations";
			/** Empty where CommCare HQ already holds the table as Nova does. */
			readonly operations: readonly LookupJsonOperation[];
	  }
	| { readonly kind: "review"; readonly reason: LookupJsonReviewReason };

function review(reason: LookupJsonReviewReason): LookupJsonPlan {
	return { kind: "review", reason };
}

/** Whether CommCare HQ's rows are exactly the ledger's, each at its recorded rank and content. */
export function remoteMatchesLedger(
	ledger: LookupJsonLedger,
	remote: LookupJsonRemote,
): boolean {
	if (ledger.rows.length !== remote.rows.length) return false;
	const recorded = new Map(ledger.rows.map((row) => [row.remoteId, row]));
	if (recorded.size !== ledger.rows.length) return false;
	const seen = new Set<string>();
	for (const row of remote.rows) {
		const held = recorded.get(row.id);
		if (
			held === undefined ||
			seen.has(row.id) ||
			held.sortKey !== row.sortKey ||
			held.digest !== row.digest
		)
			return false;
		seen.add(row.id);
	}
	return true;
}

/**
 * The positions of the longest run of `keys` already strictly increasing,
 * `null` entries skipped. Patience sorting; ties keep the earliest.
 */
function longestIncreasing(keys: readonly (number | null)[]): Set<number> {
	const tails: number[] = [];
	const previous = new Array<number>(keys.length).fill(-1);
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index];
		if (key === null) continue;
		let low = 0;
		let high = tails.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			const tail = keys[tails[middle] as number] as number;
			if (tail < key) low = middle + 1;
			else high = middle;
		}
		if (low > 0) previous[index] = tails[low - 1] as number;
		tails[low] = index;
	}
	const kept = new Set<number>();
	let at = tails.length === 0 ? -1 : (tails[tails.length - 1] as number);
	while (at !== -1) {
		kept.add(at);
		at = previous[at] as number;
	}
	return kept;
}

/**
 * `count` distinct ranks strictly between `lower` and `upper`, increasing.
 * After the last kept row (`upper` past CommCare HQ's integer) they go one
 * `RANK_STEP` past another where that fits, as appends; between two kept
 * rows they spread evenly, leaving room on both sides. Null where the gap
 * holds fewer integers than `count`.
 */
function ranksBetween(
	lower: number,
	upper: number,
	count: number,
): number[] | null {
	if (upper - lower - 1 < count) return null;
	const step =
		upper > RANK_CEILING && lower + RANK_STEP * count < upper
			? RANK_STEP
			: (upper - lower) / (count + 1);
	return Array.from({ length: count }, (_, offset) =>
		Math.floor(lower + step * (offset + 1)),
	);
}

/**
 * A distinct rank for every position, increasing in Nova's order. A kept row
 * of the longest in-order run keeps its rank, and every other row takes one
 * in the gap its neighbours leave (`ranksBetween`), so the next insert or
 * move there has room too. Where a gap has no integer free
 * for the rows it must hold, the kept rows after it give up their ranks one
 * by one, in Nova's order, until it does: the fewest rows that can make room
 * on that side are rewritten. Null only where even CommCare HQ's integer has
 * no room left after the last kept row before the gap.
 */
export function lookupJsonRanks(
	current: readonly (number | null)[],
): readonly number[] | null {
	const anchors = longestIncreasing(current);
	const ranks = new Array<number>(current.length);
	let index = 0;
	let lower = RANK_FLOOR - 1;
	while (index < current.length) {
		let next = index;
		while (next < current.length && !anchors.has(next)) next++;
		let gap: number[] | null = null;
		for (;;) {
			const upper =
				next < current.length ? (current[next] as number) : RANK_CEILING + 1;
			gap = ranksBetween(lower, upper, next - index);
			if (gap !== null || next === current.length) break;
			/* No room before this kept row: it joins the rows that move, and
			 * the gap reaches to the kept row after it. */
			next++;
			while (next < current.length && !anchors.has(next)) next++;
		}
		if (gap === null) return null;
		gap.forEach((rank, offset) => {
			ranks[index + offset] = rank;
		});
		if (next < current.length) {
			ranks[next] = current[next] as number;
			lower = current[next] as number;
		}
		index = next + 1;
	}
	return ranks;
}

function keepsOrder(before: readonly string[], after: readonly string[]) {
	let cursor = 0;
	for (const name of after) if (name === before[cursor]) cursor++;
	return cursor === before.length;
}

/** A staged addition keeps the relative order and identity of the old
 * declaration. The worker observation and affected readers decide whether
 * changing how much the fixture exposes is safe to activate. */
export function isAdditiveLookupJsonDefinition(
	before: HqLookupJsonDefinition,
	after: HqLookupJsonDefinition,
): boolean {
	const fields = new Map(
		after.fields.map(({ name, properties }) => [name, properties]),
	);
	return (
		before.tag === after.tag &&
		keepsOrder(
			before.fields.map(({ name }) => name),
			after.fields.map(({ name }) => name),
		) &&
		keepsOrder(before.itemAttributes, after.itemAttributes) &&
		before.fields.every(({ name, properties }) =>
			keepsOrder(properties, fields.get(name) ?? []),
		)
	);
}

/** The writes that make CommCare HQ's table the one Nova holds, or why none may be planned. */
/** The native metadata resource can change row attributes while keeping
 * every physical field declaration, including repeated names and indexes. */
/** Whether the fields the author indexed in Nova differ from the indexed
 * fields recorded for a table that keeps CommCare HQ's index. The JSON
 * resources cannot set an index, so such a table cannot go there as it is.
 * Names decide, as a multiset: a field removed or moved shifts the position
 * of every declaration after it without changing an index, and an indexed
 * field Nova no longer declares is a change to the field list, which the
 * definition check names on its own. */
export function retainedLookupIndexDiffers(
	declared: readonly { readonly name: string; readonly indexed?: boolean }[],
	recordedIndexedFields: readonly string[],
): boolean {
	const names = new Set(declared.map((field) => field.name));
	const inNova = declared
		.filter((field) => field.indexed)
		.map((field) => field.name)
		.sort();
	const inHq = recordedIndexedFields.filter((name) => names.has(name)).sort();
	return JSON.stringify(inNova) !== JSON.stringify(inHq);
}

export function maintainsLookupFieldDeclarations(
	before: HqLookupJsonDefinition,
	after: HqLookupJsonDefinition,
) {
	return (
		before.tag === after.tag &&
		canonicalJsonDigest(before.fields) === canonicalJsonDigest(after.fields)
	);
}

export function planLookupJsonPublish(input: {
	readonly definition: HqLookupJsonDefinition;
	readonly rows: readonly LookupJsonLocalRow[];
	readonly ledger: LookupJsonLedger | null;
	/** Null where no table holds the tag. */
	readonly remote: LookupJsonRemote | null;
	/** Observed at the held ID with the worker fixture's index state checked. */
	readonly verifiedPriorShape?: HqLookupJsonDefinition;
	/** The native definition and distribution stay in place for an adopted table. */
	readonly retainedGlobal?: boolean;
	/** An assignment workbook needs distinct compact ranks. Preserve the
	 * requested row order and address the same native row IDs. */
	readonly denseAssignmentRanks?: boolean;
}): LookupJsonPlan {
	const { definition, rows, ledger, remote, verifiedPriorShape } = input;
	const definitionDigest = lookupJsonDefinitionDigest(definition);
	const operations: LookupJsonOperation[] = [];
	if (new Set(rows.map((row) => row.novaRowId)).size !== rows.length)
		throw new Error("A lookup table's rows repeat a row id.");

	if (ledger === null) {
		if (remote !== null) return review("tag-held-elsewhere");
		if (input.retainedGlobal !== undefined) return review("table-moved");
		const ranks = lookupJsonRanks(rows.map(() => null));
		if (ranks === null) return review("no-rank-room");
		operations.push({ kind: "create-table", definition });
		rows.forEach((row, index) => {
			operations.push({
				kind: "create-row",
				novaRowId: row.novaRowId,
				row: plannedRow(row, ranks[index] as number),
			});
		});
		return { kind: "operations", operations };
	}

	if (
		remote === null ||
		remote.id !== ledger.remoteTableId ||
		remote.tag !== ledger.tag ||
		ledger.tag !== definition.tag
	)
		return review("table-moved");
	if (remote.isGlobal !== (input.retainedGlobal ?? true))
		return review("not-global");
	if (remote.definitionDigest !== ledger.definitionDigest)
		return review("definition-changed");
	if (!remoteMatchesLedger(ledger, remote)) return review("rows-changed");

	const held = new Map(ledger.rows.map((row) => [row.novaRowId, row]));
	const schemaChange = definitionDigest !== ledger.definitionDigest;
	if (
		schemaChange &&
		(!verifiedPriorShape ||
			(input.retainedGlobal !== undefined &&
				!maintainsLookupFieldDeclarations(verifiedPriorShape, definition)) ||
			lookupJsonDefinitionDigest(verifiedPriorShape) !==
				ledger.definitionDigest ||
			verifiedPriorShape.tag !== definition.tag)
	)
		return review("schema-change");

	const retainedAttributes = new Set(definition.itemAttributes);
	const bridgeAttributes = verifiedPriorShape?.itemAttributes.filter((name) =>
		retainedAttributes.has(name),
	);
	if (
		schemaChange &&
		verifiedPriorShape &&
		bridgeAttributes &&
		bridgeAttributes.length < verifiedPriorShape.itemAttributes.length
	) {
		// Native restores require every declared item attribute on each row.
		// Remove those declarations before any row loses its stored keys.
		return {
			kind: "operations",
			operations: [
				{
					kind:
						input.retainedGlobal === undefined
							? "update-table"
							: "update-retained-attributes",
					remoteId: ledger.remoteTableId,
					beforeDigest: ledger.definitionDigest,
					definition: {
						...verifiedPriorShape,
						itemAttributes: bridgeAttributes,
					},
					...(input.retainedGlobal === undefined && {
						retireItemAttributes: true,
					}),
				},
			],
		};
	}

	const local = new Set(rows.map((row) => row.novaRowId));
	for (const row of ledger.rows)
		if (!local.has(row.novaRowId))
			operations.push({
				kind: "delete-row",
				novaRowId: row.novaRowId,
				remoteId: row.remoteId,
				before: { sortKey: row.sortKey, digest: row.digest },
			});

	const recordedRows = rows.map((row) => held.get(row.novaRowId));
	const currentRanks = recordedRows.map((row) => row?.sortKey ?? null);
	const newRows = currentRanks.filter((rank) => rank === null).length;
	const keepNativeRanks = recordedRows.every((row, index) => {
		if (!row) return false;
		const previous = recordedRows[index - 1];
		return (
			!previous ||
			lookupJsonRowComesBefore(
				{ id: previous.remoteId, sortKey: previous.sortKey },
				{ id: row.remoteId, sortKey: row.sortKey },
			)
		);
	});
	let ranks = input.denseAssignmentRanks
		? rows.map((_, index) => index)
		: keepNativeRanks
			? (currentRanks as number[])
			: lookupJsonRanks(currentRanks);
	const needsAppendRoom =
		ranks !== null &&
		newRows > 0 &&
		currentRanks.some(
			(rank, index) =>
				rank !== null &&
				(ranks?.[index] ?? RANK_CEILING) > RANK_CEILING - newRows,
		);
	// HQ appends a row before Nova can place it. Compact the owned
	// retained rows first when that append would otherwise overflow.
	if (ranks === null || needsAppendRoom)
		ranks = lookupJsonRanks(currentRanks.map(() => null));
	if (ranks === null) return review("no-rank-room");
	const creates: LookupJsonOperation[] = [];
	rows.forEach((row, index) => {
		const sortKey = ranks[index] as number;
		const recorded = held.get(row.novaRowId);
		if (recorded === undefined) {
			creates.push({
				kind: "create-row",
				novaRowId: row.novaRowId,
				row: plannedRow(row, sortKey),
			});
			return;
		}
		if (
			recorded.sortKey === sortKey &&
			recorded.digest === lookupJsonLocalRowDigest(row)
		)
			return;
		operations.push({
			kind: "update-row",
			novaRowId: row.novaRowId,
			remoteId: recorded.remoteId,
			row: plannedRow(row, sortKey),
			before: { sortKey: recorded.sortKey, digest: recorded.digest },
		});
	});
	operations.push(...creates);
	if (schemaChange)
		operations.push({
			kind:
				input.retainedGlobal === undefined
					? "update-table"
					: "update-retained-attributes",
			remoteId: ledger.remoteTableId,
			beforeDigest: ledger.definitionDigest,
			definition,
		});
	return { kind: "operations", operations };
}
