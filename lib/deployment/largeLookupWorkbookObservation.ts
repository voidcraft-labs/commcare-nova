import "server-only";

import { createHash } from "node:crypto";
import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import { lookupDeviceRow } from "@/lib/commcare/hq/lookupCoverage";
import { lookupNamedPrincipals } from "@/lib/commcare/hq/lookupOwners";
import {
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
	streamLookupWorkbookOwners,
	type WorkbookRowOwners,
	workbookOwnerBinder,
} from "@/lib/commcare/hq/lookupWorkbook";
import { withSelectedLookupWorkbookArchive } from "@/lib/commcare/hq/lookupWorkbookArchive";
import { streamingLookupRowsDigest } from "@/lib/commcare/lookup/rowsDigest";
import {
	appendWorkbookOwnerObservation,
	type ObservedWorkbookOwnerRow,
	openWorkbookOwnerObservation,
	readLookupWorkbookUpload,
	type WorkbookAccess,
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

/** An immutable upload is read twice. First compare every worksheet row
 * with HQ's independent authoritative inventory. Then resolve its observed
 * name set and hash the ordered owner identities without retaining the rows. */
export async function observeLargeLookupAssignments(
	source: RandomAccessBytes,
	target: {
		credentials: CommCareCredentials;
		domain: string;
		tag: string;
		remoteId: string;
		signal: AbortSignal;
		authorizePage: () => Promise<void>;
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
	await authorizePage();
	const list = await listHqLookupTables(credentials, domain, {
		cancel: signal,
	});
	if ("success" in list) throw new LookupWorkbookMismatch();
	const matches = list.filter((item) => item.tag === tag);
	const [table] = matches;
	if (matches.length !== 1 || !table || table.id !== remoteId)
		throw new LookupWorkbookMismatch();
	const names = {
		user: new Set<string>(),
		group: new Set<string>(),
		location: new Set<string>(),
	};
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
						const pass = (observe: (row: HqFixtureRow) => Promise<void>) =>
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
										{ ...limits, observe },
									);
									if ("success" in result) throw new LookupWorkbookMismatch();
									return result;
								},
							);
						const first = await pass((row) => verifyPage([row]));
						const second = await pass(async (row) => {
							sourceRows.row(row);
						});
						if (first.throughDigest !== second.throughDigest)
							throw new LookupWorkbookMismatch();
						return second;
					}
					let listUnavailable = false;
					const result = await streamHqLookupTable(credentials, domain, table, {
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
					});
					if (listUnavailable) throw new WorkbookFixtureListUnavailable();
					if ("success" in result) throw new LookupWorkbookMismatch();
					return result;
				},
				async (owner, ordinal, sourceRow) => {
					for (const kind of lookupOwnerKinds)
						for (const name of owner.owners[kind]) names[kind].add(name);
					if (stage) await stage({ owner, ordinal, sourceRow, table });
				},
			),
	);
	if (observation.count !== observation.inventory.totalCount)
		throw new LookupWorkbookMismatch();
	await authorizePage();
	const directory = await lookupNamedPrincipals(
		credentials,
		domain,
		names,
		signal,
		hqExportedCell,
	);
	const bindOwner = workbookOwnerBinder(directory);
	const digest = createHash("sha256").update("[");
	let count = 0;
	let assignedRows = 0;
	await withSelectedLookupWorkbookArchive(
		source,
		tag,
		archiveOptions,
		({ items }) =>
			streamLookupWorkbookOwners(table, items, (entry) => {
				const bound = bindOwner(entry);
				if (lookupOwnerKinds.some((kind) => bound.owners[kind].length !== 0))
					assignedRows++;
				if (count++ !== 0) digest.update(",");
				digest.update(JSON.stringify(workbookAssignmentIdentity(bound)));
			}),
	);
	const rows = sourceRows.finish();
	if (count !== observation.count || rows.count !== count)
		throw new LookupWorkbookMismatch();
	return {
		table,
		bindOwner,
		directory,
		receipt: {
			source: "selected-workbook" as const,
			tag,
			domain,
			server: credentials.server,
			remoteId,
			observedAt: new Date().toISOString(),
			rows: count,
			assignedRows,
			indexedFields: observation.indexedFields,
			workbookDigest: observation.workbookDigest,
			definitionDigest: observation.inventory.definitionDigest,
			contentDigest: canonicalLookupObservation(table, count, rows.digest)
				.digest,
		},
		observation: {
			digest: observation.workbookDigest,
			assignmentDigest: digest.update("]").digest("hex"),
			rows: observation.count,
			assignedRows,
			indexedFields: observation.indexedFields,
		},
	};
}

/** Unique ordered IDs and worker-row evidence live in private SQL pages.
 * Keeping them with the staged archive lets an ownership transfer compare
 * the worker fixtures and then install assignments without a row array. */
export async function observeUploadedLookupAssignments(
	access: WorkbookAccess,
	uploadId: string,
	target: Parameters<typeof observeLargeLookupAssignments>[1],
) {
	const source = await readLookupWorkbookUpload(access, uploadId);
	const inspect = async (detailsOnly: boolean) => {
		const attempt = await openWorkbookOwnerObservation(access, uploadId);
		let page: ObservedWorkbookOwnerRow[] = [];
		let bytes = 0;
		const flush = async () => {
			await appendWorkbookOwnerObservation(access, uploadId, attempt, page);
			page = [];
			bytes = 0;
		};
		const verified = await observeLargeLookupAssignments(
			source,
			target,
			async ({ owner, sourceRow, ordinal, table }) => {
				const worker = lookupDeviceRow(table, sourceRow);
				if (!worker) throw new LookupWorkbookMismatch();
				const row = {
					...owner,
					ordinal,
					workerDigest: canonicalJsonDigest(worker),
				};
				page.push(row);
				bytes += Buffer.byteLength(JSON.stringify(row));
				if (page.length === 128 || bytes >= 256 * 1024) await flush();
			},
			detailsOnly,
		);
		await flush();
		return { ...verified, attempt };
	};
	try {
		return await inspect(false);
	} catch (error) {
		if (!(error instanceof WorkbookFixtureListUnavailable)) throw error;
		return inspect(true);
	}
}
