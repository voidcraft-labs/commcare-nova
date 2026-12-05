import {
	canonicalTargetIdentity,
	type TargetIdentity,
} from "@/lib/deployment/targetIdentity";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";
import type { KeyedCaseScope } from "@/lib/domain/placements";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";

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
	const held = new Set(current.keyedCaseIds.map((row) => row.operationUuid));
	const derived = new Map(
		historic.map((scope) => [
			scope.operationUuid,
			authoredCaseIdPrefix({ appId, ...scope }),
		]),
	);
	const prefixes = new Set([
		...derived.values(),
		...current.keyedCaseIds.map(({ prefix }) => prefix),
	]);
	const input = removed.filter(({ operationUuid }) => !held.has(operationUuid));
	if (!input.length || prefixes.size ** input.length > 4096) return undefined;
	let choices: KeyRow[][] = [[]];
	for (const { operationUuid, caseType } of input) {
		const available = Array.from(prefixes, (prefix) => ({
			operationUuid,
			caseType,
			prefix,
		})).filter(({ prefix }) => prefix !== derived.get(operationUuid));
		choices = choices.flatMap((rows) => [
			rows,
			...available.map((row) => [...rows, row]),
		]);
	}
	return choices.find(
		(keyedCaseIds) =>
			canonicalJsonDigest(
				canonicalTargetIdentity({
					...current,
					keyedCaseIds: [...current.keyedCaseIds, ...keyedCaseIds],
				}),
			) === identityDigest,
	);
}
