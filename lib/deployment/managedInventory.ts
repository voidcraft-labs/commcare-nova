import "server-only";

import { createHash } from "node:crypto";
import { sql } from "kysely";
import { decrypt } from "@/lib/commcare/encryption";
import { lookupDeviceRow } from "@/lib/commcare/hq/lookupCoverage";
import {
	type LookupRestoreCursor,
	lookupDeviceWitness,
	lookupRestoreCursorSchema,
	readGlobalLookupRestoreWitness,
	readLookupOwnershipRevision,
} from "@/lib/commcare/hq/lookupRestore";
import {
	lookupSourceDefinitionDigest,
	probeHqInventoryRead,
	readExactHqLookupPass,
	readHqLookupInventoryCount,
	streamHqLookupTable,
	verifyHqLookupDefinition,
} from "@/lib/commcare/hq/lookupSource";
import {
	type HqFixtureRow,
	listHqLookupTables,
} from "@/lib/commcare/hq/lookupTables";
import { withAppTx } from "@/lib/db/pg";
import { resolveHqTarget } from "@/lib/db/settings";
import { LookupError } from "@/lib/lookup/errors";
import { reclaimLookupStorageBatch } from "@/lib/lookup/generations/recovery";
import type { InventoryRow } from "@/lib/lookup/generations/row";
import {
	type InventoryAccess,
	lockInventoryScope,
} from "@/lib/lookup/generations/scope";
import {
	beginInventory,
	cancelInventory,
	checkInventoryRun,
	holdInventorySourceRevision,
	type InventoryRun,
	pauseInventory,
	promoteInventory,
	readStagedInventoryPage,
	sealExactInventory,
	stageInventoryPage,
	verifyInventoryPage,
} from "@/lib/lookup/generations/store";
import {
	holdManagedTableReview,
	type ManagedTableReviewed,
} from "@/lib/lookup/managed";
import { RUNTIME_CAPABILITIES } from "@/lib/runtimeCapabilities";
import {
	canonicalJsonDigest,
	canonicalJsonText,
} from "@/lib/utils/canonicalJson";
import {
	canonicalLookupObservation,
	lookupDefinitionDigest,
	streamingLookupRowsDigest,
} from "./hqResourceBaseline";
import { lookupFieldShapeObserver } from "./reading/projectData/lookupTables";
import { withSourceBulkRead } from "./sourceReadBudget";

export function inventoryRow(row: HqFixtureRow): InventoryRow {
	return {
		sourceId: row.id,
		...(row.sortKey === undefined ? {} : { sortKey: row.sortKey }),
		attributes: row.itemAttributes ?? {},
		fields: Object.fromEntries(
			Object.entries(row.fields).map(([name, value]) => [
				name,
				typeof value === "string" ? [{ value, properties: {} }] : value,
			]),
		),
	};
}

async function readExactTransferInventory(
	run: InventoryRun,
	creds: Parameters<typeof readExactHqLookupPass>[0],
	domain: string,
	table: Parameters<typeof readExactHqLookupPass>[2],
	progress: {
		firstOffset: number;
		verifiedOffset: number;
		total: number | null;
	},
	options: Omit<Parameters<typeof readExactHqLookupPass>[4], "stage">,
	observe: (row: HqFixtureRow) => void,
) {
	async function position(offset: number, total: number | null) {
		if (offset === 0) return { offset, total };
		const [row] = await readStagedInventoryPage(run, offset - 1);
		if (row?.sortKey === undefined)
			throw new LookupError(
				"conflict",
				"The saved inventory no longer has an exact row at the read boundary.",
			);
		return {
			offset,
			total,
			previous: { id: row.sourceId, sortKey: row.sortKey },
		};
	}
	const first = await readExactHqLookupPass(
		creds,
		domain,
		table,
		await position(progress.firstOffset, progress.total),
		{
			...options,
			async stage(start, rows, total) {
				const content = rows.map(inventoryRow);
				await stageInventoryPage(run, {
					start,
					offset: start + rows.length,
					throughDigest: createHash("sha256")
						.update(canonicalJsonText([start, content]))
						.digest("hex"),
					rows: content,
					observedCount: total,
				});
				return true;
			},
		},
	);
	if ("success" in first) return first;
	const confirmation = await readExactHqLookupPass(
		creds,
		domain,
		table,
		await position(progress.verifiedOffset, first.totalCount),
		{
			...options,
			stage: (start, rows, total) =>
				verifyInventoryPage(run, start, rows.map(inventoryRow), total),
		},
	);
	if ("success" in confirmation) return confirmation;
	// Restore the existing whole-inventory digest from the independently
	// checked local rows. Remote work never repeats a committed prefix.
	const hash = createHash("sha256").update(run.definitionDigest).update("\n");
	for (let offset = 0; offset < first.totalCount; ) {
		const rows = await readStagedInventoryPage(run, offset);
		if (!rows.length)
			throw new LookupError(
				"conflict",
				"The saved inventory ended before its verified row count.",
			);
		for (const row of rows) {
			const upstream: HqFixtureRow = {
				id: row.sourceId,
				sortKey: row.sortKey,
				itemAttributes: row.attributes,
				fields: row.fields,
			};
			observe(upstream);
			hash.update(canonicalJsonText(upstream)).update("\n");
			offset++;
		}
	}
	const throughDigest = hash.digest("hex");
	await sealExactInventory(run, first.totalCount, throughDigest);
	return {
		definitionDigest: run.definitionDigest,
		totalCount: first.totalCount,
		offset: first.totalCount,
		throughDigest,
	};
}

