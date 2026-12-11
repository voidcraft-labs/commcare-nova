import "server-only";

import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import { readHqPlaceInventory } from "@/lib/commcare/hq/locationInventory";
import { releaseLocationInventory } from "@/lib/commcare/hq/locations";
import { readHqMobileLookupPrincipals } from "@/lib/commcare/hq/lookupAudience";
import type { LookupOwnerKind } from "@/lib/commcare/hq/lookupWorkbook";
import { readTargetWorkerGroup } from "@/lib/commcare/hq/workerGroups";
import { withAppTx } from "@/lib/db/pg";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { assignedChoiceAudience } from "./assignedChoiceAudience";
import type { LookupJsonDestinationKey } from "./lookupJsonLedger";
import { readSettledLookupOwnerEdges } from "./lookupJsonSourceAdoption";

export async function readSettledLookupAssignmentAudience(input: {
	creds: CommCareCredentials;
	key: LookupJsonDestinationKey;
	replacements?: ReadonlyMap<
		string,
		Readonly<Record<LookupOwnerKind, readonly string[]>>
	>;
	cancel?: AbortSignal;
	authorizeSend(): Promise<void>;
}) {
	const { creds, key, replacements, cancel, authorizeSend } = input;
	const { domain } = key;
	const groups = new Set<string>();
	let needsPlaces = false;
	let complete = true;
	const byRow = new Map<string, Set<string>>();
	const assign = (rowId: string, kind: string, remoteId: string) => {
		if (kind === "group") groups.add(remoteId);
		if (kind === "place") needsPlaces = true;
		const held = byRow.get(rowId) ?? new Set();
		held.add(JSON.stringify([kind, remoteId]));
		byRow.set(rowId, held);
	};
	await authorizeSend();
	const ownerDigest = await withAppTx((tx) =>
		readSettledLookupOwnerEdges(tx, key, (edge) => {
			if (replacements?.has(edge.row_id)) return;
			if (!edge.remote_id) {
				complete = false;
				return;
			}
			assign(edge.row_id, edge.kind, edge.remote_id);
		}),
	);
	if (!complete) return null;
	for (const [rowId, owners] of replacements ?? []) {
		for (const id of owners.user) assign(rowId, "worker", id);
		for (const id of owners.group) assign(rowId, "group", id);
		for (const id of owners.location) assign(rowId, "place", id);
	}
	const workers = await readHqMobileLookupPrincipals(
		creds,
		domain,
		cancel,
		needsPlaces,
		authorizeSend,
	);
	if ("success" in workers)
		return { kind: "read-failed", error: workers } as const;
	if ("kind" in workers) return null;
	const nativeGroups = [];
	for (const id of groups) {
		const group = await readTargetWorkerGroup(creds, domain, id, {
			cancel,
			authorizeSend,
		});
		if (!group) return null;
		nativeGroups.push(group);
	}
	const directory = needsPlaces
		? await readHqPlaceInventory(creds, domain, cancel, authorizeSend)
		: undefined;
	if (directory && directory.kind !== "read")
		return directory.kind === "failed"
			? ({ kind: "read-failed", error: directory.error } as const)
			: null;
	try {
		const audience = assignedChoiceAudience(
			workers,
			nativeGroups,
			directory?.places,
		);
		if (!audience) return null;
		const members = audience
			.map(({ worker, groups, locations }) => ({
				remote: worker.userId,
				name: worker.username,
				grants: [
					JSON.stringify(["worker", worker.userId]),
					...[...groups].sort().map((id) => JSON.stringify(["group", id])),
					...[...locations].sort().map((id) => JSON.stringify(["place", id])),
				],
			}))
			.sort((a, b) => a.remote.localeCompare(b.remote));
		return {
			kind: "read",
			owners: byRow,
			workers: members,
			digest: canonicalJsonDigest([ownerDigest, members]),
		} as const;
	} finally {
		if (directory) {
			releaseLocationInventory(directory.places);
			releaseLocationInventory(directory.levels);
		}
	}
}
