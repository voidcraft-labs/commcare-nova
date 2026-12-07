import "server-only";

import { createHash } from "node:crypto";
import type {
	CommCareApiError,
	CommCareCredentials,
} from "@/lib/commcare/hq/http";
import { lookupDeviceRow } from "@/lib/commcare/hq/lookupCoverage";
import {
	resolvePagedWorkbookOwners,
	verifyWorkbookGroupName,
	type WorkbookOwnerDirectoryProof,
} from "@/lib/commcare/hq/lookupOwners";
import { readLookupMobileRegistration } from "@/lib/commcare/hq/lookupRestore";
import {
	type LookupSourceCheckpoint,
	streamHqLookupTable,
	streamHqLookupWorkbookCandidates,
} from "@/lib/commcare/hq/lookupSource";
import {
	type HqFixtureRow,
	type HqLookupTable,
	listHqLookupTables,
} from "@/lib/commcare/hq/lookupTables";
import {
	hqExportedCell,
	LookupWorkbookMismatch,
	lookupOwnerKinds,
	observeOrderedLookupWorkbookRows,
	selectedWorkbookCandidateIds,
	type WorkbookRowOwners,
} from "@/lib/commcare/hq/lookupWorkbook";
import { withSelectedLookupWorkbookArchive } from "@/lib/commcare/hq/lookupWorkbookArchive";
import { streamingLookupRowsDigest } from "@/lib/commcare/lookup/rowsDigest";
import { withAppTx } from "@/lib/db/pg";
import { LookupError } from "@/lib/lookup/errors";
import {
	ambiguousWorkbookWorkerNames,
	appendWorkbookOwnerObservation,
	bindWorkbookOwnerNames,
	bindWorkbookWorkerRegistration,
	type ObservedWorkbookOwnerRow,
	openWorkbookOwnerObservation,
	readLookupWorkbookUpload,
	readWorkbookOwnerNamePage,
	readWorkbookOwnerObservationPage,
	reclaimSupersededWorkbookEvidence,
	releaseWorkbookObservationSlot,
	requireWorkbookOwnerObservation,
	storeWorkbookInventoryRecheck,
	type WorkbookAccess,
	workbookOwnerNamesMatchReview,
} from "@/lib/lookup/workbookUpload/store";
import type { RandomAccessBytes } from "@/lib/media/randomAccess";
import { RUNTIME_CAPABILITIES } from "@/lib/runtimeCapabilities";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { canonicalLookupObservation } from "./hqResourceBaseline";
import type { SelectedWorkbookEvidence } from "./managedLookupObservation";

export function workbookAssignmentIdentity({
	rowId,
	owners,
}: SelectedWorkbookEvidence["owners"][number]) {
	return [
		rowId,
		lookupOwnerKinds.map((kind) => [
			kind,
			owners[kind].map(({ id }) => id).sort(),
		]),
	];
}

class WorkbookFixtureListUnavailable extends LookupWorkbookMismatch {}

export class LookupWorkbookCheckPausedError extends LookupError {
	constructor(throttled: boolean) {
		super(
			"conflict",
			throttled
				? "CommCare HQ paused requests for this table. You can resume the check using the same workbook when requests are available again."
				: "The lookup table read paused. You can resume the check using the same workbook.",
		);
	}
}

export function pauseThrottledWorkbookCheck(error: CommCareApiError) {
	if (error.status === 429 || error.cause === "timeout")
		throw new LookupWorkbookCheckPausedError(error.status === 429);
}

type PrepareInventoryStage = (table: HqLookupTable) => Promise<{
	checkpoint: LookupSourceCheckpoint;
	readStaged: NonNullable<
		Parameters<typeof streamHqLookupWorkbookCandidates>[4]["resume"]
	>["readStaged"];
	rows: (
		rows: readonly HqFixtureRow[],
		checkpoint: LookupSourceCheckpoint,
	) => Promise<void>;
	checkpointProgress: () => Promise<void>;
	finish: (checkpoint: LookupSourceCheckpoint) => Promise<void>;
}>;
type WorkbookInventoryStage = (
	table: HqLookupTable,
	workbook: NonNullable<WorkbookAccess["observation"]>,
) => ReturnType<PrepareInventoryStage>;

/** An immutable upload is read twice. First compare every worksheet row
 * with HQ's independent authoritative inventory. Then resolve its observed
 * name set and hash the ordered owner identities without retaining the rows. */
