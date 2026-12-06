import { z } from "zod";
import type { BlueprintDoc } from "@/lib/domain";
import {
	authoredCaseIdPrefix,
	isAuthoredCaseIdPrefix,
} from "@/lib/domain/caseOperationIdentity";
import {
	type CasePlacement,
	type KeyedCaseScope,
	keyedCaseScopeSchema,
} from "@/lib/domain/placements";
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
			ended: z.literal(true).optional(),
			baselineDigest: z.string().nullable().optional(),
			baselineRevision: z.string().regex(/^\d+$/).nullable().optional(),
			baselineRemoteAppId: z.string().nullable().optional(),
			referenceFoldSeq: z.string().regex(/^\d+$/).nullable().optional(),
			priorObservedAt: z.string().optional(),
			priorFromInitialClaim: z.literal(true).optional(),
			operationUuid: uuidSchema,
			caseType: keyedCaseScopeSchema.shape.caseType,
			prefix: z.string().refine(isAuthoredCaseIdPrefix),
		}),
	),
});

type Snapshot = Pick<BlueprintDoc, "appId" | "forms">;
type KeyedCaseOrigin = NonNullable<
	Extract<CasePlacement, { kind: "save-to-case" }>["keyedCaseOrigin"]
>;

export function caseKeyMember({
	operationUuid,
	caseType,
}: Pick<KeyedCaseScope, "operationUuid" | "caseType">): string {
	return JSON.stringify([operationUuid, caseType]);
}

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

export interface RecoveredLegacyCaseKey {
	readonly prefix: string;
	readonly scope: KeyedCaseScope;
	readonly anchor: boolean;
}

