/**
 * Shared drift computation for the scan-then-migrate pair
 * (`scan-schema-drift.ts` / `migrate-schema-drift.ts`).
 *
 * Derived property typing changed what `case_type_schemas` rows and
 * expression indexes are built FROM: `buildCaseTypeMap` reads the
 * materializable effective view (writer-derived `data_type`s filled),
 * where stored rows for pre-derivation apps were materialized from
 * the raw catalog (untyped declarations collapsed to `text`). The
 * runtime converges a row only when some later edit touches its case
 * type's diff — and `classifyCaseTypeChanges` diffs prior-vs-
 * prospective views that BOTH already carry the derived types, so
 * the stored-vs-derived delta is invisible to it. This module makes
 * that delta explicit: compare each stored schema row against the
 * freshly-derived one, property by property.
 *
 * Drift classes per case type:
 *   - `missingRow` — no stored row at all (the app predates schema
 *     materialization for this type); a plain re-sync creates it.
 *   - `added` — property in the derived schema only. No stored row
 *     can carry values for it (`additionalProperties: false`
 *     rejected writes), so a plain re-sync suffices.
 *   - `removed` — property in the stored row only (a declaration
 *     since deleted without a schema sync). Plain re-sync drops it.
 *   - `refined` — both sides carry the property, the DOMAIN type is
 *     unchanged, only the spec detail differs (an option-set edit, a
 *     bounds tweak). No per-row cast needed; plain re-sync converges.
 *   - `retyped` — both sides carry the property with different
 *     domain types. Rows may hold values in the OLD shape, so the
 *     migrate script runs `applySchemaChange` with a `retype` change
 *     — per-row cast, uncastable values parked.
 *   - `unresolvable` — a stored spec this module can't invert to a
 *     `CasePropertyDataType` (schema drift from a future/foreign
 *     writer). Reported for an owner decision; never auto-migrated.
 */

import type { Kysely } from "kysely";
import type { Database } from "../../lib/case-store/postgres/connection";
import { buildCaseTypeMap } from "../../lib/case-store/store";
import { type PersistableDoc, USERCASE_CASE_TYPE } from "../../lib/domain";
import {
	type CasePropertyDataType,
	casePropertyDataTypes,
} from "../../lib/domain/casePropertyTypes";
import {
	type CaseTypePropertyJsonSchema,
	caseTypeToJsonSchema,
	schemaForDataType,
} from "../../lib/domain/expression/jsonSchema";

export interface RetypedProperty {
	readonly property: string;
	readonly fromType: CasePropertyDataType;
	readonly toType: CasePropertyDataType;
	readonly fromSpec: string;
	readonly toSpec: string;
}

/** Spec strings are canonical (sorted-key) JSON, ready to print. */
export interface RefinedProperty {
	readonly property: string;
	readonly fromSpec: string;
	readonly toSpec: string;
}

/**
 * A stored spec no current schema arm emits. The spec itself is the
 * owner's decision input, so it rides along in canonical JSON.
 */
export interface UnresolvableProperty {
	readonly property: string;
	readonly storedSpec: string;
}

export interface CaseTypeDrift {
	readonly caseType: string;
	readonly missingRow: boolean;
	readonly added: readonly string[];
	readonly removed: readonly string[];
	readonly refined: readonly RefinedProperty[];
	readonly retyped: readonly RetypedProperty[];
	readonly unresolvable: readonly UnresolvableProperty[];
}

const DATE_SCHEMA = canonicalJson(schemaForDataType("date"));

/**
 * Invert a stored per-property JSON Schema spec back to the
 * `CasePropertyDataType` that emitted it — the inverse of
 * `propertyToSchema` in `lib/domain/expression/jsonSchema.ts`, widened
 * to the LEGACY stored shape: rows written while the generator still
 * emitted option-value enums carry `enum`, and reading it keeps a
 * legacy select row inverting to `single_select` — so the enum-drop
 * classifies as a refinement (spec re-sync) rather than a spurious
 * text→single_select retype. Current selects carry `x-novaDataType`;
 * a bare string is text. Date can carry either the old format guard or
 * the canonical union that also admits a present empty string. This is diagnostic classification, not admission
 * of a historical schema to the current runtime: the repair writer still
 * requires its exact canonical stored-schema decoder. Returns `undefined`
 * for a spec no arm ever emitted.
 */
function dataTypeFromSpec(
	spec: CaseTypePropertyJsonSchema & { enum?: readonly string[] },
): CasePropertyDataType | undefined {
	if (!("type" in spec)) {
		return casePropertyDataTypes.find(
			(type) => canonicalJson(spec) === canonicalJson(schemaForDataType(type)),
		);
	}
	switch (spec.type) {
		case "integer":
			return "int";
		case "number":
			return "decimal";
		case "array":
			return "multi_select";
		case "string": {
			if (spec.anyOf !== undefined)
				return canonicalJson(spec) === DATE_SCHEMA ? "date" : undefined;
			if (spec["x-novaDataType"] === "single_select" || spec.enum !== undefined)
				return "single_select";
			if (spec.pattern !== undefined) return "geopoint";
			switch (spec.format) {
				case undefined:
					return "text";
				case "date":
					return "date";
				case "time":
					return "time";
				case "date-time":
					return "datetime";
				default:
					return undefined;
			}
		}
		default:
			return undefined;
	}
}

