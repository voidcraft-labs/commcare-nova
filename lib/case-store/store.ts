// lib/case-store/store.ts
//
// The `CaseStore` / `SchemaCaseStore` interfaces and their row / arg /
// result types — the type contracts the implementation
// (`./postgres/store.ts`) and the factories (`./projectContext.ts`)
// both depend on. This module imports from neither.
//
// Architectural contract: two interfaces, one implementation.
// `SchemaCaseStore` is the actor-free schema-change slice (app-scoped
// `applySchemaChange`); `CaseStore extends
// SchemaCaseStore` adds the tenant-bound read/write surface.
// `withProjectContext(projectId, actorUserId, ownerId)` binds the Project at
// construction so every read/write inherits the
// `WHERE project_id = <bound>` filter automatically and every insert
// stamps the new case's `owner_id = <owner>` (the CommCare case-owner —
// the reserved axis future location-based access carves on, distinct
// from the Project tenant filter); `withSchemaContext()` binds no Project at
// construction, but every schema write dynamically fences the app's current
// Project placement in its transaction.
//
// Methods take their narrow dependency directly: predicate / sort /
// calculated-column compilation needs the case-type schema map; the
// sample-data path needs one `CaseType` definition. Callers convert
// `BlueprintDoc → ReadonlyMap<string, CaseType>` at the boundary via
// `buildCaseTypeMap` so the interface stays decoupled from the full
// blueprint shape.

import type { Insertable, Selectable, Transaction } from "kysely";
import {
	type BlueprintDoc,
	CASE_CLAIM_CASE_TYPE,
	type CasePropertyDataType,
	type CaseType,
	type Column,
	caseClaimCaseType,
	effectiveWorkerCaseType,
	isStandardCaseListProperty,
	materializableCaseTypes,
	USERCASE_CASE_TYPE,
	type Uuid,
} from "@/lib/domain";
import type {
	CaseTileConnectionPredicate,
	CaseTileConnectionTest,
} from "@/lib/domain/caseTileConnectionTest";
import type { SearchInputDecl } from "@/lib/domain/expression/context";
import type {
	CaseFilterReading,
	CaseQueryReading,
} from "@/lib/domain/expression/temporalType";
import type {
	Expression as DomainExpression,
	RelationPath,
	RelationStep,
} from "@/lib/domain/expression/types";
import { UnrepresentableSearchResultTextError } from "./errors";
import type { LookupTableSchemas } from "./sql/compileLookup";
import type { SearchResultStorage, TermBindings } from "./sql/compileTerm";
import type {
	CaseIndicesTable,
	CasesTable,
	Database,
	JsonObject,
	JsonValue,
} from "./sql/database";
import type {
	ApplySubmissionArgs,
	SubmissionEnvelopeResult,
} from "./submission";

/**
 * Calculated-column projection arm — the `kind: "calculated"` slice of
 * the authoring `Column` discriminated union. The case-store's
 * `query` accepts arrays of this arm directly so callers pass the
 * same column entries the editor authors without an intermediate
 * shape conversion. The `uuid` is the SELECT alias key
 * (`__nova_calc__<uuid>`); the `expression` is the per-row
 * `DomainExpression` the SQL emitter compiles into a projection.
 */
type CalculatedDisplayColumn = Extract<Column, { kind: "calculated" }>;
export type CalculatedColumn = (
	| CalculatedDisplayColumn
	| Pick<CalculatedDisplayColumn, "uuid" | "expression">
) & {
	/** The worker’s submitted values, available only to this Results column. */
	readonly resultSearchAnswers?: ReadonlyMap<Uuid, string | null>;
	/** The Results arm of a roster test printed on a local case. It has
	 * the same printed comparisons but no submitted answers. */
	readonly localResultCalculation?: true;
};

/** One value a case list reads off another case (`QueryArgs.related`). */
export interface RelatedRead {
	readonly showOwner?: "name";
	/** A distance cell derives its label from this source and the same fix the query sorts with. */
	readonly display?: "distance";
	/** The list's filter can read rounded metres even when this distance
	 * field has no rank in the current order. */
	readonly distanceSortId?: string;
	readonly uuid: string;
	readonly expression: DomainExpression;
}

// Row shapes derived from the Kysely Database type. `Selectable`
// strips `ColumnType<S, I, U>` to the read shape; `Insertable`
// drops database-generated columns (e.g. `case_id`'s `DEFAULT
// uuidv7()`). Deriving from the table interface keeps these row
// types in lockstep with the schema.

/**
 * The shape of a `cases` row as Postgres returns it. `project_id` is
 * omitted — it is the tenant key, never surfaced on a row (no consumer
 * reads it; the store binds it). `owner_id` stays — it is the CommCare
 * case-owner (the future location-access axis), a real row field.
 */
export type PrivateCaseColumn =
	| "project_id"
	| "index_history_complete"
	| "cleared_index_identifiers"
	| "worker_profile_origin_id";
/** One completed search and the records the worker chose from it. Its query
 * is composed on the server from the authorized document and worker. */
export interface SearchClaimSelection {
	/** An earlier datum must still be a selectable record. It authorizes no claim of its own. */
	readonly prerequisite?: true;
	readonly query: QueryArgs;
	readonly caseIds: readonly string[];
}

/** The order and membership of a larger Search selection come from its
 * sealed worker selection. The claim rechecks the search in its transaction. */
export interface SealedSearchClaimSelection {
	readonly prerequisite?: true;
	readonly audience: import("./postgres/previewCaseSelections").PreviewSelectionAudience;
	readonly id: Uuid;
	readonly revision: Uuid;
	readonly maximum: number;
	readonly query: QueryArgs;
}

export interface ClaimCasesArgs {
	readonly appId: string;
	readonly caseIds: readonly string[];
	/** Supplied by every search consumer. A separately authorized entry point has its own admission. */
	readonly fromSearches?: readonly SearchClaimSelection[];
	readonly sealedSearches?: readonly SealedSearchClaimSelection[];
	readonly entryPointRestoreScope?: RestoreScope;
	readonly endpointArguments?: readonly {
		readonly audience: import("./postgres/previewCaseSelections").EndpointArgumentAudience;
		readonly id: Uuid;
		readonly revision: Uuid;
	}[];
	readonly expectedAppMutationSeq?: number;
}

/**
 * One case row as a reader receives it. `location_id` is optional because a
 * durable submission receipt's `caseDatabasePatch` written before the column
 * existed holds rows without it; such a row holds no location, as `null` says.
 */
export type CaseRow = Omit<
	Selectable<CasesTable>,
	| PrivateCaseColumn
	| "location_id"
	| "modified_by"
	| "closed_by"
	| "opened_by"
	| "legacy_time_tags"
	| "saved_case_properties"
> & {
	readonly location_id?: string | null;
	readonly modified_by?: string | null;
	readonly closed_by?: string | null;
	readonly opened_by?: string | null;
	/** Absent from receipts written before saved properties could share these names. */
	readonly saved_case_properties?: Readonly<Record<string, string>>;
	/** The migration's exact old clock spellings, optional in saved receipts. */
	readonly legacy_time_tags?: Readonly<Record<string, string>>;
	/** Properties holding numeric JSON that the device renders as Java decimals. */
	readonly decimalProperties?: readonly string[];
	/** The device created this row and has yet to receive HQ's calendar-date restore. */
	readonly deviceLocalOpenedOn?: true;
	/** An update saved in HQ whose date Core couldn't read before the device syncs. */
	readonly deviceInvalidOpenedOn?: true;
	/** The last modification still uses the device transaction date. */
	readonly deviceLocalModifiedOn?: true;
	/** The device still holds a scalar leaf that HQ's fresh restore omits when empty. */
	readonly deviceEmptyExternalId?: true;
	readonly deviceEmptyLocationId?: true;
	/** The authorized HQ row for a local ID whose submitted spelling changed on receipt. */
	readonly deviceReceivedCaseId?: string;
	/** This row's worker-visible values or connections still differ from HQ's restore. */
	readonly deviceDiffersFromRestore?: true;
};

/** One direct case-index edge whose source and ancestor both belong to the
 * bound app and Project. The target type is persisted on the edge because
 * CommCare keeps the original CaseIndex type even if the target is retyped. */
export type CaseIndexRow = Selectable<CaseIndicesTable>;

export interface SearchResultInstance extends DeviceCaseDatabase {
	readonly primaryIds: readonly string[];
	readonly selectableIds?: readonly string[];
	readonly indexedSupportingIds?: readonly string[];
}

/** Apply after joining any UTF-16 halves. A decoded JSON property can
 * include U+0000, which neither a Postgres sort key nor a saved App Test
 * observation can hold. Refuse it even in a display-only field. */
export function presentSearchResultText(text: string): string {
	if (text.includes("\0")) throw new UnrepresentableSearchResultTextError();
	return text.toWellFormed();
}

/** A long string shared across the sort, such as joined case names, travels
 * once. A number in a cell's pieces is an index into that column's text. */
export type SearchSortCell = string | readonly (number | string)[];
export type ReadSearchSortCell = (cell: CalculatedValue) => string | null;
export interface SearchSortColumn {
	readonly cells: Readonly<Record<string, SearchSortCell>>;
	readonly shared: readonly string[];
	/** A companion chooses the page after ordering. Keep any dictionary
	 * local to this read and expand cells only for the rows it returns. */
	readonly deferDisplay?: (read: ReadSearchSortCell) => void;
	/** AsyncEntity compares these diagnostics without normalizing them. */
	readonly failedIds?: readonly string[];
	/** Large columns continue in case order. Each batch owns its cells and
	 * failures and keeps the same append-only dictionary for this field. */
	readonly next?: () => SearchSortColumn;
}
/** A device may need to evaluate a Results field over its full response
 * before the store can order the eligible cases. Consume each field once,
 * including all its batches, before requesting the next. The callback and
 * its iterator do no I/O in the transaction. */
export type SearchSortValues = Iterable<
	readonly [uuid: string, column: SearchSortColumn]
>;
export type ProjectSearchSort = (
	instance: SearchResultInstance,
	caseIds: readonly string[],
) => SearchSortValues;

