import "server-only";

import type { Transaction } from "kysely";
import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import {
	type LookupSourceCheckpoint,
	type LookupSourceWitness,
	lookupSourceDefinitionDigest,
} from "@/lib/commcare/hq/lookupSource";
import type {
	HqFixtureRow,
	HqLookupTable,
} from "@/lib/commcare/hq/lookupTables";
import type { AppDatabase } from "@/lib/db/pg";
import type { InventoryRow } from "@/lib/lookup/generations/row";
import type { InventoryAccess } from "@/lib/lookup/generations/scope";
import {
	beginInventory,
	checkInventoryRun,
	pauseInventory,
	promoteInventory,
	readStagedInventoryPage,
	stageInventoryPage,
} from "@/lib/lookup/generations/store";
import type { ManagedTableReviewed } from "@/lib/lookup/managed";
import {
	type canonicalLookupObservation,
	lookupDefinitionDigest,
} from "./hqResourceBaseline";
import { inventoryRow } from "./managedInventory";
import { lookupFieldShapeObserver } from "./reading/projectData/lookupTables";

/** Stage exact HQ rows during the first workbook verification pass. The
 * caller can promote only after the second native pass, owner checks and
 * review freshness check have succeeded. */
export async function stageWorkbookInventory(input: {
	access: InventoryAccess;
	table: HqLookupTable;
	credentials: CommCareCredentials;
	domain: string;
	connectionEpoch: string;
	handBackReview?: ManagedTableReviewed;
	workbookAttempt: {
		uploadId: string;
		attempt: string;
		runnerId: string;
		reviewExpires: Date;
	};
}) {
	const { access, table, credentials, domain } = input;
	const source = {
		server: credentials.server,
		domain,
		remoteId: table.id,
		definitionDigest: lookupSourceDefinitionDigest(credentials, domain, table),
		canonicalDefinition: lookupDefinitionDigest(table),
		connectionEpoch: input.connectionEpoch,
		workbookAttempt: input.workbookAttempt,
		handBackReview: input.handBackReview,
		reconcileDefinition: true as const,
	};
	const { run, checkpoint } = await beginInventory(access, source);
	// The generation carries exact occurrence details even for a column
	// that is still read as a single value under its current definition.
	const shape = lookupFieldShapeObserver(table);
	let page: InventoryRow[] = [];
	let bytes = 0;
	let current = checkpoint;
	let lastChecked = checkpoint;
	let stagedStart = 0;
	let stagedRows: readonly InventoryRow[] = [];
	const flush = async (end: LookupSourceCheckpoint) => {
		if (!page.length) return;
		await stageInventoryPage(run, {
			start: current.offset,
			offset: end.offset,
			throughDigest: end.throughDigest,
			rows: page,
		});
		page = [];
		bytes = 0;
		current = end;
	};
	return {
		checkpoint,
		async readStaged(ordinal: number) {
			if (ordinal < stagedStart || ordinal >= stagedStart + stagedRows.length) {
				stagedRows = await readStagedInventoryPage(run, ordinal);
				stagedStart = ordinal;
			}
			const row = stagedRows[ordinal - stagedStart];
			if (!row) throw new Error("A verified workbook row is missing.");
			if (row.sortKey === undefined)
				throw new Error("The verified workbook row has no sort key.");
			return {
				id: row.sourceId,
				sortKey: row.sortKey,
				itemAttributes: row.attributes,
				fields: row.fields,
			};
		},
		async rows(
			rows: readonly HqFixtureRow[],
			checkpoint: LookupSourceCheckpoint,
		) {
			const fresh = checkpoint.offset > current.offset;
			for (const row of rows) {
				shape.observe(row);
				if (!fresh) continue;
				page.push(inventoryRow(row));
				bytes += Buffer.byteLength(JSON.stringify(row));
			}
			if (fresh) lastChecked = checkpoint;
			if (page.length >= 128 || bytes >= 2 * 1024 * 1024)
				await flush(checkpoint);
		},
		authorize: () => checkInventoryRun(run),
		checkpointProgress: () => flush(lastChecked),
		pause: () => pauseInventory(run),
		finish: flush,
		async promote(
			witness: LookupSourceWitness,
			canonical: ReturnType<typeof canonicalLookupObservation>,
			record: (tx: Transaction<AppDatabase>) => Promise<void>,
		) {
			return promoteInventory(
				run,
				witness,
				{
					...canonical,
					source: {
						...canonical.source,
						storage: "generation",
						recoveredFromWorkbook: true,
					},
				},
				{
					fields: [...new Set(table.fields)],
					attributes: table.itemAttributes,
					fieldDetails: shape.finish(),
					rows: [],
				},
				record,
			);
		},
	};
}
