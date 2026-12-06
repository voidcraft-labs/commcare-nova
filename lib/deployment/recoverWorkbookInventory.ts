import "server-only";

import type { Transaction } from "kysely";
import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import {
	type LookupSourceCheckpoint,
	streamHqLookupWorkbookCandidates,
} from "@/lib/commcare/hq/lookupSource";
import type { HqLookupTable } from "@/lib/commcare/hq/lookupTables";
import { selectedWorkbookCandidateIds } from "@/lib/commcare/hq/lookupWorkbook";
import { withSelectedLookupWorkbookArchive } from "@/lib/commcare/hq/lookupWorkbookArchive";
import { streamingLookupRowsDigest } from "@/lib/commcare/lookup/rowsDigest";
import type { AppDatabase } from "@/lib/db/pg";
import { LookupError } from "@/lib/lookup/errors";
import type { InventoryRow } from "@/lib/lookup/generations/row";
import type { InventoryAccess } from "@/lib/lookup/generations/scope";
import {
	beginInventory,
	cancelInventory,
	checkInventoryRun,
	pauseInventory,
	promoteInventory,
	stageInventoryPage,
} from "@/lib/lookup/generations/store";
import {
	readLookupWorkbookUpload,
	type WorkbookAccess,
} from "@/lib/lookup/workbookUpload/store";
import { RUNTIME_CAPABILITIES } from "@/lib/runtimeCapabilities";
import {
	canonicalLookupObservation,
	lookupDefinitionDigest,
} from "./hqResourceBaseline";
import { inventoryRow } from "./managedInventory";
import type { SourceWorkbookReceipt } from "./managedLookupObservation";
import { lookupFieldShapeObserver } from "./reading/projectData/lookupTables";

const inventoryMoved = () =>
	new LookupError(
		"conflict",
		"The source inventory changed. You can download its current workbook and open a new check.",
	);

export async function recoverLookupInventoryFromWorkbook(input: {
	access: InventoryAccess;
	upload: { id: string; access: WorkbookAccess };
	table: HqLookupTable;
	receipt: SourceWorkbookReceipt;
	credentials: CommCareCredentials;
	connectionEpoch: string;
	signal: AbortSignal;
	proveCurrent: () => Promise<void>;
	record: (tx: Transaction<AppDatabase>) => Promise<void>;
}) {
	const { access, upload, table, receipt, credentials, signal } = input;
	const file = await readLookupWorkbookUpload(upload.access, upload.id);
	const source = {
		server: receipt.server,
		domain: receipt.domain,
		remoteId: receipt.remoteId,
		definitionDigest: receipt.definitionDigest,
		canonicalDefinition: lookupDefinitionDigest(table),
		connectionEpoch: input.connectionEpoch,
		reconcileDefinition: true as const,
	};
	let { run, checkpoint } = await beginInventory(access, source);
	// The ordinary fixture list may have stopped midway. Its source prefix
	// can omit the sort coordinates kept by the scoped detail path.
	if (checkpoint.offset !== 0) {
		await cancelInventory(access, run.id);
		({ run, checkpoint } = await beginInventory(access, source));
	}
	try {
		const values = streamingLookupRowsDigest();
		const shape = lookupFieldShapeObserver(table);
		let page: InventoryRow[] = [];
		let bytes = 0;
		let current = checkpoint;
		const flush = async (end: LookupSourceCheckpoint) => {
			if (!page.length) return;
			await stageInventoryPage(run, {
				start: current.offset,
				...end,
				rows: page,
			});
			page = [];
			bytes = 0;
			current = end;
		};
		const witness = await withSelectedLookupWorkbookArchive(
			file,
			table.tag,
			{ maxDecodedBytes: 64 * 1024 ** 3, signal },
			async ({ items }) => {
				const result = await streamHqLookupWorkbookCandidates(
					credentials,
					receipt.domain,
					table,
					selectedWorkbookCandidateIds(items),
					{
						cancel: signal,
						maxBytes: 64 * 1024 ** 3,
						deadlineMs:
							(RUNTIME_CAPABILITIES.cloudRunRequestSeconds - 30) * 1000,
						authorizePage: () => checkInventoryRun(run),
						async observe(row, through) {
							values.row(row);
							shape.observe(row);
							page.push(inventoryRow(row));
							bytes += Buffer.byteLength(JSON.stringify(row));
							if (page.length === 128 || bytes >= 2 * 1024 * 1024)
								await flush(through);
						},
					},
				);
				if ("success" in result) throw inventoryMoved();
				await flush(result);
				return result;
			},
		);
		const measured = values.finish();
		const canonical = canonicalLookupObservation(
			table,
			measured.count,
			measured.digest,
		);
		if (
			canonical.digest !== receipt.contentDigest ||
			witness.totalCount !== receipt.rows
		)
			throw inventoryMoved();
		await input.proveCurrent();
		return await promoteInventory(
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
			input.record,
		);
	} catch (error) {
		await pauseInventory(run);
		throw error;
	}
}
