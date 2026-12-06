import "server-only";

import { createHash } from "node:crypto";
import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import { lookupNamedPrincipals } from "@/lib/commcare/hq/lookupOwners";
import { streamHqLookupTable } from "@/lib/commcare/hq/lookupSource";
import { listHqLookupTables } from "@/lib/commcare/hq/lookupTables";
import {
	hqExportedCell,
	LookupWorkbookMismatch,
	lookupOwnerKinds,
	observeOrderedLookupWorkbookRows,
	streamLookupWorkbookOwners,
	workbookOwnerBinder,
} from "@/lib/commcare/hq/lookupWorkbook";
import { withSelectedLookupWorkbookArchive } from "@/lib/commcare/hq/lookupWorkbookArchive";
import type { RandomAccessBytes } from "@/lib/media/randomAccess";
import { RUNTIME_CAPABILITIES } from "@/lib/runtimeCapabilities";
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
	const observation = await withSelectedLookupWorkbookArchive(
		source,
		tag,
		archiveOptions,
		(workbook) =>
			observeOrderedLookupWorkbookRows(
				table,
				workbook,
				async (verifyPage) => {
					const result = await streamHqLookupTable(credentials, domain, table, {
						cancel: signal,
						maxBytes: 64 * 1024 ** 3,
						maxRequests: 250_000,
						deadlineMs: Math.max(
							1000,
							(RUNTIME_CAPABILITIES.cloudRunRequestSeconds - 30) * 1000,
						),
						authorizePage,
						async stage(page) {
							await verifyPage(page.rows);
							return true;
						},
					});
					if ("success" in result) throw new LookupWorkbookMismatch();
					return result;
				},
				async (entry) => {
					for (const kind of lookupOwnerKinds)
						for (const name of entry.owners[kind]) names[kind].add(name);
				},
			),
	);
	if (observation.count !== observation.inventory.totalCount)
		throw new LookupWorkbookMismatch();
	await authorizePage();
	const bindOwner = workbookOwnerBinder(
		await lookupNamedPrincipals(
			credentials,
			domain,
			names,
			signal,
			hqExportedCell,
		),
	);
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
	if (count !== observation.count) throw new LookupWorkbookMismatch();
	return {
		table,
		observation: {
			digest: observation.workbookDigest,
			assignmentDigest: digest.update("]").digest("hex"),
			rows: observation.count,
			assignedRows,
			indexedFields: observation.indexedFields,
		},
	};
}