/**
 * Canonical (sorted-key) JSON for spec comparison. Postgres JSONB
 * does not preserve object key order — a spec written as
 * `{"type":"string","enum":[...]}` reads back `{"enum":[...],
 * "type":"string"}` — so a plain `JSON.stringify` equality flags
 * every multi-key spec as drifted forever. Array order (an enum's
 * option sequence) IS meaningful and stays as-is.
 */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(canonicalJson).join(",")}]`;
	}
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
		return `{${entries.join(",")}}`;
	}
	return JSON.stringify(value);
}

/**
 * Compare an app's stored `case_type_schemas` rows against the
 * schemas its blueprint derives today. Read-only. Returns one entry
 * per case type that drifts; an in-sync app returns `[]`.
 */
export async function computeSchemaDrift(
	db: Kysely<Database>,
	appId: string,
	blueprint: PersistableDoc,
): Promise<CaseTypeDrift[]> {
	const storedRows = await db
		.selectFrom("case_type_schemas")
		.select(["case_type", "schema", "linked_properties"])
		.where("app_id", "=", appId)
		.where("is_active", "=", true)
		.execute();
	return compareStoredSchemas(
		blueprint,
		new Map(storedRows.map((r) => [r.case_type, r.schema])),
		new Map(storedRows.map((r) => [r.case_type, r.linked_properties])),
	);
}

/**
 * `computeSchemaDrift`'s comparison over rows already read: each active
 * stored schema, by case type, against the schema `blueprint` derives.
 * Pure, so a caller holding the rows in memory gets the same answer the
 * drift scan and the drift writer get.
 */
export function compareStoredSchemas(
	blueprint: PersistableDoc,
	storedByType: ReadonlyMap<string, unknown>,
	linkedProperties: ReadonlyMap<string, readonly string[]>,
): CaseTypeDrift[] {
	const drifts: CaseTypeDrift[] = [];
	// The catalog the storage boundary writes rows from, so the worker's own
	// case is compared against `usercaseCaseType` even where a document also
	// declares a `commcare-user` entry. Its row is made by the first sync that
	// touches it, so an app with none has nothing to converge.
	for (const ct of buildCaseTypeMap(blueprint).values()) {
		const desired = caseTypeToJsonSchema(ct);
		const stored = storedByType.get(ct.name);
		if (stored === undefined && ct.name === USERCASE_CASE_TYPE) continue;
		if (stored === undefined) {
			drifts.push({
				caseType: ct.name,
				missingRow: true,
				added: Object.keys(desired.properties),
				removed: [],
				refined: [],
				retyped: [],
				unresolvable: [],
			});
			continue;
		}

		const storedProps =
			(stored as { properties?: Record<string, unknown> }).properties ?? {};
		const added: string[] = [];
		const removed: string[] = [];
		const refined: RefinedProperty[] = [];
		const retyped: RetypedProperty[] = [];
		const unresolvable: UnresolvableProperty[] = [];

		for (const [name, desiredSpec] of Object.entries(desired.properties)) {
			if (!Object.hasOwn(storedProps, name)) {
				added.push(name);
				continue;
			}
			const storedSpec = storedProps[name];
			const fromSpec = canonicalJson(storedSpec);
			const toSpec = canonicalJson(desiredSpec);
			if (fromSpec === toSpec) continue;
			const fromType = dataTypeFromSpec(
				storedSpec as CaseTypePropertyJsonSchema,
			);
			// An untyped derived entry validates as plain text, so a
			// stored typed spec LOOSENING to it is still a per-row cast
			// (a stored JSON number must stringify, or the row fails AJV
			// on its next update) — collapse absent to `text`, the same
			// value-semantics rule `effectiveDataType` applies.
			const toType =
				ct.properties.find((p) => p.name === name)?.data_type ?? "text";
			if (fromType === undefined) {
				unresolvable.push({ property: name, storedSpec: fromSpec });
				continue;
			}
			if (fromType === toType) {
				refined.push({ property: name, fromSpec, toSpec });
				continue;
			}
			retyped.push({ property: name, fromType, toType, fromSpec, toSpec });
		}
		for (const name of Object.keys(storedProps)) {
			if (linkedProperties.get(ct.name)?.includes(name)) continue;
			if (!Object.hasOwn(desired.properties, name)) removed.push(name);
		}

		if (
			added.length === 0 &&
			removed.length === 0 &&
			refined.length === 0 &&
			retyped.length === 0 &&
			unresolvable.length === 0
		) {
			continue;
		}
		drifts.push({
			caseType: ct.name,
			missingRow: false,
			added,
			removed,
			refined,
			retyped,
			unresolvable,
		});
	}
	return drifts;
}