/** Recover logical membership from the deployed IDs without moving case rows. */
export function convertKeyedCaseOrigins<T extends Snapshot>(
	snapshot: T,
	facts: z.infer<typeof keyedCaseOriginFactsSchema>,
	context: { appId: string; projectId: string; purpose?: string },
	published: ReadonlyMap<string, Snapshot> = new Map(),
	olderScopes: ReadonlyMap<string, readonly KeyedCaseScope[]> = new Map(),
	retainLegacy?: (keys: readonly RecoveredLegacyCaseKey[]) => void,
): T {
	if (context.purpose === "private-genesis") return snapshot;
	const rows = facts.rows.filter((row) => row.appId === context.appId);
	if (rows.length === 0) return snapshot;
	if (
		snapshot.appId !== context.appId ||
		rows.some((row) => row.projectId !== context.projectId)
	)
		throw new Error(
			"Keyed case origin evidence belongs to a different app or Project.",
		);
	const adopted = rows.filter(
		({ ended, ownership }) => !ended && ownership !== "nova-created",
	);
	if (new Set(adopted.map(({ deploymentId }) => deploymentId)).size > 1)
		throw new Error(
			"More than one adopted target supplies keyed case origins for this app.",
		);

	const currentScopes = heldKeyedScopes(snapshot);
	const scopeKey = ({ formUuid, operationUuid, caseType }: KeyedCaseScope) =>
		JSON.stringify([formUuid, operationUuid, caseType]);
	const current = new Set(currentScopes.map(scopeKey));
	const scopesFor = (mapping: string) => {
		const reference = published.get(mapping);
		const scopes = [
			...(olderScopes.get(mapping) ?? []),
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
	for (const row of rows) {
		if (row.ownership === "nova-created" && !row.baselineDigest) continue;
		const found = byTarget.get(row.mappingId);
		if (found === undefined) byTarget.set(row.mappingId, [row]);
		else found.push(row);
	}
	const candidates = [...byTarget.values()];
	candidates.sort(([left], [right]) => {
		const ended = Number(Boolean(left.ended)) - Number(Boolean(right.ended));
		if (ended !== 0) return ended;
		const owned =
			Number(left.ownership === "nova-created") -
			Number(right.ownership === "nova-created");
		if (owned !== 0) return owned;
		const a = BigInt(left.baselineRevision ?? "-1");
		const b = BigInt(right.baselineRevision ?? "-1");
		return a > b
			? -1
			: a < b
				? 1
				: left.mappingId.localeCompare(right.mappingId);
	});
	const inferred = candidates.map((target) => {
		const byOperation = new Map<string, (typeof target)[number]>();
		const earliest = new Map<string, { observedAt: string; prefix: string }>();
		for (const row of target) {
			const key = caseKeyMember(row);
			// The live key, then the latest authenticated evidence, supplies the
			// wire namespace. Older evidence only qualifies old Preview IDs.
			if (!byOperation.has(key)) byOperation.set(key, row);
			if (row.priorObservedAt === undefined) continue;
			const prior = earliest.get(key);
			if (
				prior?.observedAt === row.priorObservedAt &&
				prior.prefix !== row.prefix
			)
				throw new Error(
					"Historical HQ sources disagree on a case key at the same time.",
				);
			if (prior === undefined || row.priorObservedAt < prior.observedAt)
				earliest.set(key, {
					observedAt: row.priorObservedAt,
					prefix: row.prefix,
				});
		}
		const observedPrefixes = new Set(target.map(({ prefix }) => prefix));
		const groups = new Map<string, KeyedCaseScope[]>();
		const legacy = new Map<
			string,
			{ members: KeyedCaseScope[]; anchor?: KeyedCaseScope }
		>();
		for (const member of scopesFor(target[0].mappingId)) {
			const override = byOperation.get(caseKeyMember(member));
			const fallback = derived(member);
			const prefix =
				override !== undefined
					? override.prefix
					: observedPrefixes.has(fallback)
						? fallback
						: undefined;
			if (prefix === undefined) continue;
			const group = groups.get(prefix) ?? [];
			group.push(member);
			groups.set(prefix, group);
			const legacyPrefix =
				earliest.get(caseKeyMember(member))?.prefix ?? prefix;
			const old = legacy.get(legacyPrefix) ?? { members: [] };
			old.members.push(member);
			if (legacyPrefix === fallback) old.anchor = member;
			legacy.set(legacyPrefix, old);
		}
		return { target, groups, legacy };
	});
	// The same exact wire prefix can acquire more members in a later publication.
	// A member missing from an older publication supplies no conflicting ID.
	const membership = new Map<
		string,
		{ members: Map<string, KeyedCaseScope>; anchor?: KeyedCaseScope }
	>();
	for (const { legacy } of inferred) {
		for (const [prefix, { anchor, members }] of legacy) {
			const union = membership.get(prefix) ?? {
				members: new Map<string, KeyedCaseScope>(),
				anchor: undefined,
			};
			for (const member of members) union.members.set(scopeKey(member), member);
			if (anchor !== undefined) union.anchor = anchor;
			membership.set(prefix, union);
		}
	}
	if (retainLegacy) {
		const keys = [...membership].flatMap(([prefix, { members, anchor }]) =>
			[...members].map(([key, scope]) => ({
				prefix,
				scope,
				anchor: anchor !== undefined && key === scopeKey(anchor),
			})),
		);
		retainLegacy(keys);
	}

	const origins = new Map<string, KeyedCaseOrigin>();
	for (const { groups, target } of inferred) {
		for (const [prefix, observedMembers] of groups) {
			const union = membership.get(prefix);
			const members = [...(union?.members.values() ?? [])].sort((left, right) =>
				scopeKey(left).localeCompare(scopeKey(right)),
			);
			const shared =
				observedMembers.length > 1 ||
				members.length > 1 ||
				observedMembers.some((member) => !union?.members.has(scopeKey(member)));
			if (!shared && target[0].ownership === "nova-created") continue;
			for (const member of observedMembers) {
				const key = scopeKey(member);
				if (!current.has(key)) continue;
				const earlier = origins.get(key);
				if (earlier?.legacyScopes !== undefined || earlier?.newNamespace) {
					if (
						shared &&
						(earlier.prefix !== prefix ||
							!sameMembers(earlier.legacyScopes ?? [], members))
					)
						throw new Error(
							"Publications disagree on which form changes use the same case key.",
						);
					continue;
				}
				if (earlier !== undefined && !shared) continue;
				origins.set(key, {
					caseType: member.caseType,
					prefix,
					...(shared &&
						(members.length
							? { legacyScopes: members }
							: { newNamespace: true as const })),
					...(shared &&
						union?.anchor !== undefined && { legacyAnchor: union.anchor }),
				});
			}
		}
	}
	if (origins.size === 0) return snapshot;
	const forms = Object.fromEntries(
		Object.entries(snapshot.forms).map(([uuid, form]) => {
			if (form.caseOperations === undefined) return [uuid, form];
			return [
				uuid,
				{
					...form,
					caseOperations: form.caseOperations.map((operation) => {
						if (
							operation.placement?.kind !== "save-to-case" ||
							operation.placement.keyedCaseOrigin !== undefined ||
							operation.caseType === undefined
						)
							return operation;
						const origin = origins.get(
							scopeKey({
								formUuid: form.uuid,
								operationUuid: operation.uuid,
								caseType: operation.caseType,
							}),
						);
						if (origin === undefined) return operation;
						return {
							...operation,
							placement: {
								...operation.placement,
								keyedCaseOrigin: origin,
							},
						};
					}),
				},
			];
		}),
	);
	return { ...snapshot, forms };
}

function sameMembers(
	left: readonly KeyedCaseScope[],
	right: readonly KeyedCaseScope[],
) {
	return (
		left.length === right.length &&
		left.every(
			(scope, index) =>
				scope.formUuid === right[index].formUuid &&
				scope.operationUuid === right[index].operationUuid &&
				scope.caseType === right[index].caseType,
		)
	);
}