async function observeLargeLookupAssignments(
	source: RandomAccessBytes,
	target: {
		credentials: CommCareCredentials;
		domain: string;
		tag: string;
		remoteId: string;
		signal: AbortSignal;
		authorizePage: () => Promise<void>;
		requireDetail?: boolean;
		prepareInventoryStage?: PrepareInventoryStage;
		recheck?: {
			saved?: LookupSourceCheckpoint;
			save: (progress: LookupSourceCheckpoint) => Promise<void>;
			requireUnchanged: (table: HqLookupTable) => Promise<void>;
		};
	},
	stage?: (item: {
		owner: WorkbookRowOwners;
		sourceRow: HqFixtureRow;
		table: HqLookupTable;
		ordinal: number;
	}) => Promise<void>,
	detailsOnly = false,
) {
	const { credentials, domain, tag, remoteId, signal, authorizePage } = target;
	const archiveOptions = { maxDecodedBytes: 64 * 1024 ** 3, signal };
	const list = await listHqLookupTables(credentials, domain, {
		cancel: signal,
		authorizePage,
	});
	if ("success" in list) {
		if (target.prepareInventoryStage) pauseThrottledWorkbookCheck(list);
		throw new LookupWorkbookMismatch();
	}
	const matches = list.filter((item) => item.tag === tag);
	const [table] = matches;
	if (matches.length !== 1 || !table || table.id !== remoteId)
		throw new LookupWorkbookMismatch();
	const readDetails =
		detailsOnly ||
		target.requireDetail ||
		(table.isGlobal && new Set(table.fields).size < table.fields.length);
	const sourceRows = streamingLookupRowsDigest();
	const observation = await withSelectedLookupWorkbookArchive(
		source,
		tag,
		archiveOptions,
		(workbook) =>
			observeOrderedLookupWorkbookRows(
				table,
				workbook,
				async (verifyPage) => {
					const limits = {
						cancel: signal,
						maxBytes: 64 * 1024 ** 3,
						deadlineMs: Math.max(
							1000,
							(RUNTIME_CAPABILITIES.cloudRunRequestSeconds - 30) * 1000,
						),
						authorizePage,
					};
					if (detailsOnly) {
						const stageInventory = await target.prepareInventoryStage?.(table);
						if (stageInventory?.checkpoint.offset || target.recheck?.saved)
							await target.recheck?.requireUnchanged(table);
						const pass = (
							observe: (
								row: HqFixtureRow,
								checkpoint: LookupSourceCheckpoint,
							) => Promise<void>,
							resume?: Parameters<
								typeof streamHqLookupWorkbookCandidates
							>[4]["resume"],
						) =>
							withSelectedLookupWorkbookArchive(
								source,
								tag,
								archiveOptions,
								async ({ items }) => {
									const result = await streamHqLookupWorkbookCandidates(
										credentials,
										domain,
										table,
										selectedWorkbookCandidateIds(items),
										{ ...limits, observe, resume },
									);
									if ("success" in result) {
										if (
											stageInventory &&
											(result.status === 429 || result.cause === "timeout")
										) {
											await stageInventory.checkpointProgress();
											pauseThrottledWorkbookCheck(result);
										}
										throw new LookupWorkbookMismatch();
									}
									return result;
								},
							);
						const first = await pass(async (row, checkpoint) => {
							await verifyPage([row]);
							await stageInventory?.rows([row], checkpoint);
						}, stageInventory);
						await stageInventory?.finish(first);
						const { recheck } = target;
						const resumed = recheck?.saved;
						const resume =
							stageInventory && resumed
								? { checkpoint: resumed, readStaged: stageInventory.readStaged }
								: undefined;
						let checked = resumed?.offset ?? 0;
						let latest: LookupSourceCheckpoint | undefined;
						const persistRecheck = async () => {
							if (!recheck || !latest || latest.offset <= checked) return;
							const progress = latest;
							await recheck.save(progress);
							checked = progress.offset;
						};
						const second = await pass(async (row, progress) => {
							if (stageInventory && recheck && progress.offset > checked) {
								const expected = await stageInventory.readStaged(
									progress.offset - 1,
								);
								if (canonicalJsonDigest(row) !== canonicalJsonDigest(expected))
									throw new LookupWorkbookMismatch();
								latest = progress;
								if (progress.offset - checked >= 32) await persistRecheck();
							}
							sourceRows.row(row);
						}, resume).finally(persistRecheck);
						if (first.throughDigest !== second.throughDigest)
							throw new LookupWorkbookMismatch();
						return second;
					}
					let listUnavailable = false;
					const result = await streamHqLookupTable(
						credentials,
						domain,
						table,
						{
							...limits,
							maxRequests: 2_110_000,
							onNativeListFailure() {
								listUnavailable = true;
							},
							verifyRow: (row) => sourceRows.row(row),
							async stage(page) {
								await verifyPage(page.rows);
								return true;
							},
						},
						target.requireDetail ||
							(table.isGlobal &&
								new Set(table.fields).size < table.fields.length),
					);
					if (
						listUnavailable ||
						(target.prepareInventoryStage &&
							"success" in result &&
							(result.status === 429 || result.cause === "timeout"))
					)
						throw new WorkbookFixtureListUnavailable();
					if ("success" in result) throw new LookupWorkbookMismatch();
					return result;
				},
				async (owner, ordinal, sourceRow) => {
					if (stage) await stage({ owner, ordinal, sourceRow, table });
				},
			),
	);
	if (observation.count !== observation.inventory.totalCount)
		throw new LookupWorkbookMismatch();
	const rows = sourceRows.finish();
	if (rows.count !== observation.count) throw new LookupWorkbookMismatch();
	const canonical = canonicalLookupObservation(
		table,
		rows.count,
		rows.digest,
		readDetails,
	);
	return {
		table,
		inventory: observation.inventory,
		canonical,
		receipt: {
			source: "selected-workbook" as const,
			tag,
			domain,
			server: credentials.server,
			remoteId,
			observedAt: new Date().toISOString(),
			rows: rows.count,
			indexedFields: observation.indexedFields,
			...(observation.indexedDeclarations && {
				indexedDeclarations: observation.indexedDeclarations,
			}),
			workbookDigest: observation.workbookDigest,
			definitionDigest: observation.inventory.definitionDigest,
			contentDigest: canonical.digest,
		},
	};
}

