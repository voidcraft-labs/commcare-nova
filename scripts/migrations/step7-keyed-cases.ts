import { z } from "zod";
import type { BlueprintDoc } from "@/lib/domain";
import { isAuthoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";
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
			operationUuid: uuidSchema,
			caseType: z.string().min(1),
			prefix: z.string().refine(isAuthoredCaseIdPrefix),
		}),
	),
});

type Snapshot = Pick<BlueprintDoc, "appId" | "forms">;

/** Recover logical membership from the deployed IDs without moving case rows. */
export function convertKeyedCaseOrigins<T extends Snapshot>(
	snapshot: T,
	facts: z.infer<typeof keyedCaseOriginFactsSchema>,
	context: { appId: string; projectId: string; purpose?: string },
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
	if (new Set(rows.map(({ deploymentId }) => deploymentId)).size !== 1)
		throw new Error(
			"More than one adopted target supplies keyed case origins for this app.",
		);

	const byOperation = new Map(rows.map((row) => [row.operationUuid, row]));
	const scopes = new Map<string, KeyedCaseScope[]>();
	for (const form of Object.values(snapshot.forms)) {
		for (const operation of form.caseOperations ?? []) {
			const row = byOperation.get(operation.uuid);
			if (
				operation.action !== "create" ||
				operation.target.kind !== "new" ||
				operation.target.idFrom === undefined ||
				operation.placement?.kind !== "save-to-case" ||
				row === undefined ||
				operation.caseType !== row.caseType
			)
				continue;
			const members = scopes.get(row.prefix) ?? [];
			members.push({
				formUuid: form.uuid,
				operationUuid: operation.uuid,
				caseType: row.caseType,
			});
			scopes.set(row.prefix, members);
		}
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
						const row = byOperation.get(operation.uuid);
						if (
							row === undefined ||
							operation.placement?.kind !== "save-to-case" ||
							operation.placement.keyedCaseOrigin !== undefined ||
							operation.caseType !== row.caseType
						)
							return operation;
						const members = scopes.get(row.prefix);
						if (
							!members?.some((scope) => scope.operationUuid === operation.uuid)
						)
							return operation;
						return {
							...operation,
							placement: {
								...operation.placement,
								keyedCaseOrigin: {
									caseType: row.caseType,
									prefix: row.prefix,
									...(members.length > 1 && { legacyScopes: members }),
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
