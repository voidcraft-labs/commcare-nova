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
	stageInventoryPage,
} from "@/lib/lookup/generations/store";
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
	workbookAttempt: { uploadId: string; attempt: string; reviewExpires: Date };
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
		reconcileDefinition: true as const,
	};
	const { run, checkpoint } = await beginInventory(access, source);
	const shape = lookupFieldShapeObserver(table);
	let page: InventoryRow[] = [];
	let bytes = 0;
	let current = checkpoint;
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
		async rows(
			rows: readonly HqFixtureRow[],
			checkpoint: LookupSourceCheckpoint,
		) {
			for (const row of rows) {
				shape.observe(row);
				page.push(inventoryRow(row));
				bytes += Buffer.byteLength(JSON.stringify(row));
			}
			if (page.length >= 128 || bytes >= 2 * 1024 * 1024)
				await flush(checkpoint);
		},
		authorize: () => checkInventoryRun(run),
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
					source: { ...canonical.source, storage: "generation" },
				},
				{
					fields: table.fields,
					attributes: table.itemAttributes,
					fieldDetails: shape.finish(),
					rows: [],
				},
				record,
			);
		},
	};
}