export async function refreshSourceInventory(
	access: InventoryAccess,
	source: {
		server: string;
		domain: string;
		remoteId: string;
		tag: string;
		requireRowDetails?: true;
		recoveredFromWorkbook?: true;
	},
	transferReview?: ManagedTableReviewed,
	confirmedTransfer = false,
	handBackReview?: ManagedTableReviewed,
) {
	const review = handBackReview ?? transferReview;
	const mutation = handBackReview
		? "hand-back"
		: transferReview
			? "transfer"
			: "read";
	return withSourceBulkRead(async (signal) => {
		// Check the confirmed source and the grant before making an HQ request.
		await withAppTx(async (tx) => {
			const locked = await lockInventoryScope(tx, access, mutation);
			if (review) await holdManagedTableReview(tx, locked.table, review);
			await reclaimLookupStorageBatch(tx, access.scope.projectId);
		});
		const target = await resolveHqTarget(access.scope.actorId, source.domain);
		if (!target.ok || target.server !== source.server)
			return {
				ok: false as const,
				reason: "cannot-read" as const,
				message:
					"You can reconnect to the project space that manages this table.",
			};
		const creds = {
			server: target.server,
			username: target.username,
			apiKey: await decrypt(target.encryptedApiKey),
		};
		const tables = await listHqLookupTables(creds, source.domain, {
			cancel: signal,
		});
		if ("success" in tables)
			return {
				ok: false as const,
				reason: "cannot-read" as const,
				message:
					"Nova couldn't read the table definitions in this project space. You can check the connection and retry.",
			};
		const table = tables.find(
			(t) => t.id === source.remoteId && t.tag === source.tag,
		);
		if (!table)
			return {
				ok: false as const,
				reason: "table-gone" as const,
				message:
					"The source table changed. You can bring in its current definition again.",
			};
		if (transferReview && !table.isGlobal)
			return {
				ok: false as const,
				reason: "review-moved" as const,
				message:
					"The source table is no longer global. You can refresh it and review who can use its rows.",
			};
		const { run, checkpoint, verification } = await beginInventory(access, {
			...source,
			transferReview,
			handBackReview,
			connectionEpoch: target.connectionEpoch,
			canonicalDefinition: lookupDefinitionDigest(table),
			reconcileDefinition: true,
			definitionDigest: lookupSourceDefinitionDigest(
				creds,
				source.domain,
				table,
			),
		});
		try {
			const digest = streamingLookupRowsDigest();
			const shape = lookupFieldShapeObserver(table);
			const nativeProjection = confirmedTransfer
				? lookupDeviceWitness()
				: undefined;
			let nativeProjectionComplete = true;
			let readEveryRowDetail = true;
			let nativeListFailed = false;
			const deadlineMs = Math.max(
				1000,
				(RUNTIME_CAPABILITIES.cloudRunRequestSeconds - 30) * 1000,
			);
			const budget = {
				cancel: review
					? AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)])
					: signal,
				maxBytes: 64 * 1024 ** 3,
				maxRequests: 250_000,
				deadlineMs,
				authorizePage: () => checkInventoryRun(run),
				onNativeListFailure: () => {
					nativeListFailed = true;
				},
			};
			const restoreWork = { maxBytes: budget.maxBytes, deadlineMs };
			const readRevision = (since: LookupRestoreCursor | undefined) =>
				readLookupOwnershipRevision(creds, source.domain, table, {
					binding: canonicalJsonDigest([
						"global-inventory-revision",
						run.id,
						run.scopeDigest,
					]),
					since,
					cancel: budget.cancel,
					work: restoreWork,
					authorizeSend: budget.authorizePage,
				});
			let sourceRevision = lookupRestoreCursorSchema.safeParse(
				verification.sourceRevision,
			).data;
			const unavailableRevision = async () => {
				await pauseInventory(run);
				return {
					ok: false as const,
					reason: "unavailable" as const,
					message: handBackReview
						? "Nova couldn't verify that the source table stayed the same. You can reconnect or choose Let CommCare HQ manage it again."
						: "Nova couldn't verify that the source table stayed the same. You can reconnect or try Manage in Nova again.",
				};
			};
			const sourceChanged = async () => {
				await cancelInventory(access, run.id, !!handBackReview);
				return {
					ok: false as const,
					reason: "state-changed" as const,
					message:
						"The source changed during verification. Your previous inventory is still available. You can refresh again.",
				};
			};
			if (review) {
				if (!sourceRevision && checkpoint.offset > 0) return sourceChanged();
				const current = await readRevision(sourceRevision);
				if ("success" in current) return unavailableRevision();
				if (sourceRevision) {
					if (current.changed) return sourceChanged();
				} else {
					sourceRevision = current.cursor;
					await holdInventorySourceRevision(run, sourceRevision);
				}
			}
			const observe = (row: HqFixtureRow) => {
				digest.row(row);
				shape.observe(row);
				if (row.sortKey === undefined) readEveryRowDetail = false;
				if (nativeProjection) {
					const projected = lookupDeviceRow(table, row);
					if (projected) nativeProjection.observe(projected);
					else nativeProjectionComplete = false;
				}
			};
			const result = review
				? await readExactTransferInventory(
						run,
						creds,
						source.domain,
						table,
						{
							firstOffset: checkpoint.offset,
							verifiedOffset: verification.offset,
							total: verification.total,
						},
						budget,
						observe,
					)
				: await streamHqLookupTable(
						creds,
						source.domain,
						table,
						{
							...budget,
							checkpoint,
							verifyRow: observe,
							async stage(page) {
								await stageInventoryPage(run, {
									...page,
									rows: page.rows.map(inventoryRow),
								});
								return true;
							},
						},
						source.requireRowDetails,
					);
			if ("success" in result) {
				if (nativeListFailed && review) {
					await cancelInventory(access, run.id, !!handBackReview);
					return {
						ok: false as const,
						reason: "unsupported" as const,
						message: handBackReview
							? "CommCare HQ couldn’t list this table’s rows. You can open a workbook review and use a fresh workbook for this table."
							: source.recoveredFromWorkbook
								? "CommCare HQ could not serve the row list. You can open a workbook review in Manage in Nova and use a fresh workbook for this table."
								: "CommCare HQ could not serve the row list. You can open Check source access and use a fresh workbook for this table to verify its rows.",
					};
				}
				if (result.cause === "moved" || result.cause === "malformed") {
					await cancelInventory(access, run.id, !!handBackReview);
					return {
						ok: false as const,
						reason: "state-changed" as const,
						message:
							"The source changed during verification. Your previous inventory is still available. You can refresh again.",
					};
				}
				await pauseInventory(run);
				return {
					ok: false as const,
					reason: "unavailable" as const,
					message: handBackReview
						? "The source read stopped before verification finished. You can resume by choosing Let CommCare HQ manage it again."
						: transferReview
							? "The source read stopped before verification finished. You can resume by choosing Manage in Nova again."
							: "The source read stopped before verification finished. You can reconnect or resume the refresh from Project data.",
				};
			}
			const measured = digest.finish();
			if (measured.count !== result.totalCount)
				throw new LookupError(
					"conflict",
					"The verified row count changed. You can refresh the source again.",
				);
			const canonical = canonicalLookupObservation(
				table,
				result.totalCount,
				measured.digest,
				readEveryRowDetail &&
					(measured.count > 0 ||
						review !== undefined ||
						source.requireRowDetails === true),
			);
			let worker:
				| {
						fields: readonly string[];
						indexedFields: readonly string[];
						indexedFieldSequence: readonly string[];
				  }
				| undefined;
			if (nativeProjection) {
				const expected = nativeProjection.finish();
				const unavailable = {
					ok: false as const,
					reason: "unsupported" as const,
					message:
						"Nova could not verify the full global table and its index settings. You can check the source connection and refresh the inventory.",
				};
				const readRestore = async () => {
					await checkInventoryRun(run);
					return readGlobalLookupRestoreWitness(creds, source.domain, table, {
						binding: canonicalJsonDigest([run.scopeDigest, result]),
						cancel: budget.cancel,
						work: restoreWork,
					});
				};
				if (!nativeProjectionComplete) {
					await cancelInventory(access, run.id, !!handBackReview);
					return unavailable;
				}
				const before = await readRestore();
				if ("success" in before) {
					await pauseInventory(run);
					return unavailable;
				}
				if (
					before.count !== expected.count ||
					before.digest !== expected.digest
				) {
					await cancelInventory(access, run.id, !!handBackReview);
					return unavailable;
				}
				const after = await readRestore();
				if ("success" in after) {
					await pauseInventory(run);
					return unavailable;
				}
				if (
					after.count !== expected.count ||
					after.digest !== expected.digest ||
					before.workerId !== after.workerId ||
					canonicalJsonDigest(before.indexedFieldSequence) !==
						canonicalJsonDigest(after.indexedFieldSequence) ||
					(await verifyHqLookupDefinition(
						creds,
						source.domain,
						table,
						budget.cancel,
						budget.authorizePage,
					))
				) {
					await cancelInventory(access, run.id, !!handBackReview);
					return unavailable;
				}
				worker = {
					fields: table.fields,
					indexedFields: after.indexedFields,
					indexedFieldSequence: after.indexedFieldSequence,
				};
			}
			if (sourceRevision) {
				const current = await readRevision(sourceRevision);
				if ("success" in current) return unavailableRevision();
				if (current.changed) return sourceChanged();
			}
			if (
				review &&
				verification.offset === result.totalCount &&
				checkpoint.offset > 0
			) {
				// HQ can move a row through the item API without advancing the
				// old table's fixture revision. With both passes already sealed,
				// recheck its current membership count independently.
				const current = await readHqLookupInventoryCount(
					creds,
					source.domain,
					table,
					budget.cancel,
					budget.authorizePage,
				);
				if ("success" in current) return unavailableRevision();
				if (current.count !== result.totalCount) return sourceChanged();
			}
			const receipt = await promoteInventory(
				run,
				result,
				{
					...canonical,
					source: {
						...canonical.source,
						storage: "generation",
						...(source.recoveredFromWorkbook && {
							recoveredFromWorkbook: true,
						}),
					},
				},
				{
					fields: [...new Set(table.fields)],
					attributes: table.itemAttributes,
					fieldDetails: shape.finish(),
					rows: [],
				},
			);
			return { ok: true as const, receipt, worker };
		} catch (error) {
			// Release the run's slot without disclosing or deleting its staged bytes.
			await pauseInventory(run);
			throw error;
		}
	});
}

