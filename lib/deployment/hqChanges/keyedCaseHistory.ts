import "server-only";

import { sql, type Transaction } from "kysely";
import type { AppDatabase } from "@/lib/db/pg";
import {
	type KeyedCaseScope,
	keyedCaseScopeSchema,
	saveToCasePlacementSchema,
} from "@/lib/domain/placements";
import { type Uuid, uuidSchema } from "@/lib/domain/uuid";

export interface RetainedKeyNamespaces {
	readonly aliases: ReadonlyMap<string, string>;
	/** Only the logical labels are shared across this app's targets. */
	readonly occupied: ReadonlySet<string>;
	readonly scopes: ReadonlyMap<string, readonly KeyedCaseScope[]>;
	readonly anchors: ReadonlyMap<string, KeyedCaseScope>;
	readonly memberships: ReadonlyMap<
		Uuid,
		{ readonly prefix: string; readonly caseType: string }
	>;
	readonly fresh: ReadonlySet<string>;
}

const originSchema = saveToCasePlacementSchema.shape.keyedCaseOrigin.unwrap();

/** A retired case key can return in a later HQ save. Read the previously
 * admitted placement from this app's immutable holds and fold starts. The
 * current document and deployment alone only identify the latest key. */
export async function readRetainedKeyNamespaces(
	db: Transaction<AppDatabase>,
	appId: string,
	through: number,
	target?: { deploymentId: string; remoteAppId: string },
): Promise<RetainedKeyNamespaces> {
	const { rows } = await sql<{
		form: string;
		operation: string;
		origin: unknown;
	}>`
		WITH positions AS (
			SELECT b.seq, form.key AS form, step.value ->> 'uuid' AS operation,
				step.value #> '{placement,keyedCaseOrigin}' AS origin
			FROM app_change_fold_baselines AS b
			CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(b.snapshot -> 'forms') = 'object'
				THEN b.snapshot -> 'forms' ELSE '{}'::jsonb END) AS form
			CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(form.value -> 'caseOperations') = 'array'
				THEN form.value -> 'caseOperations' ELSE '[]'::jsonb END) AS step
			WHERE b.app_id = ${appId} AND b.seq <= ${through}
				AND step.value ->> 'action' = 'create'
			UNION ALL
			SELECT c.seq, hold.value ->> 'formUuid', hold.value ->> 'operationUuid',
				hold.value #> '{placement,keyedCaseOrigin}'
			FROM app_changes AS c
			CROSS JOIN LATERAL jsonb_array_elements(c.mutations) AS mutation
			CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN mutation.value ->> 'kind' = 'holdPlacements'
				THEN mutation.value -> 'holds' ELSE NULL END) AS hold
			WHERE c.app_id = ${appId} AND c.seq <= ${through}
				AND c.kind IN ('hq-changes', 'blueprint-migration', 'publish-placement', 'project-move')
				AND mutation.value ->> 'kind' = 'holdPlacements' AND hold.value ->> 'target' = 'case-operation'
		)
		SELECT form, operation, origin FROM positions WHERE origin IS NOT NULL
		ORDER BY seq, form, operation
	`.execute(db);
	const scopes = new Map<string, Map<string, KeyedCaseScope>>();
	const anchors = new Map<string, KeyedCaseScope>();
	const memberships = new Map<Uuid, { prefix: string; caseType: string }>();
	const fresh = new Set<string>();
	const memberKey = ({ formUuid, operationUuid, caseType }: KeyedCaseScope) =>
		JSON.stringify([formUuid, operationUuid, caseType]);
	const legacy = await db
		.selectFrom("app_recovered_case_keys")
		.select(["form_uuid", "operation_uuid", "case_type", "prefix", "anchor"])
		.where("app_id", "=", appId)
		.orderBy(["prefix", "form_uuid", "operation_uuid", "case_type"])
		.execute();
	for (const row of legacy) {
		const scope = {
			formUuid: uuidSchema.parse(row.form_uuid),
			operationUuid: uuidSchema.parse(row.operation_uuid),
			caseType: row.case_type,
		};
		const members = scopes.get(row.prefix) ?? new Map();
		members.set(memberKey(scope), scope);
		scopes.set(row.prefix, members);
		if (row.anchor) anchors.set(row.prefix, scope);
		memberships.set(scope.operationUuid, {
			prefix: row.prefix,
			caseType: scope.caseType,
		});
	}

	for (const [prefix, members] of scopes)
		if (members.size === 1 && !anchors.has(prefix)) {
			const [scope] = members.values();
			anchors.set(prefix, scope);
		}

	const observedLabels = await db
		.selectFrom("app_hq_case_key_aliases as key")
		.innerJoin(
			"app_deployments as deployment",
			"deployment.id",
			"key.deployment_id",
		)
		.select("key.local_prefix")
		.where("deployment.app_id", "=", appId)
		.distinct()
		.execute();
	const aliases = new Map<string, string>();
	if (target) {
		const observations = await db
			.selectFrom("app_hq_case_key_aliases")
			.select(["wire_prefix", "local_prefix", "original_scope"])
			.where("deployment_id", "=", target.deploymentId)
			.where("remote_app_id", "=", target.remoteAppId)
			.execute();
		for (const { wire_prefix, local_prefix, original_scope } of observations) {
			aliases.set(wire_prefix, local_prefix);
			if (original_scope === null) continue;
			const scope = keyedCaseScopeSchema.parse(original_scope);
			const members = scopes.get(local_prefix) ?? new Map();
			members.set(memberKey(scope), scope);
			scopes.set(local_prefix, members);
			anchors.set(local_prefix, scope);
			memberships.set(scope.operationUuid, {
				prefix: local_prefix,
				caseType: scope.caseType,
			});
		}
	}

	for (const row of rows) {
		const origin = originSchema.parse(row.origin);
		const scope = {
			formUuid: uuidSchema.parse(row.form),
			operationUuid: uuidSchema.parse(row.operation),
			caseType: origin.caseType,
		};
		const { prefix } = origin;
		memberships.set(scope.operationUuid, { prefix, caseType: scope.caseType });
		let members = scopes.get(prefix);
		if (members === undefined) {
			members = new Map();
			scopes.set(prefix, members);
			if (origin.newNamespace) fresh.add(prefix);
			if (!origin.newNamespace && origin.legacyScopes === undefined) {
				members.set(memberKey(scope), scope);
				anchors.set(prefix, scope);
			}
		}
		if (origin.legacyAnchor !== undefined && !anchors.has(prefix))
			anchors.set(prefix, origin.legacyAnchor);
		for (const legacy of origin.legacyScopes ?? [])
			members.set(memberKey(legacy), legacy);
	}
	return {
		aliases,
		occupied: new Set(observedLabels.map(({ local_prefix }) => local_prefix)),
		scopes: new Map(
			[...scopes].map(([key, members]) => [key, [...members.values()]]),
		),
		anchors,
		memberships,
		fresh,
	};
}
