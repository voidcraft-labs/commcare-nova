import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import type { CaseIndexRow, CaseStore, DeviceCaseDatabase } from "./store";

type LinkTarget = Pick<
	CaseIndexRow,
	"ancestor_id" | "relationship" | "target_case_type"
>;
export type AliasLinkWitnesses = Readonly<
	Record<string, Readonly<Record<string, string>>>
>;

export function aliasLinkDigest(link: LinkTarget): string {
	return canonicalJsonDigest([
		link.ancestor_id,
		link.relationship,
		link.target_case_type,
	]);
}

/** An entry can hold a lexical edge that has no physical equivalent after
 * HQ combined two case IDs. Remember the physical edge independently so a
 * later unrelated relink can still invalidate a stale opening. */
export async function readAliasLinkWitnesses(
	store: Pick<CaseStore, "readCaseDatabasePatch">,
	appId: string,
	device: DeviceCaseDatabase,
): Promise<AliasLinkWitnesses | undefined> {
	const ids = [
		...new Set(
			device.rows.flatMap((row) =>
				row.deviceReceivedCaseId === undefined
					? []
					: [row.deviceReceivedCaseId],
			),
		),
	];
	if (ids.length === 0) return undefined;
	const live = await store.readCaseDatabasePatch({ appId, caseIds: ids });
	const byCase = new Map<string, Map<string, string>>();
	for (const row of live.rows) byCase.set(row.case_id, new Map());
	for (const edge of live.indices)
		if (edge.depth === 1)
			byCase.get(edge.case_id)?.set(edge.identifier, aliasLinkDigest(edge));
	return Object.fromEntries(
		[...byCase].map(([id, links]) => [id, Object.fromEntries(links)]),
	);
}