/** Reprove the server-side row permission before any historical receipt or
 * row leaves Nova. The database page supplies no bytes until the following
 * local recheck also sees the identical grant, membership and source key. */
export async function inspectSourceInventory<T>(
	access: InventoryAccess,
	read: (verifiedScope: string) => Promise<T>,
	expectedGlobal?: boolean,
) {
	const { table, origin, connectionEpoch, scopeDigest } = await withAppTx(
		(tx) => lockInventoryScope(tx, access),
	);
	const target = await resolveHqTarget(access.scope.actorId, origin.domain);
	if (
		!target.ok ||
		target.server !== table.hq_server ||
		target.connectionEpoch !== connectionEpoch
	)
		throw new LookupError(
			"not_found",
			"You can reconnect to the project space that manages this inventory.",
		);
	const creds = {
		server: target.server,
		username: target.username,
		apiKey: await decrypt(target.encryptedApiKey),
	};
	const verified = await probeHqInventoryRead(
		creds,
		origin.domain,
		origin.remoteId,
		table.tag,
		expectedGlobal,
		() =>
			withAppTx(async (tx) => {
				const current = await lockInventoryScope(tx, access);
				const generation = current.table.active_generation_id;
				if (current.scopeDigest !== scopeDigest || !generation)
					return undefined;
				const result = await sql<{ source_id: string }>`
				SELECT r.source_id FROM lookup_generation_rows r
				JOIN lookup_generations g ON (g.project_id,g.table_id,g.id)=(r.project_id,r.table_id,r.generation_id)
				WHERE r.project_id=${access.scope.projectId} AND r.table_id=${access.tableId}
				AND r.generation_id=${generation} AND r.ordinal=0
				AND g.state='complete' AND g.scope_digest=${scopeDigest}`.execute(tx);
				return result.rows[0]?.source_id;
			}),
	);
	if (verified === "distribution-changed")
		throw new LookupError(
			"conflict",
			"CommCare HQ changed who receives this lookup table. You can refresh the table and review the copy again.",
		);
	if (!verified)
		throw new LookupError(
			"not_found",
			"Nova could not verify access to the source inventory. You can check your project-space connection.",
		);
	return read(scopeDigest);
}
