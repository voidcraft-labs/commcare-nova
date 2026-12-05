import {
	canonicalTargetIdentity,
	type TargetIdentity,
} from "@/lib/deployment/targetIdentity";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";
import type { KeyedCaseScope } from "@/lib/domain/placements";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { caseKeyMember } from "../migrations/step7-keyed-cases";

type KeyRow = TargetIdentity["keyedCaseIds"][number];

/**
 * Recover the removed members whose retained namespace was the derivation
 * of a known operation. A receipt identifies the complete prior record,
 * including its other kinds of identity. It proves the reconstruction only
 * if every row matches, even when multiple operations shared the old prefix.
 */
export function caseKeysFromImportReceipt(
	appId: string,
	identity: TargetIdentity,
	historic: readonly KeyedCaseScope[],
	removed: readonly KeyedCaseScope[],
	identityDigest: string,
): KeyRow[] | undefined {
	const current = canonicalTargetIdentity(identity);
	if (canonicalJsonDigest(current) === identityDigest) return [];
	const prefixes = new Set([
		...historic.map((scope) => authoredCaseIdPrefix({ appId, ...scope })),
		...current.keyedCaseIds.map(({ prefix }) => prefix),
	]);
	const input = new Map<string, Map<string, KeyRow>>();
	for (const scope of removed) {
		const { operationUuid, caseType } = scope;
		const considered = input.get(operationUuid) ?? new Map<string, KeyRow>();
		const own = authoredCaseIdPrefix({ appId, ...scope });
		for (const prefix of prefixes) {
			if (prefix !== own)
				considered.set(JSON.stringify([caseType, prefix]), {
					operationUuid,
					caseType,
					prefix,
				});
		}
		input.set(operationUuid, considered);
	}
	if (!input.size) return undefined;
	const fixed = current.keyedCaseIds.filter(
		({ operationUuid }) => !input.has(operationUuid),
	);
	for (const row of current.keyedCaseIds)
		input
			.get(row.operationUuid)
			?.set(JSON.stringify([row.caseType, row.prefix]), row);
	let choices: KeyRow[][] = [fixed];
	for (const available of input.values()) {
		if (choices.length * (available.size + 1) > 4096) return undefined;
		choices = choices.flatMap((rows) => [
			rows,
			...Array.from(available.values(), (row) => [...rows, row]),
		]);
	}
	const reconstructed = choices.find(
		(keyedCaseIds) =>
			canonicalJsonDigest(
				canonicalTargetIdentity({
					...current,
					keyedCaseIds,
				}),
			) === identityDigest,
	);
	const historicalMembers = new Set(removed.map(caseKeyMember));
	return reconstructed?.filter((row) =>
		historicalMembers.has(caseKeyMember(row)),
	);
}
