import "server-only";

import { sql, type Transaction } from "kysely";
import type { AppDatabase } from "@/lib/db/pg";
import {
	authoredCaseIdPrefix,
	caseIdScopeWithOrigin,
} from "@/lib/domain/caseOperationIdentity";
import {
	type KeyedCaseScope,
	saveToCasePlacementSchema,
} from "@/lib/domain/placements";
import { uuidSchema } from "@/lib/domain/uuid";

export interface RetainedKeyNamespaces {
	readonly wireNames: ReadonlyMap<string, string>;
	readonly scopes: ReadonlyMap<string, readonly KeyedCaseScope[]>;
	readonly anchors: ReadonlyMap<string, KeyedCaseScope>;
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
	const wireNames = new Map<string, string>();
	const scopes = new Map<string, Map<string, KeyedCaseScope>>();
	const anchors = new Map<string, KeyedCaseScope>();
	const fresh = new Set<string>();
	const memberKey = ({ formUuid, operationUuid, caseType }: KeyedCaseScope) =>
		JSON.stringify([formUuid, operationUuid, caseType]);
	for (const row of rows) {
		const origin = originSchema.parse(row.origin);
		const scope = {
			formUuid: uuidSchema.parse(row.form),
			operationUuid: uuidSchema.parse(row.operation),
			caseType: origin.caseType,
		};
		const { prefix } = origin;
		const wireName = authoredCaseIdPrefix(
			caseIdScopeWithOrigin({ appId, ...scope }, origin),
		);
		if (!wireNames.has(wireName)) wireNames.set(wireName, prefix);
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
		wireNames,
		scopes: new Map(
			[...scopes].map(([key, members]) => [key, [...members.values()]]),
		),
		anchors,
		fresh,
	};
}
