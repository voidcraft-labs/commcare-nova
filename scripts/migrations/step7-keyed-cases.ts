import { z } from "zod";
import type { BlueprintDoc } from "@/lib/domain";
import {
	authoredCaseIdPrefix,
	isAuthoredCaseIdPrefix,
} from "@/lib/domain/caseOperationIdentity";
import type { KeyedCaseScope } from "@/lib/domain/placements";
import { uuidSchema } from "@/lib/domain/uuid";

export const keyedCaseOriginFactsSchema = z.strictObject({
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	rows: z.array(
		z.strictObject({
			appId: z.string().min(1),
			projectId: z.string().min(1),
			deploymentId: uuidSchema,
			mappingId: uuidSchema,
			mappingToken: uuidSchema,
			ownership: z.enum(["adopted", "nova-created"]).optional(),
			baselineDigest: z.string().nullable().optional(),
			baselineRevision: z.string().regex(/^\d+$/).nullable().optional(),
			baselineRemoteAppId: z.string().nullable().optional(),
			referenceFoldSeq: z.string().regex(/^\d+$/).nullable().optional(),
			operationUuid: uuidSchema,
			caseType: z.string().min(1),
			prefix: z.string().refine(isAuthoredCaseIdPrefix),
		}),
	),
});

type Snapshot = Pick<BlueprintDoc, "appId" | "forms">;

export function heldKeyedScopes(snapshot: Snapshot): KeyedCaseScope[] {
	return Object.values(snapshot.forms).flatMap((form) =>
		(form.caseOperations ?? []).flatMap((operation) =>
			operation.action === "create" &&
			operation.target.kind === "new" &&
			operation.target.idFrom !== undefined &&
			operation.placement?.kind === "save-to-case"
				? [
						{
							formUuid: form.uuid,
							operationUuid: operation.uuid,
							caseType: operation.caseType,
						},
					]
				: [],
		),
	);
}

/** Recover logical membership from the deployed IDs without moving case rows. */
export function convertKeyedCaseOrigins<T extends Snapshot>(
	snapshot: T,
	facts: z.infer<typeof keyedCaseOriginFactsSchema>,
	context: { appId: string; projectId: string; purpose?: string },
	published: ReadonlyMap<string, Snapshot> = new Map(),
	olderAnchors: ReadonlyMap<string, readonly KeyedCaseScope[]> = new Map(),
): T {
	if (context.purpose === "private-genesis") return snapshot;
	let rows = facts.rows.filter((row) => row.appId === context.appId);
	if (rows.length === 0) return snapshot;
	if (
		snapshot.appId !== context.appId ||
		rows.some((row) => row.projectId !== context.projectId)
	)
		throw new Error(
			"Keyed case origin evidence belongs to a different app or Project.",
		);
	const adopted = rows.filter(({ ownership }) => ownership !== "nova-created");
	if (new Set(adopted.map(({ deploymentId }) => deploymentId)).size > 1)
		throw new Error(
			"More than one adopted target supplies keyed case origins for this app.",
		);

	const currentScopes = heldKeyedScopes(snapshot);
	const scopeKey = ({ formUuid, operationUuid, caseType }: KeyedCaseScope) =>
		JSON.stringify([formUuid, operationUuid, caseType]);
	const current = new Set(currentScopes.map(scopeKey));
	const scopesFor = (deployment: string) => {
		const reference = published.get(deployment);
		const scopes = [
			...(olderAnchors.get(deployment) ?? []),
			...(reference === undefined ? [] : heldKeyedScopes(reference)),
			...currentScopes,
		];
		return [
			...new Map(scopes.map((scope) => [scopeKey(scope), scope])).values(),
		];
	};
	const derived = (scope: KeyedCaseScope) =>
		authoredCaseIdPrefix({ appId: context.appId, ...scope });
	const byTarget = new Map<string, typeof rows>();
	for (const row of adopted.length > 0 ? adopted : rows) {
		if (row.ownership === "nova-created" && !row.baselineDigest) continue;
		const found = byTarget.get(row.deploymentId);
		if (found === undefined) byTarget.set(row.deploymentId, [row]);
		else found.push(row);
	}
	const candidates = [...byTarget.values()].filter(
		(target) =>
			adopted.length > 0 ||
			target.some(
				(row) =>
					scopesFor(row.deploymentId).some(
						(scope) =>
							scope.operationUuid !== row.operationUuid &&
							derived(scope) === row.prefix,
					) ||
					target.some(
						(other) =>
							other.operationUuid !== row.operationUuid &&
							other.prefix === row.prefix,
					),
			),
	);
	candidates.sort(([left], [right]) => {
		const a = BigInt(left.baselineRevision ?? "-1");
		const b = BigInt(right.baselineRevision ?? "-1");
		return a > b
			? -1
			: a < b
				? 1
				: left.deploymentId.localeCompare(right.deploymentId);
	});
	rows = candidates[0] ?? [];
	if (rows.length === 0) return snapshot;
	const byOperation = new Map(rows.map((row) => [row.operationUuid, row]));
	const anchored = new Map<string, KeyedCaseScope>();
	const scopes = new Map<string, KeyedCaseScope[]>();
	const prefixes = new Map<string, string>();
	const observedPrefixes = new Set(rows.map(({ prefix }) => prefix));
	for (const member of scopesFor(rows[0].deploymentId)) {
		const override = byOperation.get(member.operationUuid);
		const fallback = derived(member);
		const prefix =
			override?.caseType === member.caseType
				? override.prefix
				: override === undefined && fallback && observedPrefixes.has(fallback)
					? fallback
					: undefined;
		if (prefix === undefined) continue;
		if (current.has(scopeKey(member)))
			prefixes.set(member.operationUuid, prefix);
		const members = scopes.get(prefix);
		if (members === undefined) scopes.set(prefix, [member]);
		else members.push(member);
		if (prefix === fallback) anchored.set(prefix, member);
	}
	for (const members of scopes.values())
		members.sort((left, right) => {
			const a = `${left.formUuid}:${left.operationUuid}:${left.caseType}`;
			const b = `${right.formUuid}:${right.operationUuid}:${right.caseType}`;
			return a < b ? -1 : a > b ? 1 : 0;
		});
	const forms = Object.fromEntries(
		Object.entries(snapshot.forms).map(([uuid, form]) => {
			if (form.caseOperations === undefined) return [uuid, form];
			return [
				uuid,
				{
					...form,
					caseOperations: form.caseOperations.map((operation) => {
						const prefix = prefixes.get(operation.uuid);
						if (
							prefix === undefined ||
							operation.placement?.kind !== "save-to-case" ||
							operation.placement.keyedCaseOrigin !== undefined ||
							operation.caseType === undefined
						)
							return operation;
						const members = scopes.get(prefix);
						if (
							members === undefined ||
							(rows[0]?.ownership === "nova-created" && members.length < 2)
						)
							return operation;
						const anchor = anchored.get(prefix);
						return {
							...operation,
							placement: {
								...operation.placement,
								keyedCaseOrigin: {
									caseType: operation.caseType,
									prefix,
									...(members.length > 1 && {
										legacyScopes: members,
										...(anchor !== undefined && { legacyAnchor: anchor }),
									}),
								},
							},
						};
					}),
				},
			];
		}),
	);
	return { ...snapshot, forms };
}