/** Unique ordered IDs and worker-row evidence live in private SQL pages.
 * Keeping them with the staged archive lets an ownership transfer compare
 * the worker fixtures and then install assignments without a row array. */
export async function observeUploadedLookupAssignments(
	requestAccess: WorkbookAccess,
	uploadId: string,
	target: Omit<
		Parameters<typeof observeLargeLookupAssignments>[1],
		"prepareInventoryStage" | "recheck"
	> & {
		directories: WorkbookOwnerDirectoryProof;
		prepareInventoryStage?: WorkbookInventoryStage;
		preferDetails?: true;
		verifyRecheckAnchor?: (table: HqLookupTable) => Promise<void>;
		observeNativeRow?: (row: HqFixtureRow, ordinal: number) => void;
	},
) {
	const source = await readLookupWorkbookUpload(requestAccess, uploadId);
	const { prepareInventoryStage } = target;
	const inspect = async (detailsOnly: boolean) => {
		const { observer, reservation, rechecked, resumingInventory } =
			await openWorkbookOwnerObservation(
				requestAccess,
				uploadId,
				prepareInventoryStage !== undefined,
			);
		const { attempt } = observer;
		const access = { ...requestAccess, observation: observer };
		const authorizePage = async () => {
			await target.authorizePage();
			await withAppTx((tx) =>
				requireWorkbookOwnerObservation(tx, access, uploadId, attempt),
			);
		};
		try {
			while (await reclaimSupersededWorkbookEvidence(access, uploadId, attempt))
				target.signal.throwIfAborted();
			let page: ObservedWorkbookOwnerRow[] = [];
			let bytes = 0;
			const completeWorkerFixture = createHash("sha256");
			const flush = async () => {
				await appendWorkbookOwnerObservation(
					access,
					uploadId,
					attempt,
					page,
					prepareInventoryStage !== undefined,
				);
				page = [];
				bytes = 0;
			};
			const verified = await observeLargeLookupAssignments(
				source,
				{
					...target,
					authorizePage,
					prepareInventoryStage: prepareInventoryStage
						? (table) => prepareInventoryStage(table, observer)
						: undefined,
					recheck: target.verifyRecheckAnchor && {
						saved: rechecked,
						save: (progress) =>
							storeWorkbookInventoryRecheck(
								access,
								uploadId,
								attempt,
								progress,
							),
						requireUnchanged: target.verifyRecheckAnchor,
					},
				},
				async ({ owner, sourceRow, ordinal, table }) => {
					const worker = lookupDeviceRow(table, sourceRow);
					if (!worker) throw new LookupWorkbookMismatch();
					target.observeNativeRow?.(sourceRow, ordinal);
					const row = {
						...owner,
						ordinal,
						workerDigest: canonicalJsonDigest(worker),
					};
					page.push(row);
					completeWorkerFixture.update(row.workerDigest);
					bytes += Buffer.byteLength(JSON.stringify(row));
					if (page.length === 128 || bytes >= 256 * 1024) await flush();
				},
				detailsOnly || resumingInventory,
			);
			await flush();
			await authorizePage();
			await resolvePagedWorkbookOwners(target.credentials, target.domain, {
				cancel: target.signal,
				directories: target.directories,
				authorizePage,
				onReadFailure: prepareInventoryStage
					? pauseThrottledWorkbookCheck
					: undefined,
				projectName: hqExportedCell,
				hasNames: async (kind) =>
					(await readWorkbookOwnerNamePage(access, uploadId, attempt, kind))
						.length > 0,
				bindNames: (kind, names) =>
					bindWorkbookOwnerNames(access, uploadId, attempt, kind, names),
				async matchesReview(kind, snapshot) {
					if (kind === "user") {
						let after = "";
						for (;;) {
							const page = await ambiguousWorkbookWorkerNames(
								access,
								uploadId,
								attempt,
								snapshot,
								after,
							);
							if (page.length === 0) break;
							for (const { name, cursor } of page) {
								const registered = await readLookupMobileRegistration(
									target.credentials,
									target.domain,
									name,
									{
										binding: snapshot,
										cancel: target.signal,
										authorizeSend: authorizePage,
									},
								);
								if ("success" in registered) {
									if (prepareInventoryStage)
										pauseThrottledWorkbookCheck(registered);
									return false;
								}
								await bindWorkbookWorkerRegistration(
									access,
									uploadId,
									attempt,
									name,
									registered.id,
								);
								after = cursor;
							}
						}
					}
					return workbookOwnerNamesMatchReview(
						access,
						uploadId,
						attempt,
						kind,
						snapshot,
					);
				},
			});
			let after: string | undefined;
			for (;;) {
				const names = await readWorkbookOwnerNamePage(
					access,
					uploadId,
					attempt,
					"group",
					after,
				);
				if (names.length === 0) break;
				for (const { name, remoteId, cursor } of names) {
					if (remoteId === null) throw new LookupWorkbookMismatch();
					await verifyWorkbookGroupName(
						target.credentials,
						target.domain,
						{ id: remoteId, name },
						hqExportedCell,
						{
							cancel: target.signal,
							authorizePage,
							onReadFailure: prepareInventoryStage
								? pauseThrottledWorkbookCheck
								: undefined,
						},
					);
					after = cursor;
				}
			}
			const digest = createHash("sha256").update("[");
			let count = 0;
			let assignedRows = 0;
			for (;;) {
				const page = await withAppTx((tx) =>
					readWorkbookOwnerObservationPage<
						SelectedWorkbookEvidence["owners"][number]["owners"]
					>(tx, access, uploadId, attempt, count),
				);
				if (!page.length) break;
				for (const bound of page) {
					if (bound.ordinal !== count) throw new LookupWorkbookMismatch();
					if (lookupOwnerKinds.some((kind) => bound.owners[kind].length !== 0))
						assignedRows++;
					if (count++ !== 0) digest.update(",");
					digest.update(JSON.stringify(workbookAssignmentIdentity(bound)));
				}
			}
			if (count !== verified.receipt.rows) throw new LookupWorkbookMismatch();
			return {
				...verified,
				attempt,
				observer,
				workerDigest: completeWorkerFixture.digest("hex"),
				receipt: { ...verified.receipt, assignedRows },
				observation: {
					digest: verified.receipt.workbookDigest,
					assignmentDigest: digest.update("]").digest("hex"),
					rows: count,
					assignedRows,
					indexedFields: verified.receipt.indexedFields,
				},
			};
		} finally {
			await releaseWorkbookObservationSlot(reservation, observer);
		}
	};
	try {
		try {
			// A native definition edit can leave singleton properties and row
			// attributes in SQL that the fixture list and workbook omit.
			return await inspect(target.preferDetails === true);
		} catch (error) {
			if (!(error instanceof WorkbookFixtureListUnavailable)) throw error;
			return await inspect(true);
		}
	} catch (error) {
		if (error instanceof LookupWorkbookMismatch)
			throw new LookupError("invalid_input", error.message);
		throw error;
	}
}