export interface DeviceCaseDatabase {
	readonly rows: readonly CaseRow[];
	readonly indices: readonly CaseIndexRow[];
	/** Receipt rows carried from the opening without a device case action.
	 * A later opening can retain them only while the worker can see them. */
	readonly unchangedCaseIds?: readonly string[] | "all";
	/** New HQ IDs the device has not seen. A subsequent sync loads them from HQ. */
	readonly unsyncedReceivedCaseIds?: readonly string[];
	/** Exact retained stored-schema types for every projected case type. Optional
	 * only because durable submission receipts written before this slot exist. */
	readonly propertyTypes?: Readonly<
		Record<string, Readonly<Record<string, CasePropertyDataType>>>
	>;
}

/**
 * The shape an `insert` accepts. `case_id` is optional (omitting
 * it lets Postgres's `DEFAULT uuidv7()` fire). `app_id`, `project_id`,
 * and `owner_id` are omitted — `PostgresCaseStore` fills `app_id` from
 * the top-level argument, `project_id` from the bound Project, and
 * `owner_id` (the CommCare case-owner) from the bound owner; callers
 * cannot override the tenant key or the case-owner.
 *
 * `properties` widens to `JsonObject | string`. The implementation
 * parses + validates + re-stringifies either shape before the write
 * so callers may pass a typed object literal or a pre-stringified
 * payload uniformly.
 */
export type CaseInsert = Omit<
	Insertable<CasesTable>,
	| "app_id"
	| PrivateCaseColumn
	| "owner_id"
	| "modified_by"
	| "closed_by"
	| "opened_by"
	| "properties"
	| "legacy_time_tags"
	| "saved_case_properties"
> & {
	properties: JsonObject | string;
};

/**
 * Patch shape for `CaseStore.update`. Deny-by-default — authored as
 * an explicit allowlist rather than derived via `Omit` so a future
 * column addition to `CasesTable` does NOT silently widen the patch
 * surface. Identity columns (`case_id` / `app_id` / `owner_id` /
 * `case_type`) and the auto-stamped `modified_on` are excluded by
 * design; retyping a row is the `applySchemaChange` flow, not a
 * freestanding patch.
 */
export interface CaseUpdate {
	/** The case's display name. Routed to the top-level `case_name` column, NOT the JSONB document. */
	readonly case_name?: string;
	/** External-system identity. Routed to `external_id`, never JSONB; `""` is an explicit write. */
	readonly external_id?: string;
	/** The case's own location, as CommCare HQ keeps a form's `location_id` write. Routed to `location_id`, never JSONB; `""` is an explicit write. */
	readonly location_id?: string;
	/**
	 * Open/closed lifecycle status. Normal app closure goes through
	 * `close()`, which owns the canonical `closed` value. This slot remains
	 * patchable so an importer can preserve historical lifecycle data and an
	 * explicit recovery flow can reopen with `{ status: "open", closed_on: null }`.
	 */
	readonly status?: string | null;
	/** When the case was opened — patchable for historical-import flows. */
	readonly opened_on?: Date | string | null;
	/** When the case was closed. Setting `null` is the "reopen" path; the dedicated `close()` method stamps this column to `now()` for forward closure. */
	readonly closed_on?: Date | string | null;
	/** The case's parent. Patching re-derives its `case_indices` edge, under the update's `parentIdentifier`, in the same transaction; `null` clears that edge. The stored column holds the target of the case's `parent` index alone (`postgres/store.ts::parentColumn`). */
	readonly parent_case_id?: string | null;
	/** The user-defined case-property document. The implementation JSONB-merges the patch into the existing document and re-validates against the case-type's JSON Schema. */
	readonly properties?: JsonObject | string;
}

type CaseUpdateWithoutParent = Omit<CaseUpdate, "parent_case_id"> & {
	readonly parent_case_id?: undefined | null;
};

/**
 * A parent assignment is valid by construction only when it carries the edge
 * relationship that the caller derived from its authoritative source. Ordinary
 * form actions use the committed case-type declaration; advanced case-operation
 * links bypass this API and persist their authored relationship directly.
 */
export type CaseUpdateArgs = {
	readonly appId: string;
	readonly caseId: string;
} & (
	| {
			readonly patch: Omit<CaseUpdate, "parent_case_id"> & {
				readonly parent_case_id: string;
			};
			readonly parentRelationship: "child" | "extension";
			/** The index the parent is named under, `parent` where omitted, as
			 *  `insert` takes it. `parent_case_id` follows only a `parent` index. */
			readonly parentIdentifier?: string;
	  }
	| {
			readonly patch: CaseUpdateWithoutParent;
			readonly parentRelationship?: never;
			/** With `parent_case_id: null`, the index whose edge is cleared,
			 *  `parent` where omitted. */
			readonly parentIdentifier?: string;
	  }
);

/**
 * One sort key for a case-list query, compared as a device compares it
 * (`lib/domain/caseListOrder.ts`, the order plan Preview reads):
 *
 *   - `text`: the value lowercased and compared by code point, a missing
 *     value as `""`, as Core compares `toLowerCase()` strings
 *     (`EntitySorter`).
 *   - `integer` / `decimal`: the value as a number where its trimmed text is
 *     one (`-?digits(.digits)?`), truncated toward zero for `integer`; a
 *     value that is no number sorts after every number ascending and before
 *     every number descending.
 *   - `blanks`: where a blank or missing value sorts, whatever the direction.
 *
 * `expression` keys sort by a `DomainExpression`; `interval-text` keys by an
 * interval column's shown text (`sql/compileIntervalText.ts`), and
 * `mapping-position` keys by the index of the first of `values` the value
 * holds as a token, as text, `""` when it holds none. Neither can be stated
 * as a `DomainExpression`.
 */
export type SortKey = {
	readonly showOwner?: "name";
	/** Core's AsyncEntity normalizes a sort value before testing for a
	 * blank or applying the comparator. Template fallbacks and error
	 * diagnostics stay raw. */
	readonly normalizeSort?: true;
} & (
	| {
			/** A device field over the captured Search response. A distance
			 * order has its own metres value beside the displayed coordinates. */
			readonly kind: "projected-search";
			readonly valueId: string;
			readonly comparator: "text" | "integer" | "decimal";
			readonly direction: "asc" | "desc";
			readonly blanks: "first" | "last";
	  }
	| {
			readonly kind: "expression";
			readonly expression: DomainExpression;
			/** One independent Default order value shared by all picks and the
			 * quick filter. Android keeps a draw for the life of a list. */
			readonly orderCalculation?: {
				uuid: string;
				load?: string;
				/** A Web Apps deferred field read only if earlier keys tie. */
				deferredWait?: true;
			};
			/** A completed Search orders this field by its displayed value.
			 * Only Web Apps has a submitted prompt instance. */
			readonly resultColumnUuid?: Uuid;
			readonly resultSearchAnswers?: ReadonlyMap<Uuid, string | null>;
			readonly localResultCalculation?: true;
			readonly comparator: "text" | "integer" | "decimal";
			readonly direction: "asc" | "desc";
			readonly blanks: "first" | "last";
	  }
	| ({
			/** A named slot can sort by the kilometres label in RelatedRead.
			 * Only the metres key needs a separate projected value. */
			readonly kind: "distance";
			readonly expression: DomainExpression;
			readonly comparator: "text" | "integer" | "decimal";
			readonly direction: "asc" | "desc";
			readonly blanks: "first" | "last";
	  } & (
			| { readonly mode: "display" }
			| { readonly mode?: "sort"; readonly valueId: string }
	  ))
	| {
			readonly kind: "interval-text";
			readonly readFrom?: "worker-record";
			readonly property: string;
			/** An interval column follows these index names from each listed row. */
			readonly relation?: {
				readonly via: readonly [RelationStep, ...RelationStep[]];
			};
			readonly display: "always" | "flag" | "count";
			readonly thresholdDays: number;
			readonly divisorDays: number;
			readonly text: string;
			readonly direction: "asc" | "desc";
			readonly blanks: "first" | "last";
	  }
	| {
			/** An ID mapping's or an image map's order, as a device's
			 *  `if(selected(<value>, '<entry>'), <index>, ...)` gives it: an entry
			 *  matches where it is one of the value's space-separated tokens
			 *  (commcare-core `XPathSelectedFunc`), compared as text. */
			readonly kind: "case-mapping";
			readonly allLabels?: true;
			readonly expression: DomainExpression;
			readonly rows: readonly ({
				readonly result: string;
			} & (
				| { readonly match: "exact" | "selected"; readonly value: string }
				| { readonly match: "condition"; readonly when: DomainExpression }
			))[];
			readonly direction: "asc" | "desc";
			readonly blanks: "first" | "last";
	  }
);

export {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
export type { CaseFilterReading, CaseQueryReading };

/**
 * Restrict a read to what one worker's device would actually hold.
 *
 * CommCare does not filter a restore by ownership — it takes a fixpoint over
 * the case-index graph that ownership only SEEDS, so this is not
 * `owner_id IN (…)` and cannot be expressed as one.
 * `lib/case-store/sql/compileRestoreScope.ts` is the rule and carries the
 * CommCare citations.
 *
 * Absent means today's behavior: the whole tenant. That is the contract for
 * every AUTHORING surface — the case workspace, sample data, the property
 * rename preflight, and the automation sweep all read the tenant, because
 * none of them is standing at a device, and they read it under the `search`
 * reading, the stored truth. Only the running preview passes one.
 */
export interface ReadOnlyWorkerProfile {
	readonly caseId: string;
	readonly workerId: string;
	readonly caseName: string;
	readonly locationId?: string;
	readonly properties: Readonly<Record<string, string>>;
}

export interface RestoreScope {
	/** A worker with no saved profile yet, projected for a read-only Preview. */
	readonly readOnlyWorkerProfile?: ReadOnlyWorkerProfile;
	/** This restore omits cases materialized for worker profiles. */
	readonly withoutWorkerProfileRecords?: true;
	/** The ordered group fixture supplied by this worker’s authorized restore. */
	readonly groups?: readonly { readonly id: string; readonly name: string }[];
	/**
	 * The worker's owner ids: their own id plus one per case-sharing group
	 * (`lib/organization/ownerSets.ts`, mirroring `CouchUser.get_owner_ids`).
	 * Never empty — every worker owns at least their own id, and the closure
	 * refuses an empty set rather than answering it with an empty restore.
	 */
	readonly ownerIds: readonly string[];
}

/**
 * HQ's case search population, for a read that stands for a search
 * (`case_search/utils.py::CaseSearchQueryBuilder._get_initial_search_es`:
 * `.case_type(...).is_closed(False)`): every open case of the type in the
 * bound Project, bound by no restore. `heldBy` is the restore of the worker
 * searching; each row a query returns says whether that restore holds it
 * (`heldOnDevice`), computed in the same statement, so a caller claims only
 * the cases the worker's device does not hold.
 */
export interface SearchPopulation {
	readonly heldBy: RestoreScope;
	readonly request?: import("./searchRequest").CaseSearchRequest;
	/**
	 * Read only the population's cases `heldBy`'s restore does not hold:
	 * HQ's search population less the worker's restore closure, which is
	 * what an entry point offers as the cases this worker's phone lacks. The
	 * query and its count leave out every held case in the same statement,
	 * so a page and its count describe one set.
	 */
	readonly onlyOutsideRestore?: true;
}

/**
 * Ordered parent cases selected by a containing menu. The order is retained at
 * the runtime boundary even though relationship membership is a set query.
 * One item is the ordinary parent-first flow; several items produce the union
 * of the selected parents' direct children. The store re-proves every id
 * belongs to this app, Project, and case type before admitting any child row.
 */
export interface SelectedParentCases {
	readonly caseType: string;
	readonly additionalCaseTypes?: readonly string[];
	readonly caseIds: readonly string[];
	/**
	 * The case index identifier the child names its parent under. Absent, a
	 * child is any case linked to a selected parent through a direct index
	 * that is not an extension, whatever its identifier: the wire's
	 * `[index/*[not(@relationship='extension')]=<parent>]`. Present, a child is
	 * a case whose index of exactly this identifier names a selected parent,
	 * whatever that index's relationship: the wire's `[index/<identifier>=<parent>]`,
	 * which is how a chain reads an extension case beneath its host.
	 */
	readonly index?: string;
}

/**
 * Arguments for `CaseStore.query`. Single-shaped result regardless
 * of whether `calculated` is supplied — the `calculated: {}` map per
 * row reads uniformly across consumers.
 *
 * `caseTypeSchemas` is required when `predicate`, `sort`, or
 * `calculated` references a case property — the term compiler
 * resolves each `prop` term's `data_type` from the case-type schema
 * map to pick the column cast. Optional when the query is
 * predicate-free, sort-free, and calc-free, OR when every operand
 * touches only the reserved scalar columns at
 * `lib/case-store/sql/dataTypeTokens.ts`'s `RESERVED_SCALAR_COLUMN_BY_PROPERTY`.
 *
 * `calculated` projections evaluate inline at the SQL layer keyed
 * by the column's `uuid`. The Postgres compiler is the single
 * evaluator — no parallel JS evaluator, no parity tests.
 *
 * Empty / absent `calculated` produces an empty `calculated: {}`
 * map per row. Postgres has no per-row value-budget on SELECT
 * projections, but consumers should keep the count proportional to
 * the case list's authored shape.
 */
export type AndroidCalloutRecordKey =
	| {
			readonly kind: "record-id";
			readonly prefix?: string;
			readonly suffix?: string;
	  }
	| { readonly kind: "expression"; readonly expression: DomainExpression };

/** The server-verified result instance retained by the worker’s open Details. */
export interface DetailSearchSnapshot extends DeviceCaseDatabase {
	readonly restoreScope: RestoreScope;
	readonly searchResultStorage?: SearchResultStorage;
}

/** The record population on a Details tab is read beneath one selected case. */
export interface DetailCaseRowsQuery {
	readonly selected: QueryArgs;
	readonly resultSnapshot?: DetailSearchSnapshot;
	readonly caseId: string;
	readonly source:
		| Extract<
				import("@/lib/domain/detailTabSchema").DetailTabRowSource,
				{ kind: "children" }
		  >
		| Extract<DomainExpression, { kind: "cases" }>;
	readonly caseType: string;
	readonly calculated: QueryArgs["calculated"];
	readonly related: QueryArgs["related"];
	/** Android keeps a record row when at least one physical field has a value. */
	readonly visibleWhenAny?: readonly RelatedRead[];
	readonly sort: readonly SortKey[];
	readonly offset: number;
	readonly limit: number;
}

export interface DetailFixtureRowsQuery {
	readonly selected: QueryArgs;
	readonly resultSnapshot?: DetailSearchSnapshot;
	readonly caseId: string;
	readonly source:
		| Extract<DomainExpression, { kind: "table-rows" }>
		| {
				readonly kind: "places";
				readonly expression: Extract<DomainExpression, { kind: "locations" }>;
				readonly rows: readonly import("@/lib/organization/footprint").LocationFixtureRow[];
				readonly levels: Readonly<
					Record<string, import("@/lib/domain").OrganizationLevel>
				>;
				readonly properties: readonly string[];
		  };
	readonly calculated: NonNullable<QueryArgs["calculated"]>;
	/** Android keeps a record row when at least one physical field has a value. */
	readonly visibleWhenAny?: readonly RelatedRead[];
	readonly sort: readonly SortKey[];
	readonly offset: number;
	readonly limit: number;
}

export interface DetailFixtureRow {
	readonly id: string;
	readonly calculated: Readonly<Record<string, CalculatedValue>>;
}

export interface QueryArgs {
	appId: string;
	/** The device's storage for a completed Search, shared by display and ordering. */
	searchResultStorage?: SearchResultStorage;
	/** A single open Details identity from a server-verified Search response. */
	detailResultSnapshot?: DetailSearchSnapshot;
	/** The server-verified submission journal of the current device run. */
	deviceCasePatch?: DeviceCaseDatabase;
	caseType: string;
	/** Other record types this menu's datum allows the worker to select. */
	additionalCaseTypes?: readonly string[];
	/**
	 * What the predicate and the compiled columns stand for. Every read names
	 * it, because it decides how `date_opened` and `last_modified` read, whether
	 * `closed_on` is readable, and how a number becomes a date
	 * (`CaseQueryReading`).
	 */
	reading: CaseQueryReading;
	/**
	 * Restrict the read to this exact selected-case identity set. The SQL still
	 * enforces app, Project, type, restore, hold, and optional parent scope.
	 * Callers that validate a running selection omit the authored predicate,
	 * Search bindings, sorting, and calculated columns, then restore this
	 * collection's order after the read. Empty returns no rows; at most 100
	 * unique nonblank ids are accepted.
	 */
	caseIds?: readonly string[];
	/**
	 * Restrict a nested-menu read to cases directly linked to any selected
	 * parent: through a non-extension case index when `parentCases.index` is
	 * absent, through the index of that identifier when it is present. This is
	 * runtime selection state, not authored predicate data: XPath node-set
	 * equality gives the wire the same union semantics.
	 */
	parentCases?: SelectedParentCases;
	caseTypeSchemas?: ReadonlyMap<string, CaseType>;
	/**
	 * Rows-free lookup definitions (table id → column id → data type)
	 * for predicates, sort keys, or calculated projections carrying
	 * lookup-table carriers. Required exactly when the ASTs reference a
	 * lookup table — a carrier compiling without it throws the
	 * missing-context invariant. Project the same definitions snapshot
	 * validation used so casts match the type checker.
	 */
	lookupTableSchemas?: LookupTableSchemas;
	/** Runtime values for input/session terms used by predicates, sort keys, or calculated projections. */
	bindings?: TermBindings;
	/** Declared Search input types for calculated columns and sort expressions. */
	knownInputs?: readonly SearchInputDecl[];
	predicate?: DomainExpression;
	/** The authored XPath bracket on the case datum before display filtering. */
	datumNodeTest?: DomainExpression;
	/** This read is a device's list of selectable, open cases. */
	openCaseDatum?: true;
	sort?: SortKey[];
	/** A complete page will be narrowed by Quick Filter before comparison. */
	filterBeforeSort?: true;
	/** A session datum's case instance order before a list's display sort. */
	datumOrder?: true;
	calculated?: ReadonlyArray<
		| CalculatedColumn
		| {
				readonly uuid: string;
				readonly expression: DomainExpression;
				readonly deviceText: true;
				/** Quick Filter reads the independent sort's text even when
				 * the current order does not project its key. */
				readonly orderCalculation?: true;
				/** Keep an unneeded wait out of the list's display columns. */
				readonly deferredWait?: true;
		  }
	>;
	/**
	 * Values a case list reads off another case, each the text a device holds
	 * for its expression (`compileDeviceTextExpression`: a multi select's
	 * tokens joined by one space), projected beside the row under its `uuid`
	 * in `row.calculated`, as a calculated column's value is. A property
	 * column read through a relation is one: the related case's property, `''`
	 * or null where the walk reaches no case. Each walk applies the read's
	 * restore at every hop, as a calculated column's does.
	 */
	related?: ReadonlyArray<RelatedRead>;
	limit?: number;
	offset?: number;
	/**
	 * A case with an active (undismissed) kept value is HELD: it is
	 * excluded from every read by default, so the running app — case
	 * lists, search, counts, form loading — simply doesn't see it
	 * until review resolves its waiting values. Only the surfaces
	 * that EXIST to look at held cases opt in: the review screen's
	 * View case dialog and the builder's case-data population count.
	 * Defaulting to excluded means a new read surface inherits the
	 * hold without knowing it exists.
	 */
	includeHeld?: boolean;
	/**
	 * Read as one worker's device would. See {@link RestoreScope} — absent is
	 * the whole tenant, which is what every authoring surface wants.
	 */
	restoreScope?: RestoreScope;
	/**
	 * Read as a search does. See {@link SearchPopulation}; never together
	 * with `restoreScope`.
	 */
	searchPopulation?: SearchPopulation;
}

/**
 * One cluster of a grouped case list, in the order the runtime draws
 * them.
 *
 * `key` is the group key exactly as the device computes it: the target
 * of the named case index, or the EMPTY STRING for a case that carries
 * no such index. That is not a Nova convention —
 * `string(./index/parent)` evaluates to `""` on a parentless child and
 * CommCare's clustering map accepts it as an ordinary key
 * (`commcare-core/.../cases/entity/NodeEntityFactory::getEntity`
 * evaluates the group function to a `String`;
 * `.../util/screen/EntityScreenHelper::groupEntities` keys a `HashMap`
 * on it). Every case missing the index therefore lands in ONE group.
 * There is no "ungrouped" concept anywhere in the engine, so there is
 * none here: inventing a synthetic bucket would make the preview show
 * something no device shows.
 */
export interface CaseGroup {
	readonly key: string;
	readonly rows: readonly CaseRowWithCalculated[];
}

/**
 * One page of a grouped case list.
 *
 * `totalGroups` is the pager's denominator and comes from the same
 * statement as `groups`, so a page and its page count cannot describe
 * two different result sets. `totalRows` is what lets a surface say how
 * many cases those groups hold — which matters here in a way it does
 * not for an ordinary page, because **a grouped page is unbounded in
 * rows**: `formplayer/.../beans/menus/EntityListResponse::getEntitiesForCurrentPage`
 * counts group boundaries, so a window of N groups returns however many
 * rows those groups contain. That is the platform's behavior, faithfully
 * reproduced, not a bug to work around.
 */
export interface SearchResultsPage {
	readonly primaryCount: number;
	readonly totalRows: number;
	readonly offset: number;
	readonly rows: readonly CaseRowWithCalculated[];
	readonly grouped?: GroupedQueryResult;
	readonly instance?: SearchResultInstance;
	/** The selected page's eligible primary cases, without its query's supporting rows. */
	readonly offeredPrimaryIds?: readonly string[];
}

export interface GroupedQueryResult {
	readonly groups: readonly CaseGroup[];
	/**
	 * The page's case ids in the list's own order, the order the rows held before they were
	 * clustered. With it a reader can re-cluster whatever a filter leaves of the page.
	 */
	readonly listOrder: readonly string[];
	readonly totalGroups: number;
	readonly totalRows: number;
}

/**
 * Arguments for `CaseStore.queryGrouped` — an ordinary case-list read
 * plus the grouping, whose window counts GROUPS rather than rows.
 *
 * The window lives here rather than on `QueryArgs.limit` / `.offset`
 * precisely so its unit is the shape and not a comment. CommCare
 * reinterprets one pair of numbers for both meanings; Nova does not,
 * because a caller that mixed them up would silently return the wrong
 * page rather than fail.
 *
 * A datum's own order has no place here: it is the order an automatic
 * selection reads a Search's results in, where no list is drawn, and a
 * grouped list is always one a worker sees.
 */
export interface GroupedQueryArgs
	extends Omit<QueryArgs, "limit" | "offset" | "datumOrder"> {
	/**
	 * The case-index identifier whose target is the group key — the
	 * storage-side reading of the wire's `string(./index/<id>)`.
	 */
	readonly indexIdentifier: string;
	/** The type recorded on the connection is the group key when selected. */
	readonly indexGroupKey?: "case-type" | "relationship";
	readonly indexTest?: CaseTileConnectionTest;
	readonly indexPredicates?: readonly CaseTileConnectionPredicate[];
	/** HQ's unindexed Search XML omits the child connection's relationship attribute. */
	readonly unindexedSearchResults?: true;
	/** Groups to skip. */
	readonly groupOffset: number;
	/** Groups to return. Every returned group is whole. */
	readonly groupLimit: number;
}

/**
 * Arguments for `CaseStore.count`. Subset of `QueryArgs` — `count`
 * never sorts, never paginates, and never projects calculated
 * columns. The case-type arm returns the population the
 * `(appId, caseType, predicate?)` triple resolves to. The owner arm
 * returns every retained row for `(appId, ownerId)` across current and
 * retired case types without requiring a materialized schema.
 *
 * `caseTypeSchemas` is required when `predicate` reads a case
 * property (same data-type-resolution contract as `QueryArgs`).
 * DomainExpression-free callers pass `predicate: undefined`; the
 * implementation skips the WHERE clause entirely so the count
 * collapses to a sequential / index scan over the case-type
 * partition.
 */
export type CountArgs =
	| {
			appId: string;
			caseType: string;
			additionalCaseTypes?: readonly string[];
			deviceCasePatch?: DeviceCaseDatabase;
			datumNodeTest?: DomainExpression;
			openCaseDatum?: true;
			/** Same contract as `QueryArgs.reading`'s filter half. */
			reading: CaseFilterReading;
			ownerId?: never;
			/** Same selected-parent population contract as `QueryArgs.parentCases`. */
			parentCases?: SelectedParentCases;
			caseIds?: readonly string[];
			caseTypeSchemas?: ReadonlyMap<string, CaseType>;
			/** Same contract as `QueryArgs.lookupTableSchemas`. */
			lookupTableSchemas?: LookupTableSchemas;
			/** Runtime values for input/session terms used by the predicate. */
			bindings?: TermBindings;
			knownInputs?: readonly SearchInputDecl[];
			predicate?: DomainExpression;
			/** Local-only automation criterion group. HQ property comparisons,
			 * relation selection, blankness, and calendar-date arithmetic differ
			 * intentionally from general case search, so these ephemeral leaves stay
			 * explicit. The same Kysely query composes the group and preserves ALL/ANY;
			 * this is not a second persisted automation schema. A host-scoped
			 * criterion also makes `count` refuse with
			 * `AutomationHostAmbiguityError` when an otherwise-visible open target
			 * case has more than one distinct extension host; that preflight and
			 * the count share one PostgreSQL statement snapshot. */
			automationCriteria?: {
				/** True when the locally matched criteria read through HQ's unordered
				 * first extension host. Actions are setup guidance, not local execution. */
				requiresUnambiguousHost: boolean;
				operator: "all" | "any";
				dates: readonly {
					property: string;
					days: number;
					matchType:
						| "date-days-before"
						| "date-days-lte"
						| "date-days-gt"
						| "date-days";
					scope: "case" | "parent" | "host";
				}[];
				comparisons: readonly {
					property: string;
					value: string;
					equal: boolean;
					scope: "case" | "parent" | "host";
				}[];
				regexes: readonly { property: string; pattern: string }[];
				blankness: readonly {
					property: string;
					hasValue: boolean;
					scope: "case" | "parent" | "host";
				}[];
				closedParents: readonly {
					identifier: string;
					relationship: "child" | "extension";
				}[];
				/** One HQ LocationFilterDefinition per entry, lowered to the exact
				 * local owner identities it can match: the selected location/subtree
				 * plus personas whose primary location is inside it. */
				locationOwnerSets: readonly (readonly string[])[];
			};
			/** Same hold contract as `QueryArgs.includeHeld` — a count must
			 * agree with the row list its caller pairs it with. */
			includeHeld?: boolean;
			missingIndexIdentifier?: never;
			missingIndexTest?: never;
			missingIndexPredicates?: never;
			/**
			 * Same restore contract as `QueryArgs.restoreScope`, and for the same
			 * reason as `includeHeld`: a count that saw a different population
			 * than its row list surfaces as a count-versus-rows mismatch.
			 *
			 * The automation criteria above never carry one. They model HQ's
			 * SERVER-side rule sweep, which runs against every case in the
			 * domain — a restore is a fact about a device, and no device is
			 * involved.
			 */
			restoreScope?: RestoreScope;
			/** Same population contract as `QueryArgs.searchPopulation`. A count
			 * holds no rows, so it only reads the open cases. */
			searchPopulation?: SearchPopulation;
	  }
	| {
			/**
			 * Count every retained case owned by one CommCare worker, across
			 * current and retired case types. This is deliberately not a
			 * predicate arm: it needs no materialized schema to inspect the
			 * reserved scalar `owner_id`.
			 */
			appId: string;
			ownerId: string;
			caseType?: never;
			parentCases?: never;
			automationCriteria?: never;
			caseTypeSchemas?: never;
			lookupTableSchemas?: never;
			bindings?: never;
			predicate?: never;
			includeHeld?: boolean;
			missingIndexIdentifier?: never;
			missingIndexTest?: never;
			missingIndexPredicates?: never;
	  }
	| {
			/**
			 * Count the cases of one type that carry NO case index with this
			 * identifier — the population a grouped case list collects into
			 * its single empty-key group.
			 *
			 * A measurement, deliberately not a predicate arm. Which cases
			 * lack an index is runtime data, so it can never be a validator
			 * finding: a rule keyed on it would let a worker linking the last
			 * unlinked case silently repair an app, and unlinking one
			 * silently break it. The authoring surface states the consequence
			 * and shows this number beside it
			 * (`docs/architecture/contracts.md` § What the commit gate
			 * may read).
			 *
			 * It counts what the AUTHOR governs rather than what the running
			 * app reaches, so held rows are included by default, matching the
			 * Case data manager's population count rather than the running
			 * list's probe.
			 */
			appId: string;
			caseType: string;
			missingIndexIdentifier: string;
			missingIndexTest?: CaseTileConnectionTest;
			missingIndexPredicates?: readonly CaseTileConnectionPredicate[];
			ownerId?: never;
			parentCases?: never;
			automationCriteria?: never;
			caseTypeSchemas?: never;
			lookupTableSchemas?: never;
			bindings?: never;
			predicate?: never;
			includeHeld?: never;
	  };

/**
 * Wire-shape of a single calculated-column value as pg-driver hands
 * it back. `JsonValue` covers `null` / string / number / boolean /
 * arrays / nested objects; `Date` covers Postgres's `date` /
 * `timestamptz` deserialization (per-OID typed deserializers, NOT
 * ISO strings). An XML Results column that can select a Date or
 * `last_modified` keeps the Date or HQ's timestamp text respectively.
 *
 * Numerics are returned as strings by pg's arbitrary-precision
 * decimal deserializer; integers come back as numbers. Both fit
 * inside `JsonValue`. The Date arm is the only widening this union
 * adds beyond `JsonValue` — the cell renderer in
 * `DisplayPreview.tsx` discriminates on `instanceof Date` to format
 * temporal values without `JSON.stringify`'s quoted-ISO output.
 *
 * Pinned by the contract test
 * `lib/case-store/__tests__/storeContract.ts → "returns a Date
 * object for a date-typed calculated expression"`; a regression
 * would surface there.
 */
export type CalculatedValue = JsonValue | Date;

/**
 * Result row shape for `query`. Folds the calculated map ONTO the
 * row rather than returning a sidecar array — sidecar arrays couple
 * by index, and any future filter / sort transform applied to one
 * half would silently misalign the two. One row, one calculated
 * map, never desyncs.
 *
 * The `calculated` map is keyed by the calculated column's `uuid`
 * (the column-level identity slot every `Column` arm carries); a
 * calculated column whose expression evaluates to SQL NULL emits
 * `uuid → null` (NOT omitted from the map). Consumers can
 * therefore distinguish "column absent from the query" (key not
 * in map) from "column evaluated to null" (`map[uuid] === null`).
 *
 * When `QueryArgs.calculated` is empty / absent, every row carries
 * an empty `calculated: {}` map.
 *
 * Two collision classes the projection handles:
 *
 *   1. **Calculated uuid vs `cases` column collision.** A
 *      programmatic caller could supply a uuid string that matches
 *      a reserved column name (`case_name`, `case_id`, `case_type`,
 *      `owner_id`, `status`, `app_id`, `opened_on`, `closed_on`,
 *      `modified_on`, `parent_case_id`, `properties`). Without
 *      protection, Postgres allows duplicate output names; pg-
 *      driver's row deserializer keeps the LAST occurrence (the
 *      calculated expression's value); the row's actual scalar
 *      value is silently corrupted.
 *      `PostgresCaseStore.query` defends structurally by emitting
 *      calculated aliases under a fixed `__nova_calc__<uuid>`
 *      prefix in the SELECT, then unprefixing during the row
 *      partition — the wire and the consumer-facing key live in
 *      disjoint keyspaces, so this collision class is impossible
 *      regardless of the supplied uuid.
 *
 *   2. **Duplicate uuid across siblings.** When two `calculated`
 *      entries share the same `uuid`, the SELECT emits two columns
 *      under the same `__nova_calc__<uuid>` alias; pg-driver keeps
 *      the last and the second occurrence's value overwrites the
 *      first's. Column uuids are generated fresh per add and
 *      preserved across edits, so the authoring layer never
 *      produces siblings with a duplicate uuid; the SQL layer
 *      trusts that upstream invariant for this class.
 *
 *   3. **Alias overflow past Postgres' 63-byte identifier cap.**
 *      Postgres silently truncates identifiers at
 *      `NAMEDATALEN - 1` (63 bytes). The composed alias
 *      `__nova_calc__<uuid>` (13 bytes of prefix) gets truncated
 *      when `uuid` pushes the total over the cap; the row-
 *      partition step uses the FULL pre-truncation alias to read
 *      each calculated value, misses the truncated wire-side key,
 *      and silently emits `null` for every row. Two uuids
 *      matching in the truncation prefix would collide on the
 *      same wire alias. `query` defends with a pre-projection
 *      byte-length check that throws a `compilerBugMessage`
 *      naming the over-cap alias.
 */
export const ANDROID_CALLOUT_STRENGTH = "android-callout-strength";

export type CaseRowWithCalculated = CaseRow & {
	readonly calculated: Readonly<Record<string, CalculatedValue>>;
	/** Independent sorts whose negative wait would fail a filter or comparison
	 * that reaches them. */
	readonly invalidWaits?: readonly string[];
	/** A deferred calculation hit Nova's repetition limit. Like a failed
	 * wait, it matters only when a filter or comparison reaches the key. */
	readonly replayLimits?: readonly string[];
	/** Keys are UUIDs inserted in active comparison order. For each
	 * deferred comparison, cases tied on all earlier keys share
	 * one ID. Present only for a whole list filtered before ordering. */
	readonly sortPeers?: Readonly<Record<string, string>>;
	/** Whether the searching worker's restore holds this row; present only
	 *  on a read with a `searchPopulation`. */
	readonly heldOnDevice?: boolean;
};

/**
 * The two generic change-shape arms `applySchemaChange` runs per-row
 * migrations for. No arm ever removes a case row — a value the new
 * declaration cannot hold PARKS (`parked_case_values`: the value
 * moves out with its key, the row stays present and writable, and
 * the entry is recoverable by the review surface).
 *
 *   - `retype(fromType, toType)` — per-row cast into the new type;
 *     an uncastable value parks and its key drops.
 *   - `narrow-options(removedOptions)` — a select value in
 *     `removedOptions` parks (a multi-select keeps its surviving
 *     elements; the FULL original array parks when any element was
 *     removed). Deliberate opt-in flush — stored values outside the
 *     current options are otherwise legitimate history (see the
 *     `single_select` rationale in the JSON Schema generator).
 */
export type SchemaChangeKind =
	| {
			kind: "retype";
			fromType: CasePropertyDataType;
			toType: CasePropertyDataType;
	  }
	| { kind: "narrow-options"; removedOptions: string[] };

/**
 * Arguments for `CaseStore.applySchemaChange`. The
 * `caseTypeSchemas` map carries the prospective state — the
 * function regenerates the JSON Schema for the targeted case type,
 * then (when `change` is present) runs the matching per-row
 * migration. Case-property renames do not use this generic change channel;
 * their explicit command has a dedicated all-rows transactional API.
 *
 * `property` is required for both generic change arms.
 *
 * `syncedSeq` (the `mutation_seq` this schema state derives from)
 * arms the monotone `synced_seq` guard: a sync whose `syncedSeq`
 * is LOWER than the row's recorded value is stale — a concurrent
 * writer already landed a fresher schema — so the ENTIRE call
 * no-ops (schema UPSERT + index DDL skipped). A forward sync
 * (higher or equal) UPSERTs and records the new `synced_seq`, so
 * two concurrently-added properties both survive. Absent: no guard —
 * the plain additive UPSERT path.
 *
 * `change` and `syncedSeq` are MUTUALLY EXCLUSIVE — a per-row
 * migration runs pre-commit (un-versioned); the additive gate
 * carries a seq and no migration. The implementation throws when
 * both are set, because the coarse gate's whole-call no-op could
 * otherwise silently skip a migration's per-row work on a stale seq.
 *
 * Independent of `change`, EVERY winning sync also runs per-property
 * transition detection over the stored↔derived schema diff: a
 * string↔array flip (the select single↔multi conversion) takes the
 * TOTAL reshape — a stored string scalar lifts to a one-element
 * array, an array space-joins into an unconstrained string target —
 * and every OTHER validation-semantics change (a `format` keyword,
 * string→integer, array→date, numeric→array via an in-transaction
 * stale-index pre-drop) takes the per-row cast whose uncastable
 * values park. This is detection over stored state, not caller
 * intent, so it composes with the additive gate: a stale-seq no-op
 * is safe because the fresher writer ran the same detection against
 * the same stored row in its own transaction. Rows a `change`
 * migration and the detection rewrite report on separate axes
 * (`migrated` / `reshaped` / `retyped`).
 */
export interface ApplySchemaChangeArgs {
	appId: string;
	caseType: string;
	caseTypeSchemas: ReadonlyMap<string, CaseType>;
	property?: string;
	change?: SchemaChangeKind;
	/** Canonical removal admission: refuse any live or parked value under these keys. */
	removedProperties?: readonly string[];
	syncedSeq?: number;
}

/**
 * Per-row outcome of a sync's row rewrites, reported on three
 * separate row axes because one physical row can be rewritten by
 * more than one step: `migrated` counts rows a `change`-driven
 * migration updated in place, `reshaped` counts rows the
 * string↔array shape reshape rewrote, and `retyped` counts rows the
 * write-time retype detection cast — summing the axes can count a
 * row twice, so consumers report them side by side instead.
 * `skipped` counts rows a generic `change` migration left untouched because
 * they lack the targeted property.
 *
 * `parkedIds` are the `parked_case_values` entries this call
 * created — one per VALUE that could not be carried (its count is
 * the review-toast count).
 * `restored` counts previously-parked values this sync wrote BACK:
 * every winning sync ends by restoring any parked entry of the case
 * type whose original value conforms to the type's new schema and
 * whose key is free — so converting a property back (including via
 * undo) automatically recovers what the forward conversion set
 * aside. `failureReasons` carries the park events as
 * person-readable text in row-iteration order (a blank-value key
 * drop reports nothing).
 */
export interface MigrationReport {
	migrated: number;
	reshaped: number;
	retyped: number;
	restored: number;
	skipped: number;
	parkedIds: string[];
	failureReasons: string[];
}

/**
 * What a prospective retype of `(caseType, property)` into `toType`
 * would do to the stored rows — the consent preview every conversion
 * surface renders before the migration runs. Computed with the SAME
 * cast the migration applies, over the SAME population it migrates
 * (every row of the app's case type, held cases included — the
 * migration carries no hold filter), so preview and outcome cannot
 * drift. A concurrent write between preview and migration can still
 * shift the numbers; the post-conversion report remains the truth.
 */
export interface ConversionImpact {
	/** Rows with a saved value under the property, including an explicit
	 * empty value or selection. Missing keys and JSON null do not count. */
	totalWithValue: number;
	/** Values the cast cannot carry — each would park and HOLD its
	 * case out of the app until review. */
	uncastable: number;
	/** Of the uncastable values' cases, how many ALREADY carry an
	 * active kept value (already held) — `uncastable - alreadyHeld`
	 * is the count of cases the conversion would newly hold. */
	alreadyHeld: number;
	/** Up to a handful of uncastable values in row order, for the
	 * consent surface to show what would be set aside. */
	samples: JsonValue[];
}

/**
 * Where a kept value stands against its property's CURRENT
 * declaration — the one server-computed classification the review
 * surface renders and acts on. `"fits"` alone permits Put back
 * (exactly the condition `restoreParkedValues` re-proves at write
 * time, so an offered Put back can only fail by losing a race);
 * `"blocked"` — the declaration exists but rejects the value;
 * `"undeclared"` — the schema no longer declares the property at all
 * (also the answer for an absent or unparseable stored schema:
 * restore refuses to guess). There is no occupancy arm: a case with
 * an active kept value is HELD out of the running app (see
 * `QueryArgs.includeHeld`), so the normal flow can't land a newer
 * value in the parked slot. Where a dismissal round-trip did (dismiss
 * releases → a form writes → move-back re-holds), the put back still
 * proceeds — it is a human decision — and archives the displaced
 * value as a new dismissed entry rather than destroying it.
 */
export type ParkedValueStanding = "fits" | "blocked" | "undeclared";

/**
 * One kept value as the review surface reads it — a
 * `parked_case_values` row joined to its live case, plus the
 * `standing` verdict computed server-side against the property's
 * CURRENT declaration (never promised from staleness).
 */
export interface ParkedValueEntry {
	id: string;
	caseId: string;
	/** The case's display name (`cases.case_name`). */
	caseName: string;
	caseType: string;
	property: string;
	originalValue: JsonValue;
	/** Person-readable — the same voice as `MigrationReport.failureReasons`. */
	reason: string;
	/** The transition captured at park time (a narrow-options park carries its select type on both sides). */
	fromType: CasePropertyDataType;
	toType: CasePropertyDataType;
	createdAt: Date;
	/** Soft archive — non-null when the user dismissed the entry. Dismissed entries stay listed (and explicitly restorable) under the Dismissed filter. */
	dismissedAt: Date | null;
	standing: ParkedValueStanding;
}

/**
 * Arguments for `CaseStore.generateSampleData`. Same `(appId,
 * caseType.name, seed)` tuple yields the same row sequence on
 * every call. `caseType` is the full definition — the heuristic
 * generator reads the property list from it; the implementation
 * uses `caseType.parent_type` to resolve parent ids when the
 * declaration carries one.
 */
export interface GenerateSampleDataArgs {
	appId: string;
	caseType: CaseType;
	count: number;
	seed: string;
	/** The index each generated child names its parent by: the one a form's
	 *  read of the parent walks (`lib/domain/advancedModule.ts::ancestorLink`),
	 *  `parent` where omitted. */
	parentIdentifier?: string;
	/** That index's relationship: the one the app's links under it state
	 *  (`ancestorLink`), the case type's catalog relationship where omitted. */
	parentRelationship?: "child" | "extension";
}

/**
 * Arguments for `CaseStore.resetSampleData`. The implementation
 * picks a fresh seed at call time — callers reset specifically to
 * randomize the population. Tests that need reproducibility call
 * `generateSampleData` directly with a fixed seed.
 */
export interface ResetSampleDataArgs {
	appId: string;
	caseType: CaseType;
	count: number;
	/** As on {@link GenerateSampleDataArgs}. */
	parentIdentifier?: string;
	/** As on {@link GenerateSampleDataArgs}. */
	parentRelationship?: "child" | "extension";
}

/**
 * One guarded Blueprint commit's case-type retirement plan. The caller passes
 * a fallback materializable catalog so Phase A can preserve a contract even
 * when an older post-commit materialization never created the schema row. The
 * guarded commit supplies its freshly locked PRIOR catalog; the historical
 * backfill can rely on the active stored row it is retiring.
 */
export interface ApplyCaseTypeSchemaRetirementArgs {
	readonly appId: string;
	readonly desiredSeq: number;
	readonly caseTypes: readonly string[];
	readonly fallbackCaseTypeSchemas: ReadonlyMap<string, CaseType>;
}

export interface CasePropertyRenameEntry {
	readonly caseType: string;
	readonly from: string;
	readonly to: string;
}

export interface ApplyCasePropertyRenameArgs {
	readonly appId: string;
	readonly desiredSeq: number;
	readonly caseTypeSchemas: ReadonlyMap<string, CaseType>;
	readonly entries: readonly CasePropertyRenameEntry[];
}

export interface CasePropertyRenameReport {
	/** Live case rows whose JSON property document changed. */
	readonly renamedRows: number;
	/** Parked values relabeled, including dismissed entries. */
	readonly renamedParkedValues: number;
	readonly caseTypes: readonly string[];
}

export class CasePropertyRenameStorageConflictError extends Error {
	constructor(
		readonly caseType: string,
		readonly property: string,
		readonly carrier: "case-row" | "parked-value",
	) {
		super(
			`The destination case property "${property}" on "${caseType}" already has saved ${carrier === "case-row" ? "case data" : "parked data"}.`,
		);
		this.name = "CasePropertyRenameStorageConflictError";
	}
}

/**
 * The actor-free slice of the store: schema-change operations are APP-scoped
 * (they apply to every row of an app's case type regardless of which member
 * created it). The instance binds no Project, but each write locks the live app
 * and observes its current Project before schema/case work.
 * `withSchemaContext()` returns this narrow type; callers that only
 * sync schemas (the guarded commit boundary, chat-completion materialize,
 * the point-of-use heal) take it so they CANNOT reach a tenant-bound
 * read/write without a Project.
 */
export interface SchemaCaseStore {
	/**
	 * Sync the case-type's JSON Schema with the supplied prospective
	 * `caseTypeSchemas` map, optionally running a per-row migration.
	 *
	 * Schema admission and every data migration commit in one transaction.
	 * Physical case indexes are fixed database infrastructure; authoring does
	 * not create or reconcile indexes.
	 *
	 * App-scoped: the schema row + per-row migration cover all of the
	 * app's rows for the case type, across every member — a schema
	 * change is an app-wide event, not a per-tenant one.
	 */
	applySchemaChange(args: ApplySchemaChangeArgs): Promise<MigrationReport>;

	/**
	 * Preview what retyping `(caseType, property)` to `toType` would
	 * do to the stored rows — see {@link ConversionImpact}. Read-only,
	 * app-scoped like `applySchemaChange` (the migration it previews
	 * covers every member's rows), and computed with the migration's
	 * own cast so an edge this reports clean cannot park at migration
	 * time for the same data.
	 */
	conversionImpact(args: {
		appId: string;
		caseType: string;
		property: string;
		toType: CasePropertyDataType;
	}): Promise<ConversionImpact>;

	/**
	 * Write parked values back under their keys and delete the restored
	 * entries. Call only after the schema state the values were valid
	 * under is restored. An entry whose key meanwhile holds a real
	 * concurrent value is KEPT (reported in `kept`) rather than
	 * clobbered or deleted.
	 */
	unparkValues(args: {
		appId: string;
		ids: ReadonlyArray<string>;
	}): Promise<{ restored: number; kept: number }>;
}

/**
 * Schema store with the explicit caller-transaction seam used only by the
 * guarded Blueprint commit. Keeping this method off `SchemaCaseStore` and
 * `CaseStore` means ordinary consumers and test doubles cannot accidentally
 * depend on transaction composition they do not own.
 */
export interface TransactionalSchemaCaseStore extends SchemaCaseStore {
	/**
	 * Atomically retire case-type schemas inside the guarded Blueprint commit.
	 * Retained case rows are untouched; each schema row becomes inactive at the
	 * commit's sequence.
	 */
	retireSchemasInTransaction(
		tx: Transaction<Database>,
		args: ApplyCaseTypeSchemaRetirementArgs,
	): Promise<readonly string[]>;

	/**
	 * Apply one explicit, batch-exclusive property-renaming relation.
	 *
	 * Admission and every correctness-bearing write share the caller's app-row
	 * transaction. Every affected live row and parked row is locked and checked
	 * before mutation. An own destination key is occupied even when its JSON
	 * value is null/blank; destinations that are also sources move away
	 * simultaneously. Only `cases.properties` and
	 * `parked_case_values.property` change, so `modified_on`, dismissal state,
	 * reasons, original bytes, and all other columns remain exact.
	 */
	applyCasePropertyRenameInTransaction(
		tx: Transaction<Database>,
		args: ApplyCasePropertyRenameArgs,
	): Promise<CasePropertyRenameReport>;

	/**
	 * Apply schema admission and data migration on a caller-owned transaction.
	 */
	applySchemaChangeInTransaction(
		tx: Transaction<Database>,
		args: ApplySchemaChangeArgs,
	): Promise<MigrationReport>;
}

/**
 * The full storage contract every consumer of case DATA binds
 * against — the tenant-bound read/write surface plus the schema
 * operations it inherits from {@link SchemaCaseStore}. Construction
 * is via the `withProjectContext(projectId, actorUserId, ownerId)` factory,
 * which binds the Project the reads/writes scope to, the member who
 * authorizes, and the worker stamped as each new row's `owner_id`.
 */
export interface CaseStore extends SchemaCaseStore {
	/** Reauthorize a previously opened device projection without exposing values.
	 * Every supplied case must still belong to this worker's unparked restore. */
	holdsDeviceCases(args: {
		readonly appId: string;
		readonly restoreScope: RestoreScope;
		readonly caseIds: readonly string[];
	}): Promise<boolean>;
	/** Which of the supplied IDs still belong to this worker's unparked restore. */
	readHeldDeviceCaseIds(args: {
		readonly appId: string;
		readonly restoreScope: RestoreScope;
		readonly caseIds: readonly string[];
	}): Promise<ReadonlySet<string>>;
	/** Read the complete bound worker restore without partitioning through the
	 * active Blueprint catalog. The restore closure and tenant predicates live
	 * in SQL. A worker's search claims are case rows the closure reaches as it
	 * reaches any owned open extension (`claimCases`). */
	readDeviceCaseDatabase(args: {
		readonly appId: string;
		readonly restoreScope: RestoreScope;
	}): Promise<DeviceCaseDatabase>;

	/** Read the exact tenant-bound rows and outgoing direct indices named by a
	 * committed submission. Preview merges this patch into the device snapshot
	 * captured at form entry, because a local device retains a case it just
	 * closed or reassigned until sync even when a fresh restore would omit it. */
	readCaseDatabasePatch(args: {
		readonly appId: string;
		readonly caseIds: readonly string[];
	}): Promise<DeviceCaseDatabase>;

	/** Physical rows and direct links used to detect a concurrent re-link,
	 * including a row whose edge was absent at opening. */
	readPhysicalCaseLinks(args: {
		readonly appId: string;
		readonly caseIds: readonly string[];
	}): Promise<
		readonly {
			readonly case_id: string;
			readonly ancestor_id: string | null;
			readonly identifier: string | null;
			readonly relationship: CaseIndexRow["relationship"] | null;
			readonly target_case_type: string | null;
		}[]
	>;

	/** A completed search's primary rows, in server order, with the direct
	 * indices those rows held in the same authorized database snapshot.
	 * `grouping` is refused with `args.datumOrder`, as `GroupedQueryArgs`
	 * leaves a datum's order out. */
	querySearchResults(
		args: QueryArgs,
		grouping?: Pick<
			GroupedQueryArgs,
			| "indexIdentifier"
			| "indexGroupKey"
			| "indexTest"
			| "indexPredicates"
			| "unindexedSearchResults"
		>,
		capture?: true | "offered-primary-ids" | "instance-and-offered-primary-ids",
		projectSort?: ProjectSearchSort,
	): Promise<SearchResultsPage>;
	readSearchResultInstance(args: QueryArgs): Promise<SearchResultInstance>;
	/** The native case-fixture query reads the supplied identities and their
	 * live hierarchy, independent of the worker's ordinary restore. */
	readEndpointCaseFixture(args: {
		readonly appId: string;
		readonly caseTypes: readonly string[];
		readonly caseIds: readonly string[];
		/** The outer datum tests the delivered fixture. Expressions can also
		 * read the worker’s ordinary casedb, with its separate restore scope. */
		readonly workerRestoreScope?: RestoreScope;
		readonly scalarDatum?: Pick<
			QueryArgs,
			| "caseType"
			| "additionalCaseTypes"
			| "caseTypeSchemas"
			| "lookupTableSchemas"
			| "bindings"
			| "parentCases"
			| "predicate"
		>;
	}): Promise<SearchResultInstance>;

	/** The patch a committed submission of this actor's form entry left on the
	 * device (`SubmissionEnvelopeResult.caseDatabasePatch`), read from its
	 * durable receipt, or `undefined` unless this device run committed the
	 * entry. The next form a submission opens reads the device it left, which
	 * keeps a case the entry just closed until sync. */
	readSubmittedCaseDatabasePatch(args: {
		readonly appId: string;
		readonly entryKey: string;
		readonly openingCarryScope: string;
	}): Promise<DeviceCaseDatabase | undefined>;

	/** Committed device patches from the first through the last acknowledged entry. */
	readSubmittedCaseDatabaseJournal(args: {
		readonly appId: string;
		readonly first?: string;
		readonly forLocalProjection?: true;
		readonly last: string;
		readonly openingCarryScope: string;
	}): Promise<readonly DeviceCaseDatabase[]>;

	/**
	 * DomainExpression-driven SELECT with optional inline calculated-column
	 * projection. Default ordering (when `sort` is absent) is
	 * `(opened_on, case_id)` ascending — creation time as the durable
	 * ordering fact, with the id purely as a deterministic tie-break.
	 * Case ids are opaque text and carry no time order.
	 *
	 * Each `calculated` entry's `expression` compiles through
	 * `compileExpression` and lands in the SELECT keyed by
	 * `aliasFor(column.uuid)`; the result rows fold the evaluated
	 * values into `row.calculated[uuid]`. Postgres is the live
	 * runtime; calculated-column evaluation happens in the same
	 * SELECT as the row scan rather than post-processing in
	 * TypeScript. A second evaluator would create a parity-tracking
	 * burden the project rules out — Postgres is the only evaluator.
	 *
	 * Empty / absent `calculated` produces an empty `calculated: {}`
	 * map per row. The single result shape lets consumers read
	 * uniformly through the same `row.calculated[uuid]` accessor
	 * regardless of whether the query carried calc projections.
	 */
	query(args: QueryArgs): Promise<CaseRowWithCalculated[]>;

	/** Only records available from this authorized case opening can supply a tab. */
	readDetailCaseRows(
		args: DetailCaseRowsQuery,
	): Promise<readonly CaseRowWithCalculated[]>;
	readDetailFixtureRows(
		args: DetailFixtureRowsQuery,
	): Promise<readonly DetailFixtureRow[]>;

	/** An Android companion's ranked matches over the same authorized list
	 * population, before its page. Multiple eligible rows can share a key. */
	queryAndroidCalloutMatches?(
		args: QueryArgs,
		key: AndroidCalloutRecordKey | undefined,
		values: ReadonlyMap<string, string>,
	): Promise<{
		readonly rows: readonly CaseRowWithCalculated[];
		readonly totalCount: number;
		readonly offset: number;
	}>;

	/** The selected records a flat close opens on. No full device restore. */
	readFlatCloseSelection(args: {
		readonly appId: string;
		readonly caseIds: readonly string[];
		readonly caseType: string;
		readonly restoreScope: RestoreScope;
		readonly automaticMaximum?: number;
		readonly deviceCasePatch?: DeviceCaseDatabase;
	}): Promise<DeviceCaseDatabase | undefined>;

	/** An automatic device selection returns its complete set in datum order,
	 * or only its exact population count when that set exceeds the maximum. */
	createPreviewSelection?(
		query: QueryArgs,
		audience: import("./postgres/previewCaseSelections").PreviewSelectionAudience,
		maximum: number,
		selectAll: boolean,
		snapshotOf?: import("./postgres/previewCaseSelections").PreviewSelectionDraft,
	): Promise<
		| import("./postgres/previewCaseSelections").PreviewSelectionStatus
		| undefined
	>;

	queryAutomaticSelection(
		args: QueryArgs,
		maximum: number,
		boundedFlatClose?: true,
	): Promise<{ rows: readonly CaseRowWithCalculated[]; totalCount: number }>;

	/**
	 * DomainExpression- or owner-driven `COUNT(*)`, always scoped to the bound
	 * Project. The case-type arm returns the row population the
	 * `(appId, caseType, predicate?)` triple resolves to. The case-list
	 * authoring surface's Filters
	 * section uses this to render a "N cases pass this filter"
	 * counter without paying for a full `query` round-trip — the
	 * predicate compiles through the same `compilePredicate` stack
	 * as `query`, so the WHERE clause is identical to the predicate-
	 * narrowed `query` it pairs with.
	 *
	 * DomainExpression-free case-type callers (the "no filter applied" preview state)
	 * pass `predicate: undefined`; the underlying SELECT collapses
	 * to a tenant-scoped count over the case-type partition.
	 *
	 * The owner arm counts every retained row for `(appId, ownerId)`
	 * across current and retired case types. It is the exact population
	 * persona removal reports and requires no case-type schema.
	 */
	count(args: CountArgs): Promise<number>;

	/**
	 * One page of a case list clustered by a case index, ordered and
	 * windowed the way the device does it.
	 *
	 * The order of operations is the whole contract, and it is the
	 * runtime's:
	 * `commcare-core/.../util/screen/EntityScreenHelper::initEntities`
	 * filters, then sorts, then calls `::groupEntities` — which assigns
	 * each distinct key an ordinal equal to the map size at first
	 * insertion and stably re-sorts on it, so groups follow
	 * FIRST-APPEARANCE order under the user's sort and members keep their
	 * post-sort order within a group. Only then does
	 * `formplayer/.../beans/menus/EntityListResponse::getEntitiesForCurrentPage`
	 * page, counting group boundaries on adjacent keys.
	 *
	 * That is why grouping cannot be applied to an already-fetched page:
	 * a group's membership is a fact about the whole matching set, not
	 * about fifty rows of it.
	 */
	queryGrouped(args: GroupedQueryArgs): Promise<GroupedQueryResult>;

	/**
	 * Insert one case row. Validates `properties` against the
	 * case-type's JSON Schema before the row hits Postgres; derives
	 * the `case_indices` parent edge in the same transaction.
	 * Returns the generated `case_id`.
	 */
	insert(args: {
		appId: string;
		row: CaseInsert;
		/** A record supplied from an external history proves only its current links. */
		origin?: "existing-record";
		/** Relationship for a supplied `parent_case_id`; ordinary child when omitted. */
		parentRelationship?: "child" | "extension";
		/** The index a supplied `parent_case_id` is written under: the one a
		 *  form's read of the parent walks
		 *  (`lib/domain/advancedModule.ts::ancestorIndex`), `parent` where
		 *  omitted. The stored column keeps the parent only under `parent`
		 *  (`postgres/store.ts::parentColumn`). */
		parentIdentifier?: string;
	}): Promise<{
		caseId: string;
	}>;

	/**
	 * Apply one whole form submission — its case-operation program, the
	 * form's own case first (a registration's create, or the update and
	 * close of the cases a follow-up or close form loaded), then every
	 * other operation in array order — in ONE Postgres transaction under
	 * the store's standard
	 * lock order and in-transaction reauthorization. Operation
	 * expressions evaluate through the AST→Kysely compiler against the
	 * pre-submission snapshot before any DML; targets resolve
	 * server-side (`new` mints or derives its identity, `op` reads the
	 * transaction's allocation record, `session` uses the loaded case,
	 * `expression` reauthorizes through
	 * `validateCaseOperationTargetDescriptor`); the resolved physical
	 * sequence re-proves rolling type safety with
	 * `validateResolvedCaseOperationTypeSequence` before the first
	 * write. Any failure rolls the entire submission back —
	 * `SubmissionRejectedError` for operation-contract rejections, the
	 * standard typed errors otherwise. Partial success is
	 * unobservable.
	 */
	applySubmission(args: ApplySubmissionArgs): Promise<SubmissionEnvelopeResult>;

	/**
	 * Update a case row. JSONB-merges the patch into `properties`,
	 * re-validates against the schema, stamps `modified_on = now()`,
	 * re-derives `case_indices` if `parent_case_id` changed. Throws
	 * `CaseNotFoundError` when the bound Project cannot see the row.
	 */
	update(args: CaseUpdateArgs): Promise<void>;
	/** The case HQ would synchronize for the bound worker's profile. */
	closeWorkerProfile?(appId: string): Promise<void>;
	/** The restored worker-case values and whether this profile has a case history. */
	readWorkerRecord?(appId: string): Promise<{
		readonly case: CaseRow | undefined;
		readonly hasHistory: boolean;
	}>;
	/** Materialize a case or apply a real profile save in one authorized transaction. */
	syncWorkerProfile?(args: {
		readonly appId: string;
		readonly initialCaseId: string;
		readonly caseName: string;
		readonly locationId?: string;
		readonly properties: Record<string, string>;
		readonly ensureOnly?: boolean;
	}): Promise<{
		readonly created: boolean;
		readonly changed: number;
		readonly case: CaseRow | undefined;
		readonly hasHistory: boolean;
	}>;

	/**
	 * Close a case row. Atomically stamps `closed_on = now()` and the
	 * canonical built-in lifecycle `status = "closed"` on the first close.
	 * Re-closing a previously inconsistent row repairs its status while
	 * preserving the original closure timestamp. Re-closing a consistent row
	 * is idempotent. Does not delete — closed cases remain queryable.
	 * Historical import and explicit reopen flows use `update` to write their
	 * paired lifecycle data.
	 */
	close(args: { appId: string; caseId: string }): Promise<void>;

	/**
	 * Traverse a `RelationPath` from the anchor to its destination
	 * cases. Self-paths return the anchor; ancestor walks return
	 * the chain's destination; subcase / any-relation walks return
	 * every matching child / both directions.
	 */
	traverse(args: {
		readonly deviceCasePatch?: DeviceCaseDatabase;
		appId: string;
		caseId: string;
		via: RelationPath;
	}): Promise<CaseRow[]>;

	/**
	 * Claim searched cases for the bound worker, as HQ's claim endpoint does
	 * (`ota/views.py::claim`). One transaction under the store's lock order:
	 * every id must name a case of this app in the bound Project, open or closed
	 * (`cleanup.py::get_first_claims` checks existence only); one that names none
	 * refuses the whole call with `CaseNotFoundError`, nothing written. Each host
	 * row is locked `FOR UPDATE` in case id order, so two claims of one host by
	 * one worker never both insert. For each id with no open claim row owned by
	 * the bound owner whose `host` index targets it, one claim row is inserted
	 * with its index through the submission envelope's row and index writer.
	 *
	 * `caseIds` is 1 to 1,000 distinct ids of 1 to 255 characters, else
	 * `ClaimCasesInputError`. A sealed Search selection can also supply the
	 * set; only its unheld cases are claimed. `created` and `alreadyClaimed`
	 * are host ids, in case id order.
	 */
	claimCases(args: ClaimCasesArgs): Promise<{
		readonly created: readonly string[];
		readonly alreadyClaimed: readonly string[];
	}>;

	/** Close every open claim row the bound owner holds in this app (`close`'s
	 *  lifecycle: `status` closed, `closed_on` now). A closed claim seeds nothing,
	 *  so its host leaves the worker's restore unless something else holds it. */
	releaseClaims(args: {
		readonly appId: string;
	}): Promise<{ readonly released: number }>;

	/** The open claim rows the bound owner holds in this app. */
	countClaims(args: { readonly appId: string }): Promise<number>;

	/**
	 * Generate `count` sample rows for `caseType` and bulk-insert
	 * them. Deterministic per `(app, caseType.name, seed)`. The
	 * implementation queries existing parent rows for any declared
	 * `caseType.parent_type` and threads them so generated children's
	 * parent linkages resolve to real ids. Whole batch lands in one
	 * Postgres transaction.
	 */
	generateSampleData(args: GenerateSampleDataArgs): Promise<{
		inserted: number;
	}>;

	/**
	 * Drop every row of `caseType.name` for the bound tenant + the
	 * matching `case_indices` edges, delete every claim row whose `host` index
	 * targets a deleted row (a claim without its host means nothing, and its
	 * edge would dangle), detach surviving tenant-local children
	 * whose deleted parent cannot be preserved, then regenerate from a fresh
	 * seed. The whole operation runs in one transaction — a
	 * mid-operation failure rolls back the deletion alongside the
	 * partial regeneration so the case-type's pre-call population
	 * stays intact.
	 */
	resetSampleData(args: ResetSampleDataArgs): Promise<{
		deleted: number;
		inserted: number;
	}>;

	/**
	 * Every kept value of the case type, newest first, with the
	 * restore verdict computed against the CURRENTLY-stored schema —
	 * see {@link ParkedValueEntry}. Tenant-bound through the `cases`
	 * join (an entry is only as visible as its case row).
	 */
	listParkedValues(args: {
		appId: string;
		caseType: string;
	}): Promise<ParkedValueEntry[]>;

	/**
	 * The user-driven restore: write the named entries' values back
	 * under their keys and delete the restored entries. Same safety
	 * core as {@link SchemaCaseStore.unparkValues} — row exists, value
	 * conforms to the currently-stored schema; a blocked entry is
	 * KEPT — plus the tenant gate (an id whose case row sits outside
	 * the bound Project counts as `kept`, never touched) and the
	 * dismissed gate (a DISMISSED id counts as `kept`: its case may be
	 * live with a peer's replacement under the slot, so a stale
	 * client's Put back never overwrites — move back to review first).
	 * Unlike the automatic restores, this human decision OVERWRITES an
	 * occupied slot; a displaced value that isn't redundant with the
	 * original is archived as a new dismissed entry (`displaced`
	 * counts them), so no overwrite ever destroys data.
	 */
	restoreParkedValues(args: {
		appId: string;
		ids: ReadonlyArray<string>;
	}): Promise<{ restored: number; kept: number; displaced: number }>;

	/**
	 * Toggle the soft archive on the named entries. Dismissing never
	 * deletes — the entry leaves the active list (and the discovery
	 * badge count, and the winning-sync auto-restore's candidate set)
	 * but stays findable and restorable under the Dismissed filter;
	 * `dismissed: false` is the undo. Returns the toggled count;
	 * tenant-gated like {@link CaseStore.restoreParkedValues}.
	 */
	setParkedValuesDismissed(args: {
		appId: string;
		ids: ReadonlyArray<string>;
		dismissed: boolean;
	}): Promise<number>;

	/**
	 * The "Replace" path: write `value` to the entry's case property
	 * through the standard validated `update` (schema validation,
	 * orphan shed, `modified_on` stamp), then dismiss the entry — the
	 * original value stays readable under the Dismissed filter rather
	 * than deleting. Throws `ParkedValueNotFoundError` when the bound
	 * Project cannot see the entry and
	 * `CasePropertiesValidationError` when the value doesn't fit the
	 * property's current declaration.
	 */
	replaceParkedValue(args: {
		appId: string;
		id: string;
		value: JsonValue;
	}): Promise<void>;
}

/** The loss of a catalog annotation only retires storage when no writer or
 * built-in supplies the property. Whole-type retirement retains its schema. */
export function removalRetiresCaseProperty(
	type: CaseType | undefined,
	property: string,
): boolean {
	return (
		type !== undefined &&
		!isStandardCaseListProperty(property) &&
		!type.properties.some((entry) => entry.name === property)
	);
}

/**
 * Build the `name → CaseType` map every compiler in the stack reads
 * from `TermCompileContext.caseTypeSchemas`. The case-store's
 * `query` / `count` / `applySchemaChange` accept this map directly;
 * external callers pre-compute it from a blueprint at the boundary so
 * the case-store interface stays decoupled from the full blueprint
 * shape. A `null` `caseTypes` yields an empty map.
 *
 * The entries are the MATERIALIZABLE case types
 * (`lib/domain/effectiveCaseTypes.ts::materializableCaseTypes`) —
 * declared annotations with writer-derived `data_type`s filled, plus
 * writer-derived entries, WITHOUT the implicit standard entries. Both
 * halves are load-bearing:
 *
 *   - Derived types keep the compiler in lockstep with the type
 *     checker: a comparison the checker admits as date-typed compiles
 *     with a date cast, and a writer-derived property resolves in
 *     `compileTerm.lookupDataType` rather than throwing.
 *   - Implicit standard entries stay out; an explicitly declared standard
 *     entry remains for authoring metadata and order. Standard-name references
 *     resolve through
 *     `sql/dataTypeTokens.ts::RESERVED_SCALAR_COLUMN_BY_PROPERTY` onto their
 *     scalar columns before the map is consulted. The JSON-schema and index
 *     projections separately exclude every scalar-backed name, so retaining
 *     the catalog entry cannot create a duplicate JSONB value or dead index.
 *
 * The writer-derived halves are whole-app answers remembered for a
 * settled document, so the parameter is a `BlueprintDoc`: a caller
 * holding a blueprint read from storage or a request settles it where
 * it is born (`hydratePersistedBlueprint`), once.
 */
export function buildCaseTypeMap(
	blueprint: BlueprintDoc | undefined,
): ReadonlyMap<string, CaseType> {
	if (blueprint === undefined) {
		return new Map();
	}
	const map = new Map<string, CaseType>();
	for (const caseType of materializableCaseTypes(blueprint)) {
		map.set(caseType.name, caseType);
	}
	// The worker's own case joins the catalog HERE and nowhere above. It is a
	// storable case type but not an authorable one: no module lists it, no form
	// creates one, and no picker offers it, so it stays out of
	// `effectiveCaseTypes` and enters at the storage boundary, which is exactly
	// the set of callers that must resolve a `commcare-user` property's type to
	// read or write a row. `lib/domain/usercase.ts` is why it looks the way it
	// does.
	map.set(USERCASE_CASE_TYPE, effectiveWorkerCaseType(blueprint));
	// A search's claim joins at the same boundary for the same reason: Preview
	// writes claim rows (`CaseStore.claimCases`), and no author declares the
	// type (`lib/domain/caseClaim.ts`).
	map.set(CASE_CLAIM_CASE_TYPE, caseClaimCaseType());
	return map;
}
