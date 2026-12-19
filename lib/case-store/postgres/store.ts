import { recordWebFormActivity } from "@/lib/db/previewWebActivity";
import { RESERVED_CASE_OPERATION_TYPES } from "@/lib/domain";
import {
	caseChoiceValueTokens,
	normalizeCaseScalarTextValue,
} from "@/lib/domain/caseScalarText";
import {
	APP_TEST_RECORD_LIMIT,
	CASE_SELECTION_MAXIMUM,
} from "@/lib/domain/caseSelectionLimits";
import { submittedActivityFacts } from "@/lib/domain/connectSubmissionFacts";
import {
	exactWholeDecimal,
	numericAnswerText,
} from "@/lib/domain/expression/numberLiteral";
import { CaptureSubmissionRejectedError } from "../errors";
import {
	FLAT_CLOSE_CASE_BYTES,
	FLAT_CLOSE_SELECTED_RECORDS,
	FlatClosePayloadTooLargeError,
} from "../flatCloseBudget";
import type { AndroidCalloutRecordKey, DetailSearchSnapshot } from "../store";
import { isDeferredWait, withDeferredFilterValues } from "./deferredSortWaits";
import { orderDeviceRestore } from "./deviceRestoreOrder";
import {
	materializePreviewSelection,
	type PreviewSelectionAudience,
	type PreviewSelectionDraft,
	readSealedPreviewSelection,
	snapshotPreviewSelection,
} from "./previewCaseSelections";
import {
	type SearchSupportingCases,
	searchSupportingIds,
} from "./searchSupportingIds";

// lib/case-store/postgres/store.ts
//
// `PostgresCaseStore` — the only implementation of the `CaseStore`
// interface. Wraps the `Kysely<Database>` instance, threading the
// AST→Kysely predicate / expression / relation-path compilers into
// the live runtime.
//
// Architectural contract:
//
//   - **Structural tenant scoping.** Every tenant-bound read/write
//     adds `WHERE project_id = <bound>` to the underlying query and
//     stamps `owner_id = <owner>` (the CommCare case-owner, a separate
//     axis — not the tenant filter) on every insert; the JOIN-side
//     `project_id` filter on every joined `cases` row inside relation
//     walks lives at the compiler stack (`compileRelationPath`).
//     Cross-Project reads are structurally impossible. The per-row
//     SCHEMA migrations are the deliberate exception — their case-row work is
//     app-scoped (`(app_id, case_type)`, no tenant filter) so a schema change
//     migrates every member's rows. Their actor-free store nevertheless starts
//     every write with `apps FOR SHARE`, binding it to one current Project-move
//     winner for the transaction.
//   - **API-trust-boundary validation.** Writes validate the
//     candidate `properties` payload against the case-type's JSON
//     Schema (the row in `case_type_schemas`) via `ajv` BEFORE the
//     write reaches Postgres. The schema row is fetched on demand
//     and the compiled validator is cached per
//     `(appId, caseType, schemaContent)`. There is no in-database
//     trigger and no `pg_jsonschema` dependency.
//   - Schema and row migrations commit atomically. Case indexes are a fixed
//     fleet-wide set on tenant, app and type identity; authoring properties
//     never creates DDL or adds planner/lock overhead for other apps.

import { isDeepStrictEqual } from "node:util";
import type Ajv2020 from "ajv/dist/2020";
import type { ValidateFunction } from "ajv/dist/2020";
import {
	type AliasedExpression,
	type Insertable,
	type InsertObject,
	type Kysely,
	type RawBuilder,
	type Selectable,
	type SelectQueryBuilder,
	sql,
	type Transaction,
} from "kysely";
import { v7 as uuidv7 } from "uuid";
import type { CasePropertyDataType, CaseType } from "@/lib/domain";
import {
	CASE_CLAIM_CASE_TYPE,
	CASE_CLAIM_HOST_INDEX,
	CASE_SCALAR_PROPERTY_NAMES,
	casePropertyDataTypes,
	prepareCaseScalarTextValue,
	USERCASE_CASE_TYPE,
	usercaseChangedFields,
} from "@/lib/domain";
import {
	isCaseWritePropertyName,
	readCasePropertyNameSchema,
} from "@/lib/domain/casePropertyName";
import {
	acceptsRetainedCaseText,
	casePropertyDataTypeSchema,
} from "@/lib/domain/casePropertyTypes";
import { needsCaseDatumNodeTest } from "@/lib/domain/expression/caseDatumNodeTest";
import {
	compileCasePropertyValidator,
	createCasePropertyValidator,
} from "@/lib/domain/expression/casePropertyValidator";
import {
	compilerBugMessage,
	unhandledKindMessage,
} from "@/lib/domain/expression/errors";
import {
	type CaseTypeJsonSchema,
	caseTypeToJsonSchema,
	schemaForDataType,
} from "@/lib/domain/expression/jsonSchema";
import { isWriteAssignable } from "@/lib/domain/expression/ruleSets";
import { drawsPerCaseRowCheck } from "@/lib/domain/expression/vocabulary/caseRowDraws";
import { ownRecordValue, recordFromEntries } from "@/lib/domain/records";
import {
	caseDatetimeValue,
	paddedTimeOfDay,
} from "@/lib/domain/temporalValues";
import { safePersistedSequence } from "@/lib/utils/persistedSequence";
import { aliasLinkDigest } from "../aliasLinkWitness";
import {
	AutomationHostAmbiguityError,
	CaseNotFoundError,
	CasePropertiesValidationError,
	CasePropertyHasSavedValuesError,
	CaseTypeNotInBlueprintError,
	ParkedValueNotFoundError,
	requireClaimCaseIds,
	SchemaNotSyncedError,
	TileGroupingAmbiguityError,
} from "../errors";
import { resolveNativeSearchCriteria } from "../nativeSearchCriteria";
import { receivedCaseDatetimeText } from "../receivedDatetime";
import {
	restoredCasePropertyText,
	restoredLegacyWallClock,
	schemaDecimalFields,
	withDeviceDecimals,
	withSnapshotDecimals,
} from "../restoredCaseValue";
import type { SampleCaseGenerator } from "../sample/generator";
import {
	type CaseSearchRequest,
	CaseSearchUnavailableError,
} from "../searchRequest";
import type { ExpressionCompileContext } from "../sql";
import {
	buildRestoreScope,
	compileCaseDatumNodeTest,
	compileDeviceTextExpression,
	compileExpression,
	compileListFilter,
	compileRecordColumnValue,
	compileRelationPath,
	expressionContextFor,
	type PredicateCompileContext,
	type RestoreScopeQuery,
	searchRelatedLiveScope,
} from "../sql";
import { compileCaseDistance } from "../sql/compileCaseDistance";
import { compileDetailCaseCollection } from "../sql/compileDetailCaseCollection";
import { compileDetailPlaceCollection } from "../sql/compileDetailPlaceCollection";
import {
	compileMixedRecordColumnValue,
	compileSharedSearchSort,
	rowEffects,
} from "../sql/compileExpression";
import { compileLookupCollection } from "../sql/compileLookup";
import type {
	CaseIndicesTable,
	CasesTable,
	Database,
	JsonObject,
	JsonValue,
	ParkedCaseValuesTable,
} from "../sql/database";
import { RESERVED_SCALAR_COLUMN_BY_PROPERTY } from "../sql/dataTypeTokens";
import {
	caseTypeAt,
	compileStoredDate,
	matchesCaseTypes,
} from "../sql/restoredCaseText";
import { LIST_REPLAY_LIMIT } from "../sql/sleepWait";
import {
	type SubqueryDb,
	subqueriesOf,
	withStatementCtes,
} from "../sql/statementDb";
import type {
	ApplyCasePropertyRenameArgs,
	ApplyCaseTypeSchemaRetirementArgs,
	ApplySchemaChangeArgs,
	CalculatedValue,
	CaseFilterReading,
	CaseInsert,
	CasePropertyRenameReport,
	CaseRow,
	CaseRowWithCalculated,
	CaseStore,
	CaseUpdate,
	CaseUpdateArgs,
	ClaimCasesArgs,
	ConversionImpact,
	CountArgs,
	DetailCaseRowsQuery,
	DetailFixtureRow,
	DetailFixtureRowsQuery,
	DeviceCaseDatabase,
	GenerateSampleDataArgs,
	GroupedQueryArgs,
	GroupedQueryResult,
	MigrationReport,
	ParkedValueEntry,
	PrivateCaseColumn,
	ProjectSearchSort,
	QueryArgs,
	RelatedRead,
	ResetSampleDataArgs,
	RestoreScope,
	SchemaChangeKind,
	SearchResultInstance,
	SearchResultsPage,
	SelectedParentCases,
} from "../store";
import {
	ANDROID_CALLOUT_STRENGTH,
	CasePropertyRenameStorageConflictError,
} from "../store";
import type {
	ApplySubmissionArgs,
	SubmissionEnvelopeResult,
} from "../submission";
import { parseSubmissionEnvelopeResult } from "../submission";
import { clearCaseIndices, replaceCaseIndex } from "./caseIndexWrites";
import {
	type DeviceCaseReadMetadata,
	readsSubmittedDeviceCases,
	withSubmittedDeviceCases,
} from "./deviceCaseRead";
import { caseSchemaIndexLockScope } from "./indexIdentity";
import {
	checkSearchAncestorWindows,
	checkSearchCalendarOperands,
	checkSearchSubcaseWindow,
} from "./nativeSearchMatching";
import { retireCaseTypeSchemasInTransaction } from "./schemaRetirement";
import {
	indexedSearchCondition,
	searchPopulationIds,
} from "./searchPopulation";
import {
	type ProjectedColumn,
	prepareSearchSort,
	type SearchSortProjection,
} from "./searchSort";
import {
	compileOrderCalculation,
	displayedRows,
	FILTER_WHOLE_LIST,
	SORTED_ROWS,
	type SortProjection,
	type SortTerm,
	sortedBy,
	sortedPage,
	withoutCtes,
} from "./sortKeys";
import {
	applyLinkEffect,
	type DeviceCaseTimes,
	type DeviceCaseWrites,
	type DeviceOwner,
	executeSubmissionEnvelope,
	type LinkedPropertyWrite,
	openingLinkedRoute,
	prepareSubmissionEnvelope,
	type ReceivedCaseDevicePatch,
	type SubmissionEnvelopeHost,
	type SubmittedCaseAttribution,
	submittedCaseStamp,
} from "./submissionEnvelope";
import {
	completeSubmissionReceipt,
	prepareSubmissionReceipt,
} from "./submissionReceipt";
import { tileConnectionRows, tileConnectionValue } from "./tileConnectionTest";
import { ajvErrorToCaseFailure } from "./validationFailure";

/**
 * Construction arguments. Production callers go through
 * `withProjectContext(projectId, actorUserId, ownerId)` (tenant-bound) or
 * `withSchemaContext()` (schema-only); tests construct directly with a
 * per-test isolated Kysely instance and either the heuristic generator
 * or a stub.
 *
 * `projectId` / `actorUserId` are `null` for a schema-only store
 * (`withSchemaContext`): schema operations are actor-free and app-scoped,
 * while their injected authorization fence locks the live app and observes
 * its current Project inside each write transaction. Every tenant-bound read/write reads
 * them through `requireProjectId()` / `requireActorUserId()`, which
 * throw if reached on a schema-only store — unreachable in practice
 * because `withSchemaContext` returns the narrow `SchemaCaseStore`
 * type that exposes no such method.
 */
export interface PostgresCaseStoreArgs {
	/** Server-derived identity of an authenticated Preview device. */
	deviceRestoreKey?: string;
	/** Only set after the caller verifies all relations in a private App Test clone. */
	appTestNamespace?: true;
	readSearchConfiguration?: (
		tx: Transaction<Database>,
		scope: { appId: string; projectId: string },
		selector: import("../searchRequest").SearchConfigurationSelection,
		requestedTypes: readonly string[],
	) => Promise<import("../nativeSearchCriteria").ResolvedSearchConfiguration>;
	projectId: string | null;
	actorUserId: string | null;
	/**
	 * The CommCare worker whose `owner_id` new rows carry and whose identity
	 * `acting-user` resolves to. Distinct from `actorUserId`, which is the
	 * Nova member and the ONLY thing that authorizes: previewing as a persona
	 * runs as that persona while the signed-in member still authorizes.
	 * Explicit at every construction site so adding a second identity can
	 * never silently inherit the authorizing member.
	 */
	ownerId: string | null;
	db: Kysely<Database>;
	sampleGenerator: SampleCaseGenerator;
	/**
	 * Production-only fresh authorization fence for actor case mutations. It
	 * runs as the first operation in the SAME transaction as the case write;
	 * direct package tests may omit it because they exercise storage mechanics
	 * without app-state/auth tables.
	 */
	authorizeMutation?: (
		tx: Transaction<Database>,
		args: {
			readonly appId: string;
			readonly projectId: string;
			readonly actorUserId: string;
		},
	) => Promise<{ readonly appMutationSeq: number }>;
	/**
	 * Production-only app-placement fence for actor-free schema mutations. It
	 * runs first in the schema/data transaction and holds `apps FOR SHARE` so a
	 * Project move cannot straddle the write. Direct storage tests may omit it.
	 */
	authorizeSchemaMutation?: (
		tx: Transaction<Database>,
		args: { readonly appId: string },
	) => Promise<void>;
}

function assertNullableNonblankIdentity(
	value: string | null,
	label: string,
): void {
	if (value === null) return;
	if (typeof value === "string" && value.trim().length > 0) return;
	throw new Error(`${label} identity must be a nonblank string or null.`);
}

/**
 * Cached compiled-validator entry. Cache lookups compare against
 * the JSON-stringified schema content so a `case_type_schemas` row
 * update invalidates the cached validator without manual eviction.
 */
interface ValidatorCacheEntry {
	linkedOnly: boolean;
	schemaJson: string;
	validate: ValidateFunction<unknown>;
	/** Property keys the schema declares — the merged-update strip's allowlist. */
	declared: ReadonlySet<string>;
	lexicallyRetainedProperties: ReadonlySet<string>;
}

/** An archived leaf can return unchanged to the type that already held it. */
function isParkedRetainedCaseText(
	value: unknown,
	fromType: string,
	toType: CasePropertyDataType | undefined,
): boolean {
	return (
		typeof value === "string" &&
		toType !== undefined &&
		fromType === toType &&
		acceptsRetainedCaseText(toType)
	);
}

/** Whether a data type is a number Nova validates new answers against. */
function isNumericDataType(
	type: CasePropertyDataType | undefined,
): type is "int" | "decimal" {
	return type === "int" || type === "decimal";
}

/** AJV checks the numeric value of a known submitted number. Keep the
 * string itself wherever it is stored, including when a parked value returns. */
function submittedDecimalValidationValue(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const number = Number(value);
	return Number.isFinite(number) && numericAnswerText(number) === value
		? number
		: value;
}

/**
 * The value a parked entry goes back as under its property's current
 * declaration, or `undefined` where that declaration rejects it. Under the
 * declaration it was parked from it goes back as it was stored, retained
 * text included (`isParkedRetainedCaseText`). Under another it
 * goes back as converting the one to the other writes it (`tryCastValue`),
 * so a restore never reads differently from the direct conversion: a whole
 * number's `7` restored under a decimal stays the text `7` the worker read,
 * and a decimal's `7` restored under a whole number the text `7.0`.
 */
function parkedValueRestoredAs(
	value: unknown,
	fromType: string,
	currentType: CasePropertyDataType | undefined,
	validate: ValidateFunction<unknown>,
): { readonly value: unknown } | undefined {
	const parkedFrom = casePropertyDataTypeSchema.safeParse(fromType);
	if (
		currentType !== undefined &&
		parkedFrom.success &&
		parkedFrom.data !== currentType
	) {
		const cast = tryCastValue(value, currentType, parkedFrom.data);
		return cast.ok ? { value: cast.value } : undefined;
	}
	if (isParkedRetainedCaseText(value, fromType, currentType)) return { value };
	const candidate = isNumericDataType(currentType)
		? submittedDecimalValidationValue(value)
		: value;
	return validate(candidate) === true ? { value } : undefined;
}

/** HQ resolves `parent/...` through every live `parent` identifier, regardless
 * of child/extension relationship. `host/...` resolves only the first live
 * extension. Nova gives that otherwise storage-order-dependent choice a stable
 * order: the canonical `parent` extension first, then identifier and target. */
function automationRelationIndexFilter(args: {
	readonly scope: "parent" | "host";
	readonly caseAlias: string;
	readonly indexAlias: string;
	readonly firstHostAlias: string;
}) {
	if (args.scope === "parent") {
		return sql<boolean>`${sql.ref(`${args.indexAlias}.identifier`)} = 'parent'`;
	}
	return sql<boolean>`(
		${sql.ref(`${args.indexAlias}.identifier`)},
		${sql.ref(`${args.indexAlias}.ancestor_id`)}
	) = (
		select
			${sql.ref(`${args.firstHostAlias}.identifier`)},
			${sql.ref(`${args.firstHostAlias}.ancestor_id`)}
		from case_indices as ${sql.ref(args.firstHostAlias)}
		where ${sql.ref(`${args.firstHostAlias}.case_id`)} = ${sql.ref(`${args.caseAlias}.case_id`)}
			and ${sql.ref(`${args.firstHostAlias}.relationship`)} = 'extension'
			and ${sql.ref(`${args.firstHostAlias}.depth`)} = 1
		order by
			case when ${sql.ref(`${args.firstHostAlias}.identifier`)} = 'parent' then 0 else 1 end,
			${sql.ref(`${args.firstHostAlias}.identifier`)} asc,
			${sql.ref(`${args.firstHostAlias}.ancestor_id`)} asc
		limit 1
	)`;
}

/** Python's `str.strip()` whitespace repertoire, which HQ uses for
 * HAS_VALUE / HAS_NO_VALUE. PostgreSQL's locale-dependent `[[:space:]]`
 * disagrees for characters including NBSP, OGHAM SPACE MARK, FIGURE SPACE,
 * NARROW NO-BREAK SPACE, and the U+001C..U+001F separators. An explicit trim
 * set keeps Preview independent of the database locale and Python-equivalent. */
const PYTHON_STRIP_WHITESPACE = String.fromCodePoint(
	0x0009,
	0x000a,
	0x000b,
	0x000c,
	0x000d,
	0x001c,
	0x001d,
	0x001e,
	0x001f,
	0x0020,
	0x0085,
	0x00a0,
	0x1680,
	0x2000,
	0x2001,
	0x2002,
	0x2003,
	0x2004,
	0x2005,
	0x2006,
	0x2007,
	0x2008,
	0x2009,
	0x200a,
	0x2028,
	0x2029,
	0x202f,
	0x205f,
	0x3000,
);

function automationStringHasValue(
	value: RawBuilder<string | null>,
): RawBuilder<boolean> {
	return sql<boolean>`btrim(coalesce(${value}, ''), ${PYTHON_STRIP_WHITESPACE}) <> ''`;
}

/**
 * Lower the admitted shared regex subset to PostgreSQL ARE while preserving
 * Python `re.match`'s default newline behavior. PostgreSQL's default `.` also
 * consumes newlines, while its newline-sensitive modes change negated classes
 * and anchor semantics that Python leaves alone. Rewrite only the two tokens
 * whose defaults differ instead: `.` excludes LF, and `$` also succeeds just
 * before one final LF. Escaped tokens and tokens inside character classes stay
 * literal. The domain validator has already admitted the authored pattern.
 */
function postgresAutomationRegex(pattern: string): string {
	let escaped = false;
	let inClass = false;
	let lowered = "";
	for (const character of pattern) {
		if (escaped) {
			lowered += character;
			escaped = false;
			continue;
		}
		if (character === "\\") {
			lowered += character;
			escaped = true;
			continue;
		}
		if (character === "[" && !inClass) {
			inClass = true;
			lowered += character;
			continue;
		}
		if (character === "]" && inClass) {
			inClass = false;
			lowered += character;
			continue;
		}
		if (!inClass && character === ".") {
			lowered += "[^\\x0A]";
			continue;
		}
		if (!inClass && character === "$") {
			lowered += "(?=\\x0A?\\Z)";
			continue;
		}
		lowered += character;
	}
	return `(?cs)\\A(?:${lowered})`;
}

/** HQ's day-offset criteria compare calendar dates, not instants. Dynamic
 * date/datetime values expose their leading calendar date, which preserves
 * an explicit offset's authored calendar day instead
 * of routing it through the Postgres session timezone. Standard timestamps are
 * stored in UTC and are truncated there, matching HQ's model datetime. */
function automationCriterionDateForAlias(alias: string, property: string) {
	const scalar = RESERVED_SCALAR_COLUMN_BY_PROPERTY.get(property);
	if (scalar !== undefined) {
		return sql<Date | null>`timezone('UTC', ${sql.ref(`${alias}.${scalar.column}`)})::date`;
	}
	const storedText = sql<string | null>`${sql.ref(
		`${alias}.properties`,
	)} ->> ${property}`;
	return sql<Date | null>`case
		when pg_input_is_valid(${storedText}, 'timestamptz')
			and ${storedText} !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ]24:'
		then ${compileStoredDate(sql`substring(${storedText} from 1 for 10)`)}
	end`;
}

function automationDateCriterionClause(criterion: {
	readonly property: string;
	readonly days: number;
	readonly matchType:
		| "date-days-before"
		| "date-days-lte"
		| "date-days-gt"
		| "date-days";
	readonly scope: "case" | "parent" | "host";
}) {
	const comparisonForAlias = (alias: string) => {
		const storedDate = automationCriterionDateForAlias(
			alias,
			criterion.property,
		);
		const today = sql<Date>`timezone('UTC', now())::date`;
		const threshold = sql<Date>`${storedDate} + ${criterion.days}::integer`;
		switch (criterion.matchType) {
			case "date-days-before":
				return sql<boolean>`${today} < ${threshold}`;
			case "date-days-lte":
				return sql<boolean>`${today} <= ${threshold}`;
			case "date-days-gt":
				return sql<boolean>`${today} > ${threshold}`;
			case "date-days":
				return sql<boolean>`${today} >= ${threshold}`;
		}
	};
	if (criterion.scope === "case") return comparisonForAlias("c");
	const relatedComparison = comparisonForAlias("automation_date_related");
	return sql<boolean>`exists (
		select 1
		from case_indices as automation_date_index
		join cases as automation_date_related
			on automation_date_related.case_id = automation_date_index.ancestor_id
			and automation_date_related.app_id = c.app_id
			and automation_date_related.project_id = c.project_id
		where automation_date_index.case_id = c.case_id
			and ${automationRelationIndexFilter({
				scope: criterion.scope,
				caseAlias: "c",
				indexAlias: "automation_date_index",
				firstHostAlias: "automation_date_first_host",
			})}
			and automation_date_index.depth = 1
			and ${relatedComparison}
	)`;
}

/** The Postgres-backed implementation of `CaseStore`. */
/**
 * Window columns the grouped read materializes and then strips.
 *
 * They ride the same `__nova_` namespace the calculated-column prefix
 * uses, for the same reason: a `cases` column can never collide with
 * one, so the partition between "a case's data" and "this query's
 * bookkeeping" is structural rather than a naming convention somebody
 * has to remember.
 */
const GROUP_KEY_ALIAS = "__nova_group_key";
const GROUP_CONNECTIONS_ALIAS = "__nova_group_connections";
const GROUP_AMBIGUITY_ALIAS = "__nova_group_ambiguity";

const ROW_ORDINAL_ALIAS = "__nova_row_ordinal";
const GROUP_FIRST_ALIAS = "__nova_group_first";
const GROUP_ORDINAL_ALIAS = "__nova_group_ordinal";
const TOTAL_GROUPS_ALIAS = "__nova_total_groups";
const TOTAL_ROWS_ALIAS = "__nova_total_rows";
/** Whether the searching worker's restore holds a search population row;
 *  moved onto the row's `heldOnDevice`. */
const HELD_ON_DEVICE_ALIAS = "__nova_held_on_device";
/** A page of a list's rows, as its display columns read the case: under the
 *  case's own alias. */
const PAGE_ROWS = "c";
/** The order a page with no sort carries for the query around it. */
const PAGE_ORDER_ALIAS = "__nova_page_order";

/**
 * Whether a read shows a window of its list: a limit, or rows skipped. A read
 * with neither shows every row, so it keeps one level and its display columns
 * beside its order.
 */
export function readsAPage(args: {
	readonly limit?: number;
	readonly offset?: number;
}): boolean {
	return args.limit !== undefined || (args.offset ?? 0) > 0;
}
/** A list's filtered read, and an order that comes ahead of any other: the
 *  order a completed Search's datum gives its rows, or a callout's. */
type CaseSelect = ReturnType<PostgresCaseStore["buildCaseSelect"]> & {
	readonly leadingOrder?: RawBuilder<unknown>;
};

const GROUPED_ROW_ALIASES = [
	GROUP_KEY_ALIAS,
	GROUP_CONNECTIONS_ALIAS,
	GROUP_AMBIGUITY_ALIAS,
	ROW_ORDINAL_ALIAS,
	GROUP_FIRST_ALIAS,
	GROUP_ORDINAL_ALIAS,
	TOTAL_GROUPS_ALIAS,
	TOTAL_ROWS_ALIAS,
] as const;

function searchPopulationWithRestoreMessage(where: "query" | "count"): string {
	return compilerBugMessage({
		where: `case-store.PostgresCaseStore.${where}`,
		invariant: "a read carried both a restore scope and a search population",
		detail:
			"A device read is bound by the worker's restore; a search reads the Project's open cases past it. Pass `restoreScope` for the one and `searchPopulation` for the other.",
	});
}

/** Test the display fields only after the tab has selected its rows.
 * In particular, a child of another case cannot reach a missing prompt
 * read here. OFFSET 0 keeps PostgreSQL from pushing that test into the
 * collection's own WHERE. The outer query keeps the identical row shape. */
function visibleDetailRows<Schema, Table extends keyof Schema, Row>(
	rows: SelectQueryBuilder<Schema, Table, Row>,
	rowAlias: string,
	reads: readonly RelatedRead[] | undefined,
	context: ExpressionCompileContext,
) {
	if (!reads) return rows;
	const selected = context.bindings.searchInputsNotLoaded
		? (context.db
				.selectFrom(rows.offset(sql.lit(0)).as(rowAlias))
				.selectAll(rowAlias) as unknown as typeof rows)
		: rows;
	return selected.where(detailRecordsHaveValues(reads, context));
}

/** Core's Entity field validity excludes empty text, but retains zero and false. */
function detailRecordsHaveValues(
	reads: readonly RelatedRead[],
	context: ExpressionCompileContext,
) {
	const values = reads.map(({ expression, showOwner, display }) => {
		const raw = compileRecordColumnValue(
			expression,
			showOwner ? { ...context, showColumnOwnerName: true } : context,
			"text",
		);
		const shown =
			display === "distance"
				? compileCaseDistance(raw, context.bindings.viewerLocation, "display")
				: raw;
		return sql<boolean>`coalesce(cast(${shown} as text), '') <> ''`;
	});
	// Android loads every field of a records tab before removing blank
	// rows. An earlier nonempty field must not hide a later prompt read,
	// even on a row beyond the requested page. Only collect the booleans.
	if (context.bindings.searchInputsNotLoaded && values.length > 1)
		return sql<boolean>`array_position(array[${sql.join(values)}], true) is not null`;
	return values.length
		? sql<boolean>`(${sql.join(values, sql` or `)})`
		: sql<boolean>`false`;
}

/** The SQL clock carrier is private to the columns that requested it.
 * A genuine one-item selection elsewhere must stay a selection. */
function displayCalculation(
	column: NonNullable<QueryArgs["calculated"]>[number],
	context: ExpressionCompileContext,
	clocks: Set<string>,
	projection: "display" | "fixture" = "display",
) {
	if ("deviceText" in column)
		return compileDeviceTextExpression(column.expression, context);
	if (column.resultSearchAnswers || column.localResultCalculation)
		context = {
			...context,
			printedCaseRoot: "results",
			...(column.resultSearchAnswers && {
				bindings: {
					...context.bindings,
					searchInputs: column.resultSearchAnswers,
				},
			}),
		};
	if (projection === "display" && !("kind" in column))
		return compileExpression(column.expression, context);
	return compileRecordColumnValue(
		column.expression,
		context,
		projection,
		() => {
			clocks.add(column.uuid);
		},
	);
}

function displayedValue(value: unknown, heldClock?: boolean): CalculatedValue {
	if (heldClock && Array.isArray(value))
		return typeof value[0] === "string" ? new Date(value[0]) : null;
	return value as CalculatedValue;
}

export class PostgresCaseStore implements CaseStore {
	/**
	 * Bound Project (tenant) for every read/write, or `null` for a
	 * schema-only store (`withSchemaContext`). `null` only on a store
	 * whose typed surface is `SchemaCaseStore`, so a tenant-bound method
	 * never observes it — `requireProjectId()` guards regardless.
	 */
	private readonly projectId: string | null;
	/**
	 * The Nova member acting on this store, or `null` on a schema-only one.
	 * AUTHORIZATION ONLY — every fresh-authorization fence keys on it, so it
	 * must always be a real account and must never be a value the blueprint
	 * can choose.
	 */
	private readonly actorUserId: string | null;
	private readonly readSearchConfiguration: PostgresCaseStoreArgs["readSearchConfiguration"];
	/**
	 * The CommCare worker: stamped as `owner_id` (the case-owner) on every
	 * inserted case and resolved for `acting-user`. Not a tenant boundary —
	 * the reserved axis future location-based access carves on — which is
	 * exactly why it may be a persona while `actorUserId` stays the member.
	 */
	private readonly ownerId: string | null;
	private readonly db: Kysely<Database>;
	private readonly appTestNamespace: boolean;
	private readonly deviceRestoreKey: string | undefined;
	private readonly ajv: Ajv2020;
	private readonly validatorCache: Map<string, ValidatorCacheEntry>;
	private readonly sampleGenerator: SampleCaseGenerator;
	private readonly authorizeMutationCallback:
		| NonNullable<PostgresCaseStoreArgs["authorizeMutation"]>
		| undefined;
	private readonly authorizeSchemaMutationCallback:
		| NonNullable<PostgresCaseStoreArgs["authorizeSchemaMutation"]>
		| undefined;

	constructor(args: PostgresCaseStoreArgs) {
		this.readSearchConfiguration = args.readSearchConfiguration;
		assertNullableNonblankIdentity(args.projectId, "Project");
		assertNullableNonblankIdentity(args.actorUserId, "actor");
		assertNullableNonblankIdentity(args.ownerId, "owner");
		this.projectId = args.projectId;
		this.actorUserId = args.actorUserId;
		this.ownerId = args.ownerId;
		this.db = args.db;
		this.deviceRestoreKey = args.deviceRestoreKey;
		this.appTestNamespace = args.appTestNamespace === true;
		this.ajv = createCasePropertyValidator();
		this.validatorCache = new Map();
		this.sampleGenerator = args.sampleGenerator;
		this.authorizeMutationCallback = args.authorizeMutation;
		this.authorizeSchemaMutationCallback = args.authorizeSchemaMutation;
	}

	/** App tests hold authorization, effects and the step receipt in one outer
	 * transaction. Only data operations join it; schema operations still own
	 * their transactions and cannot be used through the test-store surface. */
	private async dataTransaction<T>(
		body: (tx: Transaction<Database>) => Promise<T>,
		repeatableRead = false,
	): Promise<T> {
		if (this.db.isTransaction) return body(this.db as Transaction<Database>);
		const transaction = this.db.transaction();
		return (
			repeatableRead
				? transaction.setIsolationLevel("repeatable read")
				: transaction
		).execute(body);
	}

	/** A read that remembers the device's restore order writes it in its own
	 * repeatable-read transaction (`deviceRestoreOrder.ts`). Another request of
	 * the same device that changed the order after this read's snapshot fails
	 * the write with a serialization failure, and the whole read runs again.
	 * Inside a caller's transaction the caller owns the retry. */
	private async rereadOnRestoreOrderChange<T>(
		read: () => Promise<T>,
		alsoRetry?: (error: unknown) => boolean,
	): Promise<T> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await read();
			} catch (error) {
				if (
					this.db.isTransaction ||
					attempt === 3 ||
					!(
						(this.deviceRestoreKey !== undefined &&
							(error as { code?: string } | null)?.code === "40001") ||
						alsoRetry?.(error)
					)
				)
					throw error;
			}
		}
	}

	/** Hold the live app's placement stable for one actor-free schema write. */
	private async authorizeSchemaMutation(
		trx: Transaction<Database>,
		appId: string,
	): Promise<void> {
		await this.authorizeSchemaMutationCallback?.(trx, { appId });
	}

	/**
	 * Re-prove the actor's edit capability and the app's Project placement on
	 * the caller's write transaction. The callback owns the cross-store app +
	 * membership locks; keeping this seam injected leaves the case-store's
	 * direct test constructor independent of app-state fixtures.
	 */
	private async authorizeMutation(
		trx: Transaction<Database>,
		appId: string,
	): Promise<{ readonly appMutationSeq: number } | undefined> {
		if (this.authorizeMutationCallback === undefined) return undefined;
		return await this.authorizeMutationCallback(trx, {
			appId,
			projectId: this.requireProjectId(),
			actorUserId: this.requireActorUserId(),
		});
	}

	/** Acquire every schema lock an operation needs in deterministic order. */
	private async lockValidators(
		trx: Transaction<Database>,
		appId: string,
		caseTypes: Iterable<string>,
	): Promise<ReadonlyMap<string, ValidatorCacheEntry>> {
		const validators = new Map<string, ValidatorCacheEntry>();
		for (const caseType of [...new Set(caseTypes)].sort()) {
			validators.set(caseType, await this.getValidator(appId, caseType, trx));
		}
		return validators;
	}

	/** A flat close does not change case properties. Hold the same active
	 * schema row as the validator, without transferring its data before the
	 * locked flat-close budget checks it. */
	private async lockFlatCloseCaseType(
		trx: Transaction<Database>,
		appId: string,
		caseType: string,
	): Promise<void> {
		const locked = await trx
			.selectFrom("case_type_schemas")
			.select("case_type")
			.where("app_id", "=", appId)
			.where("case_type", "=", caseType)
			.where("is_active", "=", true)
			.forShare()
			.executeTakeFirst();
		if (locked === undefined) throw new SchemaNotSyncedError(appId, caseType);
	}

	/**
	 * The bound Project id for a tenant-scoped read/write. Throws if
	 * reached on a schema-only store (`withSchemaContext`, `projectId =
	 * null`) — unreachable in practice because that factory returns the
	 * narrow `SchemaCaseStore` type, which exposes no tenant-bound
	 * method. The throw is the structural backstop a direct
	 * `PostgresCaseStore` misuse (a test, a future call site) would hit.
	 */
	private requireProjectId(): string {
		if (this.projectId === null) {
			throw new Error(
				compilerBugMessage({
					where: "case-store.PostgresCaseStore.requireProjectId",
					invariant:
						"a tenant-scoped read/write ran on a schema-only store (no bound Project)",
					detail:
						"This store was built by `withSchemaContext()` for app-scoped schema operations and carries no Project. A tenant-bound method (query / count / insert / update / close / traverse / generate / reset) requires one. Hint: build the store with `withProjectContext(projectId, actorUserId, ownerId)` for read/write work.",
				}),
			);
		}
		return this.projectId;
	}

	/**
	 * The Nova member every authorization fence keys on. Throws on a
	 * schema-only store — same structural backstop as
	 * {@link requireProjectId}.
	 */
	private requireActorUserId(): string {
		if (this.actorUserId === null) {
			throw new Error(
				compilerBugMessage({
					where: "case-store.PostgresCaseStore.requireActorUserId",
					invariant:
						"a tenant-bound write ran on a schema-only store (no bound actor to authorize against)",
					detail:
						"This store was built by `withSchemaContext()` and carries no actor. Every case write authorizes against the acting Nova member. Hint: build the store with `withProjectContext(projectId, actorUserId, ownerId)`.",
				}),
			);
		}
		return this.actorUserId;
	}

	/**
	 * The CommCare worker id to stamp as a new case's `owner_id`. Throws on
	 * a schema-only store — the insert paths are tenant-bound.
	 */
	private requireOwnerId(): string {
		if (this.ownerId === null) {
			throw new Error(
				compilerBugMessage({
					where: "case-store.PostgresCaseStore.requireOwnerId",
					invariant:
						"an insert ran on a schema-only store (no bound worker for `owner_id`)",
					detail:
						"This store was built by `withSchemaContext()` and carries no worker. An insert stamps `owner_id` (the CommCare case-owner) from the bound worker. Hint: build the store with `withProjectContext(projectId, actorUserId, ownerId)`.",
				}),
			);
		}
		return this.ownerId;
	}

	/**
	 * Serialize operations that create, replace, or change cases within one app
	 * + Project. `case_indices` cannot use a conventional FK because it also
	 * models CommCare relationship semantics, so reset and every relationship-
	 * capable writer take the same transaction-level advisory lock even when one
	 * particular row is parentless. Writes for unrelated apps/Projects remain
	 * concurrent.
	 */
	private async lockRelationshipWrites(
		trx: Transaction<Database>,
		appId: string,
	): Promise<void> {
		const scope = `nova:case-relationships:${this.requireProjectId()}:${appId}`;
		await sql`select pg_advisory_xact_lock(hashtextextended(${scope}, 0::bigint))`.execute(
			trx,
		);
	}

	/** Validate a relationship target after acquiring the shared lock. */
	private async requireParentCaseType(
		trx: Transaction<Database>,
		args: { appId: string; parentCaseId: string },
	): Promise<string> {
		const parent = await trx
			.selectFrom("cases as parent")
			.select("parent.case_type")
			.where("parent.app_id", "=", args.appId)
			.where("parent.case_id", "=", args.parentCaseId)
			.where("parent.project_id", "=", this.requireProjectId())
			.executeTakeFirst();
		if (parent === undefined) throw new CaseNotFoundError(args.parentCaseId);
		return parent.case_type;
	}

	/**
	 * Compile the running menu's selected-parent set into one structural
	 * constraint shared by row reads and counts. The child population is the
	 * union of direct children of every selected parent: through any
	 * non-extension index when `parentCases.index` is absent (HQ's
	 * `EntriesHelper.get_parent_filter`), through the index of exactly that
	 * identifier, whatever its relationship, when it is present
	 * (`EntriesHelper.get_parent_filter_by_ref_id`).
	 *
	 * The parent ids arrive from client runtime state, so membership alone is
	 * not enough: the first scalar subquery proves the COMPLETE ordered set
	 * belongs to this app, Project, and declared parent type. A missing,
	 * foreign-Project, or wrong-type id makes the whole constraint false rather
	 * than silently widening or narrowing the selection.
	 */
	private selectedParentCasesPredicate(
		appId: string,
		parentCases: SelectedParentCases | undefined,
	): RawBuilder<boolean> | undefined {
		if (parentCases === undefined) return undefined;
		if (
			parentCases.caseType.trim().length === 0 ||
			parentCases.caseIds.some((caseId) => caseId.trim().length === 0) ||
			new Set(parentCases.caseIds).size !== parentCases.caseIds.length ||
			(parentCases.index !== undefined && parentCases.index.trim().length === 0)
		) {
			throw new Error(
				compilerBugMessage({
					where: "case-store.PostgresCaseStore.selectedParentCasesPredicate",
					invariant:
						"a selected-parent constraint had a blank type, id or index identifier, or a duplicate id",
					detail:
						"Validate the running menu’s ordered unique parent selection before using it as a case-store constraint.",
				}),
			);
		}
		if (parentCases.caseIds.length === 0) return sql<boolean>`false`;

		const projectId = this.requireProjectId();
		const linkingIndex =
			parentCases.index === undefined
				? sql`selected_parent_index.relationship <> 'extension'`
				: sql`selected_parent_index.identifier = ${parentCases.index}`;
		return sql<boolean>`(
			(
				select count(*)
				from cases as selected_parent_case
				where selected_parent_case.app_id = ${appId}
					and selected_parent_case.project_id = ${projectId}
					and ${caseTypeAt("selected_parent_case", "casedb")} = any(${[parentCases.caseType, ...(parentCases.additionalCaseTypes ?? [])]}::text[])
					and selected_parent_case.case_id = any(${parentCases.caseIds}::text[])
			) = ${parentCases.caseIds.length}
			and exists (
				select 1
				from case_indices as selected_parent_index
				where selected_parent_index.case_id = c.case_id
					and selected_parent_index.ancestor_id = any(${parentCases.caseIds}::text[])
					and selected_parent_index.depth = 1
					and ${linkingIndex}
			)
		)`;
	}

	private caseDatumOrderOf(appId: string, resultIds?: readonly string[]) {
		return resultIds !== undefined
			? sql<{
					id: string;
					ordinal: number;
				}>`(select id, ordinal from unnest(${resultIds}::text[]) with ordinality as ordered(id, ordinal))`
			: sql<{
					id: string;
					ordinal: number;
				}>`(select id, ordinal from public.preview_restore_order
				cross join lateral unnest(case_ids) with ordinality as ordered(id, ordinal)
				where app_id=${appId} and project_id=${this.requireProjectId()}
				and device_key=${this.deviceRestoreKey ?? null} and expires_at>current_timestamp)`;
	}

	/** Share tenant scope, holds, projections and membership between list pages,
	 * counts, groups and selections. The caller owns the display sort and page. */
	private buildCaseSelect(
		args: QueryArgs,
		db = this.db,
		resultIds?: readonly string[],
		detail?: {
			anchor: RawBuilder<Selectable<CasesTable>>;
			expressionDb: SubqueryDb;
			sealedResults?: true;
			deviceCaseMetadata?: true;
		},
		searchResultSupportingIds?: readonly string[],
		indexedResultIds?: readonly string[],
	) {
		// A drawn independent sort already computes the entity's value.
		// Project that exact key into the quick filter, even on grouped pages.
		const ordered = new Set(
			(args.sort ?? []).flatMap((key) =>
				key.kind === "expression" && key.orderCalculation
					? [key.orderCalculation.uuid]
					: [],
			),
		);
		const distances = new Map(
			(args.sort ?? []).flatMap((key) =>
				key.kind === "distance" && key.mode !== "display"
					? [[key.valueId, key.expression] as const]
					: [],
			),
		);
		const related: ReadonlyArray<RelatedRead> = args.related ?? [];
		// A worker-distance field keeps its metres key without a sort rank.
		// Project it once, including when Sort by picks the same field.
		for (const read of related)
			if (read.distanceSortId && !distances.has(read.distanceSortId))
				distances.set(read.distanceSortId, read.expression);
		if (args.caseIds !== undefined) {
			if (
				args.caseIds.length > 100 ||
				args.caseIds.some((caseId) => caseId.trim().length === 0) ||
				new Set(args.caseIds).size !== args.caseIds.length
			) {
				throw new Error(
					compilerBugMessage({
						where: "case-store.PostgresCaseStore.query",
						invariant:
							"a selected-case identity constraint was blank, duplicated, or larger than 100 cases",
						detail:
							"Running multi-selection is an ordered unique set with a hard 100-case ceiling. Validate the plain-JSON selection at the request boundary before using it as a case-store constraint.",
					}),
				);
			}
		}

		// The restore closure, when the caller is standing at a device. It rides
		// the predicate context so relation walks apply it per hop too — a list
		// filtered by "households with an open member" must count only members
		// the worker's device holds.
		const restore = this.buildRestoreScopeFor(
			args.appId,
			args.restoreScope,
			db,
		);
		// A search reads past the restore, relation walks included; the
		// searching worker's closure only answers, per returned row, whether
		// the device already holds it.
		const heldBy = this.searchPopulationHeldBy(args, db);
		const ctx = this.buildPredicateContext({
			// The statement's subquery handle (`buildPredicateContext`), never
			// `creator`: the compile stack builds subqueries, a relation walk's
			// leaf and a `count`'s scalar select, and only the outermost
			// statement below attaches the CTEs, which it reads by name.
			db: detail?.expressionDb ?? db,
			appId: args.appId,
			caseType: args.caseType,
			schemas: args.caseTypeSchemas ?? new Map(),
			lookupTableSchemas: args.lookupTableSchemas,
			knownInputs: args.knownInputs,
			bindings: args.bindings ?? {},
			restore,
			reading: args.reading.filter,
		});
		// Calculated columns and sort keys read the row as the columns'
		// reading holds it; under an effective Search that is the results
		// instance, not the query that chose the rows.
		ctx.indexedResultIds = indexedResultIds;
		ctx.searchResultStorage = args.searchResultStorage;
		// Each row a relation walks is kept only if the Search delivered it.
		// The delivered IDs are a set the planner hashes once for the read
		// (a hashed subplan or a semi-join), never a list each walked row
		// searches again: a Search can deliver thousands of cases.
		const onlyDeliveredCases =
			(ids: readonly string[]) =>
			<QB>(qb: QB, alias: string): QB =>
				(qb as { where(condition: ReturnType<typeof sql<boolean>>): QB }).where(
					sql<boolean>`${sql.ref(`${alias}.case_id`)} in (select delivered.id from unnest(${ids}::text[]) as delivered(id))`,
				);
		if (resultIds !== undefined) {
			ctx.restrictToRestoreScope = onlyDeliveredCases(resultIds);
		}
		if (detail?.deviceCaseMetadata) ctx.deviceCaseMetadata = true;
		const deviceGroups = (args.restoreScope ?? args.searchPopulation?.heldBy)
			?.groups;
		const exprCtx: ExpressionCompileContext = {
			...expressionContextFor({ ...ctx, reading: args.reading.columns }),
			// An ordinary column, independent sort, context line or tab test
			// prints against casedb even when Search supplies the current case.
			printedCaseRoot: "casedb",
			...(heldBy && { restrictWorkerToRestore: heldBy.restrictEachRow }),
			...(detail?.sealedResults && {
				sealedSearchResults: detail.sealedResults,
			}),
			...(searchResultSupportingIds !== undefined && {
				searchResultSupportingIds,
			}),
			...(resultIds !== undefined && { searchResultIds: resultIds }),
			...(this.deviceRestoreKey !== undefined && {
				caseDatumSourceOrder: this.caseDatumOrderOf(args.appId),
			}),
			...(deviceGroups !== undefined &&
				(related.some((read) => read.showOwner) ||
					args.sort?.some((key) => key.showOwner)) && {
					workerGroupNames: JSON.stringify(
						deviceGroups.map(({ id, name }) => ({ id, name })),
					),
				}),
		};

		// Web Apps reads the submitted prompts in the Results template.
		// A mixed field is already the text its sort compares. Share it with
		// the display, retaining native display types for other calculations.
		const resultSorts = new Map<string, ProjectedColumn>();
		for (const key of args.sort ?? []) {
			if (
				key.kind !== "expression" ||
				!key.resultColumnUuid ||
				!key.resultSearchAnswers ||
				resultSorts.has(key.resultColumnUuid)
			)
				continue;
			const context: ExpressionCompileContext = {
				...exprCtx,
				printedCaseRoot: "results",
				bindings: {
					...exprCtx.bindings,
					searchInputs: key.resultSearchAnswers,
				},
				deviceCaseCalculation: true,
			};
			const shared = compileSharedSearchSort(key.expression, context);
			if (shared) resultSorts.set(key.resultColumnUuid, shared);
			else {
				const value = compileMixedRecordColumnValue(key.expression, context);
				if (value) resultSorts.set(key.resultColumnUuid, { value });
			}
		}
		const calculated = (args.calculated ?? []).filter(
			(column) =>
				!ordered.has(column.uuid) &&
				!resultSorts.has(column.uuid) &&
				!isDeferredWait(column),
		);

		// Calculated-column aliases are EMITTED with a fixed prefix so
		// they cannot collide with any `cases` column the
		// `selectAll("c")` projection emits. Without the prefix, a
		// caller supplying a uuid string that matches a reserved
		// column name (`case_name`, `case_id`, `case_type`,
		// `owner_id`, `project_id`, `status`, `app_id`, `opened_on`,
		// `closed_on`, `modified_on`, `parent_case_id`, `properties`) would
		// silently corrupt the row's actual scalar value: Postgres
		// allows duplicate output names; pg-driver's row-object
		// deserializer keeps the LAST occurrence (the calculated
		// expression's value); the reshape's `delete cleaned[uuid]`
		// then wipes the original column. Real data loss in one
		// composition mistake.
		//
		// The prefix sits below the wire — consumers receive the
		// column's `uuid` verbatim on `row.calculated[uuid]`. A
		// pinned contract test in
		// `lib/case-store/__tests__/storeContract.ts` exercises every
		// reserved column name as a calculated uuid to confirm the
		// row's scalar survives unaltered.
		//
		// `__nova_calc__` is sufficiently improbable as a `cases`
		// column name that the prefix-protected partition stays
		// structurally collision-free regardless of future schema
		// additions. The double-underscore on each side mirrors
		// Python's name-mangling convention — visually flags
		// "internal infrastructure, do not collide."
		const ALIAS_PREFIX = "__nova_calc__";
		const aliasFor = (uuid: string) => `${ALIAS_PREFIX}${uuid}`;

		// Belt-and-suspenders uuid validation. Two failure shapes a
		// programmatic caller (fixtures, SA tools, future composers)
		// could produce that Postgres would silently corrupt:
		//
		//   1. **Empty-string uuid.** Postgres rejects an empty-string
		//      identifier in the SELECT alias; without this guard the
		//      failure mode is a wrapped invariant message at run time.
		//   2. **63-byte alias overflow.** Postgres SILENTLY truncates
		//      identifiers longer than 63 bytes (`NAMEDATALEN - 1`).
		//      The wire alias `__nova_calc__<uuid>` (13 bytes of
		//      prefix) gets truncated; the downstream
		//      `Object.hasOwn(row, alias)` lookup uses the FULL pre-
		//      truncation alias and misses, falling through to `null`.
		//      Net effect: a calculated value whose uuid pushes the
		//      alias over the cap silently emits as `null` for every
		//      row. Two uuids matching in the truncation prefix
		//      collide on the same alias.
		//
		// Reject early with the canonical compiler-bug shape so the
		// caller surfaces the contract violation instead of a silent
		// null-row or a wrapped pg parser error.
		for (const column of [...calculated, ...related]) {
			if (column.uuid === "") {
				throw new Error(
					compilerBugMessage({
						where: "case-store.PostgresCaseStore.query",
						invariant: "a calculated column carried an empty-string uuid",
						detail:
							"Calculated columns project as SELECT aliases; Postgres rejects an empty alias and the row partition step relies on a non-empty key. Hint: Zod-parse the case-list config at the request boundary to catch the violation before it reaches the SQL layer.",
					}),
				);
			}
			const alias = aliasFor(column.uuid);
			if (Buffer.byteLength(alias, "utf8") > 63) {
				throw new Error(
					compilerBugMessage({
						where: "case-store.PostgresCaseStore.query",
						invariant: `composed calculated alias \`${alias}\` exceeds Postgres' 63-byte identifier cap (\`NAMEDATALEN - 1\`)`,
						detail:
							"Postgres silently truncates identifiers at 63 bytes. The downstream row-partition step uses the FULL pre-truncation alias to read each calculated value; a truncated wire-side alias would miss the lookup and the projection would silently emit `null` for every row. Two uuids matching in the truncation prefix would collide on the same alias. Hint: the alias is `__nova_calc__<uuid>`, so the uuid itself must be ≤ 50 bytes.",
					}),
				);
			}
		}

		// Outer query owns the tenant filter — `compileRelationPath`
		// only enforces it on JOIN-ed cases inside relation walks.
		// `selectAll("c")` first so every `cases` column lands; the
		// per-calculated-column projection chains via `select(...)`
		// under prefixed aliases.
		const cases =
			detail?.anchor ?? sql<Selectable<CasesTable>>`${sql.table("cases")}`;
		const creator = restore?.creator ?? heldBy?.creator ?? db;
		// What the list shows of each row, as against what chooses and orders
		// the rows: a page computes these only for the rows it holds
		// (`readCasePage`).
		const display: AliasedExpression<unknown, string>[] = [];
		const eagerSortValues: AliasedExpression<unknown, string>[] = [];
		let qb = creator
			.selectFrom(cases.as("c"))
			.selectAll("c")
			.where("c.app_id", "=", args.appId)
			.where(
				matchesCaseTypes(
					"c",
					[args.caseType, ...(args.additionalCaseTypes ?? [])],
					args.reading.filter,
				),
			)
			.where("c.project_id", "=", this.requireProjectId());
		if (
			args.searchPopulation !== undefined ||
			args.openCaseDatum ||
			args.datumNodeTest !== undefined
		) {
			qb = qb.where("c.status", "is distinct from", "closed");
		}
		if (heldBy !== undefined) {
			display.push(heldBy.holds("c").as(HELD_ON_DEVICE_ALIAS));
			if (args.searchPopulation?.onlyOutsideRestore === true) {
				const holds = heldBy.holds("c");
				qb = qb.where(sql<boolean>`not ${holds}`);
			}
		}
		// The RESTORE: what this worker's device would hold. Sits beside the
		// tenant filter rather than inside the closure so pagination, sorting,
		// the authored predicate, and the hold all see the same restricted
		// population — a scope applied anywhere else would let `count` and
		// `query` disagree.
		if (restore !== undefined && detail === undefined) {
			qb = restore.restrict(qb, "c");
		}
		// The HOLD: a case with an active (undismissed) kept value is
		// out of every read unless the caller opts in — the running app
		// never sees a case whose data is waiting on review. Dismissal
		// is the release valve, so archived entries hold nothing.
		// A sealed Search freezes the case values. A later hold still
		// prevents the worker from opening that case in Details.
		if (args.includeHeld !== true) {
			qb = qb.where(({ not, exists, selectFrom }) =>
				not(
					exists(
						selectFrom("parked_case_values as held")
							.select("held.id")
							.whereRef("held.case_id", "=", "c.case_id")
							.where("held.dismissed_at", "is", null),
					),
				),
			);
		}
		let datumPosition: RawBuilder<number> | undefined;
		if (args.datumNodeTest !== undefined) {
			if (resultIds !== undefined)
				qb = qb.where(sql<boolean>`c.case_id = any(${resultIds}::text[])`);
			const ranked = qb
				.clearSelect()
				.leftJoin(
					this.caseDatumOrderOf(args.appId, resultIds).as("datum_order"),
					"datum_order.id",
					"c.case_id",
				)
				.select([
					"c.case_id",
					sql<number>`row_number() over (order by datum_order.ordinal, c.opened_on, c.case_id)`.as(
						"position",
					),
				]);
			datumPosition = sql.ref("datum_rank.position");
			// `qb` came from `creator`; inside the statement it starts, the rank
			// reads the statement's CTEs by name (`withoutCtes`).
			qb = qb
				.innerJoin(
					withoutCtes(ranked).as("datum_rank"),
					"datum_rank.case_id",
					"c.case_id",
				)
				.where(
					compileCaseDatumNodeTest(args.datumNodeTest, {
						...expressionContextFor(ctx),
						caseDatumPosition: datumPosition,
						caseDatumSourceOrder: this.caseDatumOrderOf(args.appId),
						...(heldBy && { restrictWorkerToRestore: heldBy.restrictEachRow }),
						...(resultIds && { searchResultIds: resultIds }),
						...(searchResultSupportingIds && { searchResultSupportingIds }),
					}),
				);
		} else if (
			args.datumOrder &&
			!args.searchPopulation &&
			this.deviceRestoreKey !== undefined
		) {
			qb = qb.leftJoin(
				this.caseDatumOrderOf(args.appId).as("datum_order"),
				"datum_order.id",
				"c.case_id",
			);
			datumPosition = sql.ref("datum_order.ordinal");
		}
		if (args.caseIds !== undefined) {
			qb =
				args.caseIds.length === 0
					? qb.where(sql<boolean>`false`)
					: qb.where("c.case_id", "in", args.caseIds);
		}
		const parentScope = this.selectedParentCasesPredicate(
			args.appId,
			args.parentCases,
		);
		if (parentScope !== undefined) {
			qb = qb.where(parentScope);
		}

		// Project each calculated column under its prefixed alias, and each
		// value read off another case as the text a device holds for it.
		const clocks = new Set<string>();
		for (const column of calculated) {
			// Sort by can replace the list's order. NodeEntityFactory still
			// evaluates independent waits for every result before paging.
			// Active keys already project their values in sortedBy, and a
			// deferred wait reaches neither collection here.
			if ("orderCalculation" in column && column.orderCalculation) {
				const effects: NonNullable<ExpressionCompileContext["rowEffects"]> =
					new Map();
				const target = rowEffects(column.expression, effects).waits
					? eagerSortValues
					: display;
				target.push(
					compileOrderCalculation(column.expression, {
						...exprCtx,
						rowEffects: effects,
					}).as(aliasFor(column.uuid)),
				);
				continue;
			}
			const calculationContext = {
				...exprCtx,
				deviceCaseCalculation: true as const,
			};
			const expr = displayCalculation(column, calculationContext, clocks);
			display.push(expr.as(aliasFor(column.uuid)));
		}
		for (const [id, expression] of distances) {
			// Quick Filter reads the same coordinates as the sort, including
			// the fallback a formula chooses before joining its text.
			display.push(
				compileCaseDistance(
					compileRecordColumnValue(expression, exprCtx, "text"),
					exprCtx.bindings.viewerLocation,
				).as(aliasFor(id)),
			);
		}
		for (const read of related) {
			const text = compileDeviceTextExpression(
				read.expression,
				read.showOwner ? { ...exprCtx, showColumnOwnerName: true } : exprCtx,
			);
			const shown =
				read.display === "distance"
					? compileCaseDistance(
							text,
							exprCtx.bindings.viewerLocation,
							"display",
						)
					: text;
			display.push(shown.as(aliasFor(read.uuid)));
		}

		if (args.predicate !== undefined) {
			qb = qb.where(compileListFilter(args.predicate, ctx));
		}
		if (display.length > 0) qb = qb.select(display);
		if (eagerSortValues.length > 0) qb = qb.select(eagerSortValues);

		// Materialize the alias allowlist once outside the row loop so
		// the per-row partition is O(rows × calc-cols) rather than
		// O(rows × all-keys × calc-cols). Each entry pairs the wire
		// alias (`__nova_calc__<uuid>`) with the consumer-facing key
		// (the column's `uuid`) so the loop body needs no extra
		// string ops per row.
		const calcAliases: SortProjection[] = [
			...calculated,
			...related,
			...Array.from(distances.keys(), (uuid) => ({ uuid })),
		].map((c) => ({
			alias: aliasFor(c.uuid),
			uuid: c.uuid,
			heldClock: clocks.has(c.uuid),
		}));

		return {
			qb,
			ctx,
			exprCtx,
			calcAliases,
			heldBy,
			datumPosition,
			creator,
			display,
			eagerSortValues,
			resultSorts,
		};
	}

	/** The profile is an authorized restore row only while no saved worker
	 * case has ever existed. Check again inside the device's read transaction
	 * so an editor materializing or rekeying it cannot be shadowed. */
	private async readOnlyWorkerProfileRow(
		db: Kysely<Database>,
		appId: string,
		scope: RestoreScope | undefined,
	): Promise<CaseRow | undefined> {
		const profile = scope?.readOnlyWorkerProfile;
		if (profile === undefined || scope?.withoutWorkerProfileRecords)
			return undefined;
		if (
			profile.workerId !== this.requireOwnerId() ||
			!scope?.ownerIds.includes(profile.workerId)
		)
			return undefined;
		const worker = await this.workerRecordInSnapshot(db, appId);
		if (worker.hasHistory) return undefined;
		const projectId = this.requireProjectId();
		const occupied = await db
			.selectFrom("cases")
			.select("case_id")
			.where("app_id", "=", appId)
			.where("project_id", "=", projectId)
			.where("case_id", "=", profile.caseId)
			.executeTakeFirst();
		if (occupied) return undefined;
		return {
			app_id: appId,
			case_id: profile.caseId,
			case_type: USERCASE_CASE_TYPE,
			case_name: profile.caseName,
			external_id: profile.workerId,
			location_id: profile.locationId ?? null,
			owner_id: profile.workerId,
			parent_case_id: null,
			status: "open",
			opened_on: null,
			modified_on: null,
			closed_on: null,
			properties: profile.properties,
		};
	}

	private async deviceCaseReadDb(
		db: Kysely<Database>,
		args: Pick<
			QueryArgs,
			"appId" | "deviceCasePatch" | "restoreScope" | "searchPopulation"
		>,
	) {
		const profile = args.searchPopulation
			? undefined
			: await this.readOnlyWorkerProfileRow(db, args.appId, args.restoreScope);
		const patch = args.deviceCasePatch;
		if (!patch && !profile) return db;
		if (!args.restoreScope || args.searchPopulation)
			throw new Error(
				"A device case projection requires a local restore scope.",
			);
		return withSubmittedDeviceCases(
			db,
			args.appId,
			this.requireProjectId(),
			profile && !patch?.rows.some(({ case_id }) => case_id === profile.case_id)
				? {
						...patch,
						rows: [...(patch?.rows ?? []), profile],
						indices: patch?.indices ?? [],
					}
				: (patch ?? { rows: [], indices: [] }),
		);
	}

	/** Every completed search reads its authorized candidates, certifies and
	 * caps the server set, then selects from the resulting device instance.
	 * A refusal is raised before count, pagination, or a selection write. */
	private async withCaseSelect<T>(
		args: QueryArgs,
		read: (
			built: CaseSelect,
			db: Kysely<Database>,
			response?: {
				readonly tx: Transaction<Database>;
				readonly primary: readonly string[];
				readonly supporting: SearchSupportingCases;
			},
		) => Promise<T>,
		transaction?: Transaction<Database>,
	): Promise<T> {
		const population = args.searchPopulation;
		const request = population?.request;
		if (population === undefined || request === undefined) {
			const rememberDatum =
				args.restoreScope !== undefined &&
				this.deviceRestoreKey !== undefined &&
				(args.datumNodeTest !== undefined || args.datumOrder === true);
			const readRows = async (db: Kysely<Database>) => {
				const selectionDb = await this.deviceCaseReadDb(db, args);
				if (rememberDatum && args.restoreScope !== undefined)
					await this.rememberDeviceDatumOrder(
						db,
						selectionDb,
						args.appId,
						args.restoreScope,
					);
				// The selected query carries the submitted-device CTEs. Run any
				// enclosing statement on the same transaction's executor, since
				// a Kysely `with` query creator has no executor-provider method.
				return read(this.buildCaseSelect(args, selectionDb), db);
			};
			if (transaction !== undefined) return readRows(transaction);
			// A case row and the declaration that formats its numbers must
			// describe the same committed schema, including during retypes.
			return this.rereadOnRestoreOrderChange(() =>
				rememberDatum ||
				args.reading.columns === "casedb" ||
				args.calculated?.some(isDeferredWait) ||
				args.restoreScope?.readOnlyWorkerProfile !== undefined
					? this.dataTransaction(readRows, true)
					: readRows(this.db),
			);
		}
		const resolve = async (tx: Transaction<Database>) => {
			const ids = await this.resolveServerSearchIds(
				tx,
				args,
				population,
				request,
			);
			const supporting = await searchSupportingIds(
				tx,
				{ appId: args.appId, projectId: this.requireProjectId() },
				ids,
				request,
			);
			const device = this.buildSearchResultCaseSelect(
				tx,
				args,
				request,
				ids,
				supporting,
			);
			return read(device, tx, { tx, primary: ids, supporting });
		};
		return transaction === undefined
			? this.dataTransaction(resolve, true)
			: resolve(transaction);
	}

	private buildSearchResultCaseSelect(
		tx: Transaction<Database>,
		args: QueryArgs,
		request: CaseSearchRequest,
		ids: readonly string[],
		supporting: SearchSupportingCases,
		eligibleIds?: readonly string[],
	) {
		// The datum has already tested these IDs. Narrow only the listed
		// rows, keeping the original response for positions and calculations.
		const test =
			eligibleIds === undefined ? request.resultCondition : undefined;
		const nodeTest = test !== undefined && needsCaseDatumNodeTest(test);
		const device = this.buildCaseSelect(
			{
				...args,
				datumNodeTest: nodeTest ? test : undefined,
				...(request.offersPrimaryTypeOnly && {
					additionalCaseTypes: undefined,
				}),
				reading: { filter: "results", columns: "results" },
				predicate: nodeTest ? undefined : test,
			},
			tx,
			[...ids, ...supporting.ids],
			undefined,
			supporting.ids,
			[...ids, ...supporting.indexedIds],
		);
		// The worker's datum excludes every returned case marked related.
		// A primary hit can itself carry an author-written property of
		// that name. Core unpacks its text and converts it to boolean.
		const qb = device.qb
			.where(sql<boolean>`c.case_id = any(${eligibleIds ?? ids}::text[])`)
			.where(
				sql<boolean>`coalesce(c.properties ->> 'commcare_is_related_case', '') = ''`,
			);
		return {
			...device,
			qb,
			...(args.datumOrder && {
				leadingOrder: sql<number>`array_position(${ids}::text[], c.case_id)`,
			}),
		};
	}

	/** Resolve the exact primary hits, including the order returned to the
	 * device. All configuration reads and the query see the same snapshot. */
	private async resolveServerSearchIds(
		tx: Transaction<Database>,
		args: QueryArgs,
		population: NonNullable<QueryArgs["searchPopulation"]>,
		request: NonNullable<NonNullable<QueryArgs["searchPopulation"]>["request"]>,
	): Promise<readonly string[]> {
		const selected = request.configuration;
		const configuration =
			selected === undefined
				? undefined
				: await this.readSearchConfiguration?.(
						tx,
						{ appId: args.appId, projectId: this.requireProjectId() },
						selected,
						[
							args.caseType,
							...(request.additionalRequestTypes ??
								args.additionalCaseTypes ??
								[]),
						],
					);
		if (
			selected?.revision !== undefined &&
			selected.revision !== configuration?.revision
		) {
			throw new CaseSearchUnavailableError({ kind: "search-settings-changed" });
		}
		const indexed = indexedSearchCondition(
			args.predicate,
			args.caseTypeSchemas,
			args.caseType,
		);
		const server = this.buildCaseSelect(
			{
				...args,
				additionalCaseTypes:
					request.additionalRequestTypes ?? args.additionalCaseTypes,
				predicate: indexed ? undefined : args.predicate,
				reading: { filter: "search", columns: "results" },
				bindings: {
					...args.bindings,
					projectTimeZone: configuration?.timeZone ?? undefined,
				},
				caseIds: undefined,
				parentCases: undefined,
				calculated: undefined,
				related: undefined,
				searchPopulation: { heldBy: population.heldBy },
			},
			tx,
		);
		// A completed Search has already folded what the device evaluated.
		// Builder filter samples still carry the full device expression.
		await checkSearchCalendarOperands(args.predicate, server.ctx);
		await checkSearchAncestorWindows(args.predicate, server.ctx);
		await checkSearchSubcaseWindow(args.predicate, server.ctx);
		const candidates = server.qb.clearSelect().selectAll("c");
		return searchPopulationIds(tx, candidates, server.ctx, {
			...request,
			maximum:
				selected === undefined
					? request.maximum
					: (configuration?.maximum ?? null),
			criteria: [
				...(indexed ? [indexed] : []),
				...(request.criteria ?? []),
				...resolveNativeSearchCriteria(
					request.parameters ?? [],
					(key) => configuration?.matcherFor(key) ?? null,
					configuration?.projectSpace,
				),
			],
		});
	}

	/** The primary count powers the empty-search transition. The inline
	 * predicate and transport page must see that very same set of hits. */
	async querySearchResults(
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
	): Promise<SearchResultsPage> {
		if (grouping !== undefined && args.datumOrder)
			throw new Error(
				compilerBugMessage({
					where: "case-store.PostgresCaseStore.querySearchResults",
					invariant:
						"a grouped search result page was asked for in a datum's order",
					detail:
						"A datum's order is the order an automatic selection reads a Search's results in, where no list is drawn; a grouped list is one a worker sees, in its own sort. Read the datum unpaged and ungrouped, or the list without `datumOrder`.",
				}),
			);
		return this.withCaseSelect(args, async (built, tx, response) => {
			const request = args.searchPopulation?.request;
			if (response === undefined || request === undefined)
				throw new Error("A search result page requires a completed request.");
			const primaryCount = response.primary.length;
			const instance =
				projectSort !== undefined ||
				capture === true ||
				capture === "instance-and-offered-primary-ids"
					? await this.readSearchInstanceByIds(
							response.tx,
							args.appId,
							response.primary,
							response.supporting,
						)
					: undefined;
			const primary =
				capture === "offered-primary-ids" ||
				capture === "instance-and-offered-primary-ids"
					? new Set(response.primary)
					: undefined;
			const receiptData = (rows: readonly CaseRowWithCalculated[]) => ({
				...(instance && { instance }),
				...(primary && {
					offeredPrimaryIds: rows.flatMap(({ case_id }) =>
						primary.has(case_id) ? [case_id] : [],
					),
				}),
			});
			const limit = args.limit;
			const offset = Math.max(0, args.offset ?? 0);
			const clamp = (total: number) =>
				limit === undefined || total === 0
					? 0
					: Math.min(offset, Math.floor((total - 1) / limit) * limit);
			// Android projects sort values for the whole eligible list. A
			// condition that draws also needs one set across the count, the
			// page and any grouped page adjustment, even without a device sort.
			const eligible = built.qb.clearSelect();
			const condition = request.resultCondition;
			const caseIds =
				projectSort || (condition && drawsPerCaseRowCheck(condition))
					? (await eligible.select("c.case_id").execute()).map(
							(row) => row.case_id,
						)
					: undefined;
			const selection =
				caseIds && condition
					? this.buildSearchResultCaseSelect(
							response.tx,
							args,
							request,
							response.primary,
							response.supporting,
							caseIds,
						)
					: built;
			if (grouping && limit !== undefined) {
				const pageAt = (groupOffset: number) =>
					this.readCaseGroups(
						{
							...args,
							...grouping,
							groupLimit: limit,
							groupOffset,
						},
						selection,
						tx,
					);
				let page = await pageAt(offset);
				const position = clamp(page.totalGroups);
				if (position !== offset && page.totalGroups)
					page = await pageAt(position);
				const rows = page.groups.flatMap((group) => group.rows);
				return {
					primaryCount,
					...receiptData(rows),
					totalRows: page.totalRows,
					rows,
					offset: position,
					grouped: page,
				};
			}
			const totalRows =
				caseIds?.length ??
				Number(
					(
						await eligible
							.select((eb) => eb.fn.countAll<string>().as("total"))
							.executeTakeFirstOrThrow()
					).total,
				);
			const prepared =
				projectSort && instance && caseIds?.length
					? await prepareSearchSort(
							response.tx,
							projectSort(instance, caseIds),
							selection.creator,
						)
					: undefined;
			const position = clamp(totalRows);
			const rows = totalRows
				? await this.readCasePage(
						{ ...args, offset: position },
						prepared ? { ...selection, creator: prepared.creator } : selection,
						prepared?.projected,
					)
				: [];
			return {
				primaryCount,
				...receiptData(rows),
				totalRows,
				offset: position,
				rows,
			};
		});
	}

	async readSearchResultInstance(
		args: QueryArgs,
	): Promise<SearchResultInstance> {
		const population = args.searchPopulation;
		const request = population?.request;
		if (!population || (!request && !args.caseIds?.length))
			throw new Error(
				"A search result instance requires a completed or registered search.",
			);
		return this.dataTransaction(async (tx) => {
			// After registration the query datum holds the newly registered
			// record alone. It does not repeat the online search.
			const ids = request
				? await this.resolveServerSearchIds(tx, args, population, request)
				: (
						await this.buildCaseSelect(args, tx)
							.qb.clearSelect()
							.select("c.case_id")
							.execute()
					).map((row) => row.case_id);
			const supporting = await searchSupportingIds(
				tx,
				{ appId: args.appId, projectId: this.requireProjectId() },
				ids,
				request,
			);
			const instance = await this.readSearchInstanceByIds(
				tx,
				args.appId,
				ids,
				supporting,
			);
			if (!request?.endpointCaseIds) return instance;
			const selectable = this.buildSearchResultCaseSelect(
				tx,
				args,
				request,
				ids,
				supporting,
			);
			const rows = await selectable.qb
				.clearSelect()
				.select("c.case_id")
				.execute();
			return { ...instance, selectableIds: rows.map(({ case_id }) => case_id) };
		}, true);
	}

	async readEndpointCaseFixture(
		args: Parameters<CaseStore["readEndpointCaseFixture"]>[0],
	): Promise<SearchResultInstance> {
		const projectId = this.requireProjectId();
		const ids = new Set(args.caseIds);
		return this.dataTransaction(async (tx) => {
			const roots = await tx
				.selectFrom("cases")
				.select("case_id")
				.where("app_id", "=", args.appId)
				.where("project_id", "=", projectId)
				.where(sql<boolean>`case_type = ANY(${args.caseTypes}::text[])`)
				.where(sql<boolean>`case_id = ANY(${[...ids]}::text[])`)
				.orderBy("case_id")
				.execute();
			const primary = roots.map(({ case_id }) => case_id);
			const matched = new Set(primary);
			const absent = [...ids].find((id) => !matched.has(id));
			if (absent !== undefined) throw new CaseNotFoundError(absent);
			const closure = searchRelatedLiveScope(
				tx,
				{ appId: args.appId, projectId },
				primary,
			);
			const related = await closure.liveRows
				.select("live.case_id")
				.orderBy("live.case_id")
				.execute();
			const supporting = related
				.map(({ case_id }) => case_id)
				.filter((caseId) => !matched.has(caseId));
			const fixture = await this.readSearchInstanceByIds(
				tx,
				args.appId,
				primary,
				{ ids: supporting, indexedIds: [] },
			);
			if (!args.scalarDatum) return fixture;
			const delivered = [...primary, ...supporting];
			const test = args.scalarDatum.predicate;
			const nodeTest = test !== undefined && needsCaseDatumNodeTest(test);
			// case_fixture sends a CaseDBFixture without adding the Search
			// results' related marker. Its hierarchy is part of this datum.
			const datum = this.buildCaseSelect(
				{
					...args.scalarDatum,
					appId: args.appId,
					...(args.workerRestoreScope && {
						searchPopulation: { heldBy: args.workerRestoreScope },
					}),
					reading: { filter: "results", columns: "results" },
					predicate: nodeTest ? undefined : test,
					datumNodeTest: nodeTest ? test : undefined,
				},
				tx,
				delivered,
			);
			const selectable = await datum.qb
				.where(sql<boolean>`c.case_id = any(${delivered}::text[])`)
				.where("c.status", "is distinct from", "closed")
				.where(
					sql<boolean>`coalesce(c.properties ->> 'commcare_is_related_case', '') = ''`,
				)
				.clearSelect()
				.select("c.case_id")
				.execute();
			return {
				...fixture,
				selectableIds: selectable.map(({ case_id }) => case_id),
			};
		}, true);
	}

	private async readSearchInstanceByIds(
		tx: Transaction<Database>,
		appId: string,
		primary: readonly string[],
		supporting: SearchSupportingCases,
	): Promise<SearchResultInstance> {
		const allIds = [...primary, ...supporting.ids];
		const patch = await this.readCaseDatabasePatchInTransaction(tx, {
			appId,
			projectId: this.requireProjectId(),
			caseIds: allIds,
		});
		const rows = new Map(patch.rows.map((row) => [row.case_id, row]));
		return {
			...patch,
			primaryIds: primary,
			indexedSupportingIds: supporting.indexedIds,
			rows: allIds.map((id) => {
				const row = rows.get(id);
				if (!row)
					throw new Error(
						"A search result is missing from the snapshot that selected it.",
					);
				return row;
			}),
		};
	}

	async query(args: QueryArgs): Promise<CaseRowWithCalculated[]> {
		if (args.detailResultSnapshot) {
			const [caseId, extra] = args.caseIds ?? [];
			if (!caseId || extra || args.reading.columns !== "results")
				throw new Error(
					"A kept Search detail needs its selected case identity.",
				);
			const rows = await this.withDetailPopulation(
				{ selected: args, resultSnapshot: args.detailResultSnapshot, caseId },
				true,
				(built) => this.readCasePage(args, built),
			);
			return [...rows];
		}
		return this.withCaseSelect(args, (built) => this.readCasePage(args, built));
	}

	/** Hold the selected case from the sealed Search apart from the worker's
	 * restore. The same case ID can carry different values in those instances. */
	private async withDetailPopulation<T>(
		args: {
			selected: QueryArgs;
			caseId: string;
			resultSnapshot?: DetailSearchSnapshot;
		},
		readResults: boolean,
		read: (
			built: ReturnType<PostgresCaseStore["buildCaseSelect"]>,
			resultIds?: readonly string[],
		) => Promise<readonly T[]>,
	): Promise<readonly T[]> {
		const { selected, caseId, resultSnapshot } = args;
		if (!resultSnapshot) {
			if (!selected.restoreScope) return [];
			return this.withCaseSelect({ ...selected, caseIds: [caseId] }, (built) =>
				read(built),
			);
		}
		const resultRows = resultSnapshot.rows.map((row) => ({
			...row,
			app_id: selected.appId,
			project_id: this.requireProjectId(),
		}));
		const match = resultRows.find((row) => row.case_id === caseId);
		if (!match) return [];
		const resultIds = resultRows.map(({ case_id }) => case_id);
		return this.dataTransaction(async (tx) => {
			const localOptions = {
				...selected,
				caseIds: [caseId],
				parentCases: undefined,
				searchPopulation: undefined,
				restoreScope: resultSnapshot.restoreScope,
			};
			const restoreDb = await this.deviceCaseReadDb(tx, localOptions);
			const deviceCaseMetadata = readsSubmittedDeviceCases(restoreDb);
			const anchor = sql<Selectable<CasesTable>>`(
				select sealed.* ${deviceCaseMetadata ? sql`, null::jsonb as __nova_device_case_metadata` : sql``}
				from jsonb_populate_record(null::cases, ${JSON.stringify(match)}::jsonb) as sealed
			)`;
			const sealedResults = readResults
				? (restoreDb
						.withRecursive(
							"detail_result_cases",
							() => sql<Selectable<CasesTable>>`(
							select * from jsonb_populate_recordset(null::cases, ${JSON.stringify(resultRows)}::jsonb)
						)`,
						)
						.with(
							"detail_result_indices",
							() => sql<Selectable<CaseIndicesTable>>`(
							select * from jsonb_populate_recordset(null::case_indices, ${JSON.stringify(resultSnapshot.indices)}::jsonb)
						)`,
						)
						// The same rows by key, for a walk's hops
						// (`compileRelationPath.ts::keyedHops`): each hop reads the
						// rows its key names, never every delivered case.
						.with(
							(cte) => cte("detail_result_keys").materialized(),
							() => sql`(
							select ${JSON.stringify(groupedRows(resultRows, (row) => row.case_id))}::jsonb as rows_by_id,
								${JSON.stringify(groupedRows(resultSnapshot.indices, (edge) => edge.case_id))}::jsonb as edges_from,
								${JSON.stringify(groupedRows(resultSnapshot.indices, (edge) => edge.ancestor_id))}::jsonb as edges_to
						)`,
						) as unknown as Kysely<Database>)
				: restoreDb;
			// A statement handle whose subqueries keep reading the restore's
			// overlay by key, the searching worker's hold included
			// (`searchPopulationHeldBy`).
			const population = withStatementCtes(restoreDb, sealedResults);
			const options = readResults
				? {
						...localOptions,
						restoreScope: undefined,
						searchPopulation: { heldBy: resultSnapshot.restoreScope },
						searchResultStorage: resultSnapshot.searchResultStorage,
					}
				: localOptions;
			const selectedCase = this.buildCaseSelect(
				options,
				population,
				readResults ? resultIds : undefined,
				{
					anchor,
					expressionDb: subqueriesOf(restoreDb),
					...(readResults && { sealedResults: true as const }),
					...(deviceCaseMetadata && { deviceCaseMetadata: true as const }),
				},
			);
			return read(selectedCase, readResults ? resultIds : undefined);
		}, true);
	}

	async readDetailCaseRows(
		args: DetailCaseRowsQuery,
	): Promise<readonly CaseRowWithCalculated[]> {
		const { selected, source, caseType } = args;
		const readResults =
			source.kind === "cases"
				? source.source === "search-results"
				: selected.reading.columns === "results";
		return this.withDetailPopulation(
			args,
			readResults,
			async ({ qb, exprCtx }, resultIds) => {
				const groups = (
					selected.restoreScope ?? args.resultSnapshot?.restoreScope
				)?.groups;
				const groupNames =
					groups &&
					JSON.stringify(groups.map(({ id, name }) => ({ id, name })));
				const { query, rowAlias, rowContext } = compileDetailCaseCollection(
					source,
					{ ...exprCtx, ...(groupNames && { workerGroupNames: groupNames }) },
					resultIds,
				);
				const aliasFor = (uuid: string) => `__nova_calc__${uuid}`;
				const regular = args.calculated ?? [];
				const related = args.related ?? [];
				const rows = visibleDetailRows(
					query.selectAll(rowAlias),
					rowAlias,
					args.visibleWhenAny,
					rowContext,
				);
				// What the detail shows of each row: computed only for the rows
				// the page holds (`sortKeys.ts::sortedPage`).
				const display: AliasedExpression<unknown, string>[] = [];
				const clocks = new Set<string>();
				for (const column of regular) {
					const calculationContext = {
						...rowContext,
						deviceCaseCalculation: true as const,
					};
					const value = displayCalculation(column, calculationContext, clocks);
					display.push(value.as(aliasFor(column.uuid)));
				}
				for (const column of related) {
					const value = compileDeviceTextExpression(
						column.expression,
						column.showOwner
							? { ...rowContext, showColumnOwnerName: true }
							: rowContext,
					);
					const shown =
						column.display === "distance"
							? compileCaseDistance(
									value,
									rowContext.bindings.viewerLocation,
									"display",
								)
							: value;
					display.push(shown.as(aliasFor(column.uuid)));
				}
				// Each sort value is computed only for a row the detail shows
				// (`sortKeys.ts::sortedBy`), its tie-breaks after it.
				const id = sql.ref(`${rowAlias}.case_id`);
				const sorted = sortedBy(args.sort, rowContext, caseType, {
					trailing:
						rowContext.reading === "results" && resultIds
							? [sql`array_position(${resultIds}::text[], ${id})`]
							: [sql.ref(`${rowAlias}.opened_on`), id],
				});
				const page = sortedPage({
					statement: exprCtx.db,
					filtered: rows.select(sorted.columns).offset(sql.lit(0)),
					sorted,
					rows: rowAlias,
					display,
					limit: args.limit,
					offset: args.offset,
				}).as("detail_items");
				const statement = qb
					.clearSelect()
					.innerJoinLateral(page, (join) => join.onTrue())
					.selectAll("detail_items");
				const values = (await statement.execute()) as (CaseRow &
					Record<string, unknown>)[];
				const calculated = [...regular, ...related].map(({ uuid }) => ({
					uuid,
					alias: aliasFor(uuid),
					heldClock: clocks.has(uuid),
				}));
				return this.restoreDecimalMetadata(
					exprCtx.db,
					selected.appId,
					values.map((row) =>
						this.shapeCaseRow(
							row,
							calculated,
							sorted.aliases,
							false,
							selected.caseTypeSchemas,
						),
					),
				);
			},
		);
	}

	async readDetailFixtureRows(
		args: DetailFixtureRowsQuery,
	): Promise<readonly DetailFixtureRow[]> {
		const { selected, source, calculated } = args;
		return this.withDetailPopulation(
			args,
			selected.reading.columns === "results",
			async ({ qb, exprCtx }) => {
				const { query, rowAlias, rowContext } =
					source.kind === "places"
						? compileDetailPlaceCollection(source, exprCtx)
						: compileLookupCollection(source, exprCtx);
				const id = sql.ref(`${rowAlias}.id`);
				const order = sql.ref(`${rowAlias}.order_key`);
				const rows = query.select(
					sql<string>`concat(${order}, ':', ${id})`.as("record_id"),
				);
				// What the detail shows of each row: computed only for the rows
				// the page holds (`sortKeys.ts::sortedPage`).
				const clocks = new Set<string>();
				const display = calculated.map((column) =>
					displayCalculation(column, rowContext, clocks, "fixture").as(
						`__nova_calc__${column.uuid}`,
					),
				);
				// Each sort value is computed only for a row the detail shows
				// (`sortKeys.ts::sortedBy`), its tie-breaks after it.
				const sorted = sortedBy(args.sort, rowContext, selected.caseType, {
					trailing: [order, id],
				});
				// A lookup row and a place are two row shapes; the page carries
				// every column of either, which its display columns read.
				const filtered = rows as unknown as SelectQueryBuilder<
					Database,
					keyof Database,
					Record<string, unknown>
				>;
				const page = sortedPage({
					statement: exprCtx.db,
					filtered: visibleDetailRows(
						filtered.selectAll(),
						rowAlias,
						args.visibleWhenAny,
						rowContext,
					)
						.select(sorted.columns)
						.offset(sql.lit(0)),
					sorted,
					rows: rowAlias,
					display,
					limit: args.limit,
					offset: args.offset,
				}).as("detail_items");
				const values = await qb
					.clearSelect()
					.innerJoinLateral(page, (join) => join.onTrue())
					.selectAll("detail_items")
					.execute();
				return values.map((row) => ({
					id: String(row.record_id),
					calculated: Object.fromEntries(
						calculated.map(({ uuid }) => [
							uuid,
							displayedValue(
								row[`__nova_calc__${uuid}`] ?? null,
								clocks.has(uuid),
							),
						]),
					),
				}));
			},
		);
	}

	/** Core matches the returned keys after loading the eligible list and
	 * orders its rows by key, keeping each key's original inner list order. */
	async queryAndroidCalloutMatches(
		args: QueryArgs,
		recordKey: AndroidCalloutRecordKey | undefined,
		values: ReadonlyMap<string, string>,
	) {
		if (values.size === 0 || recordKey === undefined)
			return { rows: [], totalCount: 0, offset: 0 };
		return this.rereadOnRestoreOrderChange(() =>
			this.dataTransaction(
				async (tx) =>
					this.withCaseSelect(
						args,
						async (built) => {
							const key =
								recordKey.kind === "record-id"
									? sql<string>`${recordKey.prefix ?? ""}::text || c.case_id || ${recordKey.suffix ?? ""}::text`
									: compileDeviceTextExpression(
											recordKey.expression,
											built.exprCtx,
										);
							const keys = [...values.keys()];
							const ordinal = sql`array_position(${keys}::text[], ${key})`;
							const retained = built.qb.where(
								sql<boolean>`${key} = any(${keys}::text[])`,
							);
							const counted = await retained
								.clearSelect()
								.clearOrderBy()
								.select((eb) => eb.fn.countAll<string>().as("total"))
								.executeTakeFirst();
							const totalCount = Number(counted?.total ?? 0);
							if (!totalCount) return { rows: [], totalCount, offset: 0 };
							const offset =
								args.limit === undefined
									? (args.offset ?? 0)
									: Math.min(
											args.offset ?? 0,
											Math.floor((totalCount - 1) / args.limit) * args.limit,
										);
							const alias = "__nova_calc__android_callout_strength";
							const strengths = JSON.stringify(Object.fromEntries(values));
							const strength = sql<string>`${strengths}::jsonb ->> (${key})`.as(
								alias,
							);
							const rows = await this.readCasePage(
								{ ...args, offset },
								{
									...built,
									leadingOrder: ordinal,
									qb: retained.clearOrderBy().select(strength),
									display: [...built.display, strength],
									calcAliases: [
										...built.calcAliases,
										{ alias, uuid: ANDROID_CALLOUT_STRENGTH },
									],
								},
							);
							return { rows, totalCount, offset };
						},
						tx,
					),
				true,
			),
		);
	}

	async createPreviewSelection(
		query: QueryArgs,
		audience: PreviewSelectionAudience,
		maximum: number,
		selectAll: boolean,
		snapshotOf?: PreviewSelectionDraft,
	) {
		if (
			query.appId !== audience.app ||
			audience.project !== this.requireProjectId() ||
			audience.worker !== this.ownerId ||
			audience.actor !== this.actorUserId ||
			!Number.isInteger(maximum) ||
			maximum < 1 ||
			maximum > 2147483647 ||
			(query.restoreScope === undefined &&
				query.searchPopulation === undefined) ||
			query.caseIds !== undefined
		)
			throw new Error("The selection needs the current worker’s case list.");
		const read = () =>
			this.dataTransaction(async (tx) => {
				if (!snapshotOf)
					await sql`SELECT public.nova_reclaim_expired_case_selections()`.execute(
						tx,
					);
				return this.withCaseSelect(
					query,
					(
						{ qb, exprCtx, heldBy, datumPosition, creator, resultSorts },
						_db,
						search,
					) => {
						// The authored order's values are computed only where the
						// ordinal reads them, so no sort value is computed for a
						// snapshot or a datum's order, and only for a row the
						// list holds (`sortKeys.ts::sortedBy`).
						const sorted =
							!snapshotOf &&
							!(query.datumOrder && (search || datumPosition)) &&
							query.sort !== undefined
								? sortedBy(query.sort, exprCtx, query.caseType, {
										resultSorts,
										trailing: [sql.ref("c.opened_on"), sql.ref("c.case_id")],
									})
								: undefined;
						const candidates = qb
							.clearSelect()
							.clearOrderBy()
							.select(
								sql<
									boolean | null
								>`${heldBy?.holds("c") ?? sql`NULL::boolean`}`.as(
									"held_on_device",
								),
							);
						const eligible = sorted?.needsCaseForComparison
							? candidates.selectAll("c")
							: candidates.select(["c.case_id", "c.case_type", "c.case_name"]);
						if (snapshotOf)
							return snapshotPreviewSelection(
								tx,
								audience,
								snapshotOf,
								sql`${eligible}`,
							);
						const ordinal = (order: readonly RawBuilder<unknown>[]) =>
							sql<number>`row_number() OVER (ORDER BY ${sql.join(order)})::integer`.as(
								"ordinal",
							);
						const ranked =
							sorted === undefined
								? eligible.select(
										ordinal(
											query.datumOrder && search
												? [
														sql`array_position(${search.primary}::text[], c.case_id)`,
													]
												: [
														...(query.datumOrder && datumPosition
															? [datumPosition]
															: []),
														sql`c.opened_on ASC`,
														sql`c.case_id ASC`,
													],
										),
									)
								: creator
										.selectFrom(
											sorted.inputs(
												eligible.select(sorted.columns).offset(sql.lit(0)),
											),
										)
										.select([
											...[
												"case_id",
												"case_type",
												"case_name",
												"held_on_device",
											].map((column) =>
												sql.ref(`${SORTED_ROWS}.${column}`).as(column),
											),
											ordinal(
												sorted.terms.map(
													(part) =>
														sql`${part.expression} ${part.direction === "asc" ? sql`ASC` : sql`DESC`}`,
												),
											),
										]);
						return materializePreviewSelection(
							tx,
							audience,
							sql`${ranked}`,
							maximum,
							selectAll,
							query.parentCases,
						);
					},
					tx,
				);
			}, true);
		// A concurrent Continue can create the same snapshot after this
		// transaction's view was taken. Re-read the draft and live list.
		return this.rereadOnRestoreOrderChange(
			read,
			(error) =>
				snapshotOf !== undefined &&
				typeof error === "object" &&
				error !== null &&
				"code" in error &&
				(error.code === "40001" ||
					(error.code === "23505" &&
						"constraint" in error &&
						error.constraint ===
							"preview_case_selections_one_snapshot_per_edit")),
		);
	}

	async queryAutomaticSelection(
		args: QueryArgs,
		maximum: number,
		boundedFlatClose?: true,
	): Promise<{ rows: readonly CaseRowWithCalculated[]; totalCount: number }> {
		// This is a row materialization budget, independent of an HQ-authored
		// limit, the page size and the number of effects a submission can write.
		const maxAutomaticSelectionRows = boundedFlatClose
			? FLAT_CLOSE_SELECTED_RECORDS
			: this.appTestNamespace
				? APP_TEST_RECORD_LIMIT
				: 100;
		if (
			!Number.isInteger(maximum) ||
			maximum < 1 ||
			maximum > maxAutomaticSelectionRows
		)
			throw new Error("Automatic case selection exceeds its row budget.");
		if (args.searchPopulation?.request)
			throw new Error("A completed Search must keep its own result snapshot.");

		// Probe only the eligible identities. The overflow count and the
		// accepted row projection see the same data as the probe, using either
		// the browser's repeatable read or the App Test's locked namespace.
		return this.dataTransaction(async (tx) => {
			const read = {
				...args,
				datumOrder: true as const,
				sort: undefined,
				calculated: undefined,
				related: undefined,
				limit: maximum,
				offset: undefined,
			};
			const built = this.buildCaseSelect(
				read,
				await this.deviceCaseReadDb(tx, read),
			);
			const population = boundedFlatClose
				? built.qb.where("c.status", "is distinct from", "closed")
				: built.qb;
			const inDatumOrder =
				built.datumPosition === undefined
					? population
					: population.orderBy(built.datumPosition, "asc");
			const ordered = inDatumOrder
				.orderBy("c.opened_on", "asc")
				.orderBy("c.case_id", "asc");
			const ids = await ordered
				.clearSelect()
				.select("c.case_id")
				.limit(maximum + 1)
				.execute();
			if (ids.length > maximum) {
				const count = await population
					.clearSelect()
					.select((eb) => eb.fn.countAll<string>().as("total"))
					.executeTakeFirstOrThrow();
				return { rows: [], totalCount: Number(count.total) };
			}
			if (!ids.length) return { rows: [], totalCount: 0 };
			if (boundedFlatClose) {
				if (!args.restoreScope || !args.caseType)
					throw new Error("A flat close needs a device and one record type.");
				const patch = await this.readFlatCloseSelectionInTransaction(tx, {
					appId: args.appId,
					caseIds: ids.map(({ case_id }) => case_id),
					caseType: args.caseType,
					restoreScope: args.restoreScope,
					automaticMaximum: maximum,
					deviceCasePatch: args.deviceCasePatch,
				});
				if (!patch)
					throw new CaptureSubmissionRejectedError(
						"The selected records changed. Reopen the list to choose them again.",
					);
				return {
					rows: patch.rows.map((row) => ({ ...row, calculated: {} })),
					totalCount: ids.length,
				};
			}
			const rows = await this.readCasePage(read, {
				...built,
				qb: built.qb.where(
					"c.case_id",
					"in",
					ids.map(({ case_id }) => case_id),
				),
			});
			return { rows, totalCount: ids.length };
		}, true);
	}

	private async readCasePage(
		args: QueryArgs,
		{
			qb: base,
			exprCtx,
			calcAliases,
			datumPosition,
			leadingOrder,
			creator,
			display,
			eagerSortValues,
			resultSorts,
		}: CaseSelect,
		projected?: SearchSortProjection,
	): Promise<CaseRowWithCalculated[]> {
		// Each sort value is a hidden column of the filtered read, so it is
		// computed only for the rows the list holds; the query around it
		// orders and pages (`sortKeys.ts::sortedBy`).
		// A datum's own position orders the list without the authored sort,
		// which is then not computed at all.
		const positioned =
			args.datumOrder === true &&
			!args.searchPopulation?.request &&
			datumPosition !== undefined;
		const sorted =
			!positioned && args.sort?.length
				? sortedBy(args.sort, exprCtx, args.caseType, {
						leading: leadingOrder && [leadingOrder],
						...(args.filterBeforeSort &&
							args.limit !== undefined && {
								filterWholeList: sql<boolean>`count(*) over () <= ${args.limit}`,
							}),
						projected,
						resultSorts,
						// Creation time and then the case ID end the order, so it
						// is total and every page of one list is a window of one
						// order: no row shows on two pages or on none.
						trailing: [sql.ref("c.opened_on"), sql.ref("c.case_id")],
					})
				: undefined;
		// The order with no sort, each value ascending: a leading order, then
		// a datum's own position or the durable default ordering fact
		// (creation time, then the id purely as a deterministic total-order
		// key; authored opaque ids carry no timestamp, so heap order and id
		// order are both wrong as an "insertion order" claim).
		const unsorted: RawBuilder<unknown>[] =
			sorted !== undefined
				? []
				: [
						...(leadingOrder === undefined ? [] : [leadingOrder]),
						...(positioned && datumPosition !== undefined
							? [datumPosition, sql.ref("c.opened_on"), sql.ref("c.case_id")]
							: args.sort === undefined &&
									!(args.datumOrder && args.searchPopulation?.request)
								? [sql.ref("c.opened_on"), sql.ref("c.case_id")]
								: []),
					];
		const paged = readsAPage(args);
		/** The unsorted order's values, carried by a page for the query around it. */
		const pageOrder = unsorted.map(
			(_, index) => `${PAGE_ORDER_ALIAS}_${index}`,
		);
		const read = async (): Promise<unknown[]> => {
			// A page: the rows are chosen, ordered and windowed with no display
			// column, and the query around them computes the display columns
			// for the page's rows alone. A calculated, related-case, count or
			// distance column then costs what the page holds, and one that
			// fails for a row outside the page cannot fail the page.
			const rows = base.clearSelect().selectAll("c").select(eagerSortValues);
			if (paged && sorted !== undefined)
				return sortedPage({
					statement: creator,
					filtered: rows.select(sorted.columns).offset(sql.lit(0)),
					sorted,
					rows: PAGE_ROWS,
					display: [...display, ...sorted.sharedDisplay(PAGE_ROWS)],
					limit: args.limit,
					offset: args.offset,
				}).execute();
			if (paged) {
				let page = rows.select(
					unsorted.map((value, index) =>
						sql`${value}`.as(pageOrder[index] as string),
					),
				);
				// Each order value is computed once, as a hidden column the page
				// orders by and carries for the query around it.
				for (const alias of pageOrder)
					page = page.orderBy(sql.ref(alias), "asc");
				if (args.limit !== undefined) page = page.limit(args.limit);
				if (args.offset) page = page.offset(args.offset);
				return displayedRows(
					creator,
					page,
					PAGE_ROWS,
					display,
					pageOrder.map((alias) => ({
						expression: sql.ref(`${PAGE_ROWS}.${alias}`),
						direction: "asc" as const,
					})),
				).execute();
			}
			if (sorted !== undefined) {
				let qb = creator
					.selectFrom(
						sorted.inputs(base.select(sorted.columns).offset(sql.lit(0))),
					)
					.selectAll(SORTED_ROWS)
					.select(sorted.sharedDisplay(SORTED_ROWS));
				for (const part of sorted.terms)
					qb = qb.orderBy(part.expression, part.direction);
				return qb.execute();
			}
			let qb = base;
			for (const value of unsorted) qb = qb.orderBy(value, "asc");
			return qb.execute();
		};

		// The rows carry both the `selectAll("c")` columns AND the
		// per-calculated-column PREFIXED aliases at the top level. Reshape
		// each row into `CaseRow & { calculated }` by reading each prefixed
		// alias into the calculated map under the column's uuid, then
		// stripping the prefixed slot and the sort's hidden columns from the
		// row's top-level shape. The cases-side scalar columns flow through
		// untouched because the prefix puts the calculated slots in a
		// disjoint keyspace.
		const rows = (await read()) as Array<CaseRow & Record<string, unknown>>;

		const displayed = sorted?.projectedAliases.length
			? [...calcAliases, ...sorted.projectedAliases]
			: calcAliases;
		const shaped = rows.map((row) =>
			this.shapeCaseRow(
				row,
				displayed,
				sorted?.aliases ?? (paged ? pageOrder : []),
				args.searchPopulation !== undefined,
				args.caseTypeSchemas,
			),
		);
		return this.restoreDecimalMetadata(
			exprCtx.db,
			args.appId,
			await withDeferredFilterValues(shaped, args.calculated, creator, exprCtx),
		);
	}

	async holdsDeviceCases(args: {
		readonly appId: string;
		readonly restoreScope: RestoreScope;
		readonly caseIds: readonly string[];
	}): Promise<boolean> {
		if (!args.caseIds.length) return true;
		return this.dataTransaction(async (trx) => {
			const db = await this.deviceCaseReadDb(trx, args);
			const result = await this.heldDeviceCaseQuery(db, args)
				.select((eb) => eb.fn.countAll<string>().as("held"))
				.executeTakeFirstOrThrow();
			return Number(result.held) === args.caseIds.length;
		}, true);
	}

	async readHeldDeviceCaseIds(
		args: Parameters<CaseStore["readHeldDeviceCaseIds"]>[0],
	): Promise<ReadonlySet<string>> {
		if (!args.caseIds.length) return new Set();
		return this.dataTransaction(async (trx) => {
			const db = await this.deviceCaseReadDb(trx, args);
			const rows = await this.heldDeviceCaseQuery(db, args)
				.select("live.case_id")
				.execute();
			return new Set(rows.map((row) => row.case_id));
		}, true);
	}

	private heldDeviceCaseQuery(
		db: Kysely<Database>,
		args: Parameters<CaseStore["holdsDeviceCases"]>[0],
	) {
		const scope = buildRestoreScope(db, {
			appId: args.appId,
			projectId: this.requireProjectId(),
			...args.restoreScope,
		});
		return scope.liveRows
			.where(sql<boolean>`live.case_id = ANY(${sql.val(args.caseIds)}::text[])`)
			.where(({ not, exists, selectFrom }) =>
				not(
					exists(
						selectFrom("parked_case_values as parked")
							.select("parked.id")
							.whereRef("parked.case_id", "=", "live.case_id")
							.where("parked.dismissed_at", "is", null),
					),
				),
			);
	}

	private deviceRestoreRows(
		db: Kysely<Database>,
		appId: string,
		scope: RestoreScope,
	) {
		const projectId = this.requireProjectId();
		const restore = buildRestoreScope(db, { appId, projectId, ...scope });
		// Read each case by primary key so the restore is not rescanned for
		// every row when Postgres estimates a small tenant.
		return restore.liveRows
			.innerJoinLateral(
				(qb) =>
					qb
						.selectFrom("cases as owned")
						.selectAll("owned")
						.whereRef("owned.case_id", "=", "live.case_id")
						.limit(1)
						.as("c"),
				(join) =>
					join.on("c.app_id", "=", appId).on("c.project_id", "=", projectId),
			)
			.where(({ not, exists, selectFrom }) =>
				not(
					exists(
						selectFrom("parked_case_values as held")
							.select("held.id")
							.whereRef("held.case_id", "=", "c.case_id")
							.where("held.dismissed_at", "is", null),
					),
				),
			)
			.orderBy("c.opened_on", "asc")
			.orderBy("c.case_id", "asc");
	}

	/** A position can be read before any form has requested the device's full
	 * overlay. Remember only identities on that path, in the read transaction. */
	private async rememberDeviceDatumOrder(
		tx: Kysely<Database>,
		device: Kysely<Database>,
		appId: string,
		scope: RestoreScope,
	) {
		if (this.deviceRestoreKey === undefined) return;
		const rows = await this.deviceRestoreRows(device, appId, scope)
			.select("c.case_id")
			.execute();
		await orderDeviceRestore(
			tx,
			{ appId, projectId: this.requireProjectId(), key: this.deviceRestoreKey },
			rows,
		);
	}

	async readDeviceCaseDatabase(args: {
		readonly appId: string;
		readonly restoreScope: RestoreScope;
	}): Promise<DeviceCaseDatabase> {
		const projectId = this.requireProjectId();
		const read = () =>
			this.dataTransaction(async (trx): Promise<DeviceCaseDatabase> => {
				const db = await this.deviceCaseReadDb(trx, args);
				const storedRows = await this.deviceRestoreRows(
					db,
					args.appId,
					args.restoreScope,
				)
					.selectAll("c")
					.execute();
				const restored = storedRows.map(publicCaseRow);
				const rows =
					this.deviceRestoreKey === undefined
						? restored
						: await orderDeviceRestore(
								trx,
								{
									appId: args.appId,
									projectId,
									key: this.deviceRestoreKey,
								},
								restored,
							);

				const indices = await this.readDeviceIndices(
					trx,
					args.appId,
					projectId,
					rows,
				);
				const propertyTypes = await this.readCaseDatabasePropertyTypes(
					trx,
					args.appId,
					rows.map((row) => row.case_type),
				);
				return {
					rows: withSnapshotDecimals(rows, propertyTypes),
					indices,
					propertyTypes,
				};
			}, true);
		return this.rereadOnRestoreOrderChange(read);
	}

	async readCaseDatabasePatch(args: {
		readonly appId: string;
		readonly caseIds: readonly string[];
	}): Promise<DeviceCaseDatabase> {
		const projectId = this.requireProjectId();
		const caseIds = [...new Set(args.caseIds)];
		if (caseIds.length === 0)
			return {
				rows: [],
				indices: [],
				propertyTypes: {},
			};
		return this.dataTransaction(
			(trx) =>
				this.readCaseDatabasePatchInTransaction(trx, {
					appId: args.appId,
					projectId,
					caseIds,
				}),
			true,
		);
	}

	async readPhysicalCaseLinks(args: {
		readonly appId: string;
		readonly caseIds: readonly string[];
	}) {
		const projectId = this.requireProjectId();
		if (args.caseIds.length === 0) return [];
		return this.db
			.selectFrom("cases as c")
			.leftJoin("case_indices as ci", (join) =>
				join
					.onRef("ci.case_id", "=", "c.case_id")
					.on("ci.depth", "=", 1)
					.on((eb) =>
						eb.exists(
							eb
								.selectFrom("cases as ancestor")
								.select("ancestor.case_id")
								.whereRef("ancestor.case_id", "=", "ci.ancestor_id")
								.where("ancestor.app_id", "=", args.appId)
								.where("ancestor.project_id", "=", projectId),
						),
					),
			)
			.select([
				"c.case_id",
				"ci.ancestor_id",
				"ci.identifier",
				"ci.relationship",
				"ci.target_case_type",
			])
			.where("c.app_id", "=", args.appId)
			.where("c.project_id", "=", projectId)
			.where("c.case_id", "in", args.caseIds)
			.execute();
	}

	async readSubmittedCaseDatabasePatch(args: {
		readonly appId: string;
		readonly entryKey: string;
		readonly openingCarryScope: string;
	}): Promise<DeviceCaseDatabase | undefined> {
		const row = await this.db
			.selectFrom("form_submission_intents")
			.select("result")
			.where("app_id", "=", args.appId)
			.where("project_id", "=", this.requireProjectId())
			.where("created_by", "=", this.requireActorUserId())
			.where("entry_key", "=", args.entryKey)
			.where(
				sql<string>`result->>'openingCarryScope'`,
				"=",
				args.openingCarryScope,
			)
			.executeTakeFirst();
		if (row?.result == null) return undefined;
		return parseSubmissionEnvelopeResult(row.result).caseDatabasePatch;
	}

	async readSubmittedCaseDatabaseJournal(args: {
		readonly appId: string;
		readonly first?: string;
		readonly forLocalProjection?: true;
		readonly last: string;
		readonly openingCarryScope: string;
	}): Promise<readonly DeviceCaseDatabase[]> {
		const journal = this.db
			.selectFrom("form_submission_intents")
			.where("app_id", "=", args.appId)
			.where("project_id", "=", this.requireProjectId())
			.where("created_by", "=", this.requireActorUserId())
			.where(
				sql<string>`result->>'openingCarryScope'`,
				"=",
				args.openingCarryScope,
			)
			.where("device_journal_order", "is not", null);
		const orderOf = (entry: string) =>
			journal.select("device_journal_order").where("entry_key", "=", entry);
		const range = journal.where(
			"device_journal_order",
			"<=",
			orderOf(args.last),
		);
		const entries = args.first
			? range.where("device_journal_order", ">=", orderOf(args.first))
			: range;
		const hasLocalChanges = entries
			.select(sql<number>`1`.as("held"))
			.where(sql<boolean>`jsonb_path_exists(result, '$.caseDatabasePatch.rows[*].deviceReceivedCaseId')
				or jsonb_path_exists(result, '$.caseDatabasePatch.rows[*] ? (@.deviceDiffersFromRestore == true)')
				or jsonb_array_length(coalesce(result->'caseDatabasePatch'->'unsyncedReceivedCaseIds', '[]')) > 0`)
			.limit(1);
		const selected = args.forLocalProjection
			? entries.where((eb) => eb.exists(hasLocalChanges))
			: entries;
		const rows = await selected
			.select("result")
			.orderBy("device_journal_order", "asc")
			.execute();
		return rows.flatMap(({ result }) => {
			const patch =
				result && parseSubmissionEnvelopeResult(result).caseDatabasePatch;
			return patch ? [patch] : [];
		});
	}

	async readFlatCloseSelection(args: {
		readonly appId: string;
		readonly caseIds: readonly string[];
		readonly caseType: string;
		readonly restoreScope: RestoreScope;
		readonly automaticMaximum?: number;
		readonly deviceCasePatch?: DeviceCaseDatabase;
	}): Promise<DeviceCaseDatabase | undefined> {
		return this.dataTransaction(
			(tx) => this.readFlatCloseSelectionInTransaction(tx, args),
			true,
		);
	}

	private async readFlatCloseSelectionInTransaction(
		tx: Transaction<Database>,
		args: {
			readonly appId: string;
			readonly caseIds: readonly string[];
			readonly caseType: string;
			readonly restoreScope: RestoreScope;
			readonly automaticMaximum?: number;
			readonly deviceCasePatch?: DeviceCaseDatabase;
		},
	): Promise<DeviceCaseDatabase | undefined> {
		const { appId, caseIds, caseType, restoreScope, automaticMaximum } = args;
		if (
			!caseIds.length ||
			caseIds.length > FLAT_CLOSE_SELECTED_RECORDS ||
			new Set(caseIds).size !== caseIds.length ||
			caseIds.some((id) => !id.trim())
		)
			return undefined;

		const db = args.deviceCasePatch
			? await withSubmittedDeviceCases(
					tx,
					appId,
					this.requireProjectId(),
					args.deviceCasePatch,
				)
			: tx;
		const built = this.buildCaseSelect(
			{
				appId,
				caseType,
				restoreScope,
				reading: { filter: "casedb", columns: "casedb" },
				openCaseDatum: true,
				...(automaticMaximum === undefined
					? {}
					: { datumOrder: true as const }),
			},
			db,
		);
		const eligible = built.qb.clearSelect().select("c.case_id");
		if (automaticMaximum !== undefined) {
			if (
				!Number.isInteger(automaticMaximum) ||
				automaticMaximum < caseIds.length ||
				automaticMaximum > FLAT_CLOSE_SELECTED_RECORDS
			)
				return undefined;
			const inDatumOrder =
				built.datumPosition === undefined
					? eligible
					: eligible.orderBy(built.datumPosition, "asc");
			const ordered = await inDatumOrder
				.orderBy("c.opened_on", "asc")
				.orderBy("c.case_id", "asc")
				.limit(automaticMaximum + 1)
				.execute();
			if (
				ordered.length !== caseIds.length ||
				ordered.some(({ case_id }, index) => case_id !== caseIds[index])
			)
				return undefined;
		} else {
			const available = await eligible
				.where("c.case_id", "in", caseIds)
				.execute();
			if (available.length !== caseIds.length) return undefined;
		}
		const patch = await this.readCaseDatabasePatchInTransaction(tx, {
			appId,
			projectId: this.requireProjectId(),
			caseIds,
			boundedFlatClose: true,
			caseRead: db,
		});
		if (patch.rows.length !== caseIds.length) return undefined;
		const deviceRows = new Map(
			args.deviceCasePatch?.rows.map((row) => [row.case_id, row]),
		);
		const selection = {
			...patch,
			rows: patch.rows.map((row) => deviceRows.get(row.case_id) ?? row),
		};
		// A plain close changes only status and the two lifecycle timestamps.
		// Test the exact public payload both as read and as it can land.
		assertFlatCloseCaseBytes(selection);
		const stamp = new Date();
		assertFlatCloseCaseBytes({
			...selection,
			rows: selection.rows.map((row) => ({
				...row,
				status: "closed",
				closed_on: row.closed_on ?? stamp,
				modified_on: row.closed_on === null ? stamp : row.modified_on,
				modified_by:
					row.closed_on === null ? this.requireOwnerId() : row.modified_by,
			})),
		});
		return selection;
	}

	private async checkFlatCloseSelection(
		tx: Transaction<Database>,
		args: {
			appId: string;
			caseIds: readonly string[];
			caseType: string;
			ownerIds: readonly string[];
			withoutWorkerProfileRecords?: true;
			deviceCasePatch?: DeviceCaseDatabase;
		},
	): Promise<void> {
		const selected = await this.readFlatCloseSelectionInTransaction(tx, {
			...args,
			restoreScope: {
				ownerIds: args.ownerIds,
				...(args.withoutWorkerProfileRecords && {
					withoutWorkerProfileRecords: true,
				}),
			},
		});
		if (!selected)
			throw new CaptureSubmissionRejectedError(
				"The selected records changed. Reopen the form to choose them again.",
			);
	}

	private async readCaseDatabasePatchInTransaction(
		trx: Kysely<Database>,
		args: {
			readonly appId: string;
			readonly projectId: string;
			readonly caseIds: readonly string[];
			readonly boundedFlatClose?: true;
			readonly caseRead?: Kysely<Database>;
		},
	): Promise<DeviceCaseDatabase> {
		const caseIds = [...new Set(args.caseIds)];
		if (caseIds.length === 0)
			return {
				rows: [],
				indices: [],
				propertyTypes: {},
			};
		const caseRead = args.caseRead ?? trx;
		const caseRows = caseRead
			.selectFrom("cases as c")
			.selectAll("c")
			.where("c.app_id", "=", args.appId)
			.where("c.project_id", "=", args.projectId)
			.where(sql<boolean>`c.case_id = ANY(${caseIds}::text[])`);

		const storedRows = args.boundedFlatClose
			? await this.readWithinFlatCloseTransferBudget(
					trx,
					caseRows,
					sql`payload.opened_on asc, payload.case_id asc`,
				)
			: await caseRows
					.orderBy("c.opened_on", "asc")
					.orderBy("c.case_id", "asc")
					.execute();
		const rows = storedRows.map(publicCaseRow);
		// The read above already holds the tenant's own rows, so the indices
		// are read for those ids alone and only the ancestor is checked, by
		// its key. Joining both ends to `cases` let Postgres pair every case
		// with every case before probing `case_indices` when the tenant's
		// rows had no statistics yet: 500 fresh cases took 18 seconds.
		const tenantCaseIds = rows.map((row) => row.case_id);
		const indicesQuery =
			tenantCaseIds.length === 0
				? undefined
				: caseRead
						.selectFrom("case_indices as ci")
						.select([
							"ci.case_id",
							"ci.ancestor_id",
							"ci.identifier",
							"ci.relationship",
							"ci.depth",
							"ci.target_case_type",
						])
						.where("ci.depth", "=", 1)
						.where(sql<boolean>`ci.case_id = ANY(${tenantCaseIds}::text[])`)
						.where((eb) =>
							eb.exists(
								eb
									.selectFrom("cases as ancestor")
									.select(sql<number>`1`.as("held"))
									.whereRef("ancestor.case_id", "=", "ci.ancestor_id")
									.where("ancestor.app_id", "=", args.appId)
									.where("ancestor.project_id", "=", args.projectId),
							),
						)
						.orderBy("ci.case_id", "asc")
						.orderBy(sql`ci.identifier collate "C"`, "asc")
						.orderBy("ci.ancestor_id", "asc");
		const indices = !indicesQuery
			? []
			: args.boundedFlatClose
				? await this.readWithinFlatCloseTransferBudget(
						trx,
						indicesQuery.clearOrderBy(),
						sql`payload.case_id asc, payload.identifier asc, payload.ancestor_id asc`,
					)
				: await indicesQuery.execute();
		const propertyTypes = await this.readCaseDatabasePropertyTypes(
			trx,
			args.appId,
			rows.map((row) => row.case_type),
			args.boundedFlatClose,
		);
		return {
			rows: withSnapshotDecimals(rows, propertyTypes),
			indices,
			propertyTypes,
		};
	}

	/**
	 * Measure and return the same SQL snapshot even before locks in the
	 * read-committed submission transaction. Keep raw transfer (including
	 * database-only values and spacing) bounded separately from the exact
	 * compact DTO. An explicit sentinel distinguishes overflow from no rows.
	 */
	private async readWithinFlatCloseTransferBudget<
		Schema,
		Table extends keyof Schema,
		Row extends object,
	>(
		trx: Kysely<Database>,
		query: SelectQueryBuilder<Schema, Table, Row>,
		order: RawBuilder<unknown>,
	): Promise<Row[]> {
		const result = await sql<
			Row & { _nova_present: true | null; _nova_within_budget: boolean }
		>`
			WITH payload AS MATERIALIZED (
				SELECT source.*, true AS _nova_present FROM (${query}) AS source
			), budget AS (
				SELECT coalesce(sum(octet_length(to_jsonb(payload)::text)), 0)
					<= ${2 * FLAT_CLOSE_CASE_BYTES} AS fits
				FROM payload
			)
			SELECT payload.*, budget.fits AS _nova_within_budget
			FROM budget LEFT JOIN payload ON budget.fits
			ORDER BY ${order}
		`.execute(trx);
		const rows: Row[] = [];
		for (const { _nova_present, _nova_within_budget, ...row } of result.rows) {
			if (!_nova_within_budget) throw new FlatClosePayloadTooLargeError();
			if (_nova_present) rows.push(row as Row);
		}
		return rows;
	}

	/** The source rows were selected in this transaction, including the worker
	 * restore and hold when reading a device. Check the far endpoint by its
	 * tenant key. Rejoining the source or its closure lets an unanalyzed
	 * tenant pair every case with every other before it probes the edge. */
	private async readDeviceIndices(
		trx: Transaction<Database>,
		appId: string,
		projectId: string,
		rows: readonly { readonly case_id: string }[],
	): Promise<DeviceCaseDatabase["indices"]> {
		if (rows.length === 0) return [];
		const sourceIds = rows.map((row) => row.case_id);
		return trx
			.selectFrom("case_indices as ci")
			.innerJoinLateral(
				(qb) =>
					qb
						.selectFrom("cases as ancestor")
						.select(["ancestor.app_id", "ancestor.project_id"])
						.whereRef("ancestor.case_id", "=", "ci.ancestor_id")
						.limit(1)
						.as("target"),
				(join) =>
					join
						.on("target.app_id", "=", appId)
						.on("target.project_id", "=", projectId),
			)
			.select([
				"ci.case_id",
				"ci.ancestor_id",
				"ci.identifier",
				"ci.relationship",
				"ci.depth",
				"ci.target_case_type",
			])
			.where("ci.depth", "=", 1)
			.where(sql<boolean>`ci.case_id = ANY(${sql.val(sourceIds)}::text[])`)
			.orderBy("ci.case_id", "asc")
			.orderBy(sql`ci.identifier collate "C"`, "asc")
			.orderBy("ci.ancestor_id", "asc")
			.execute();
	}

	private async restoreDecimalMetadata<T extends CaseRow>(
		db: Kysely<Database>,
		appId: string,
		rows: T[],
	): Promise<T[]> {
		const types = rows.flatMap((row) =>
			Object.values(row.properties).some((value) => typeof value === "number")
				? [row.case_type]
				: [],
		);
		if (types.length === 0) return rows;
		return withSnapshotDecimals(
			rows,
			await this.readCaseDatabasePropertyTypes(db, appId, types),
		);
	}

	private async readCaseDatabasePropertyTypes(
		trx: Kysely<Database>,
		appId: string,
		caseTypes: readonly string[],
		boundedFlatClose?: true,
	): Promise<Record<string, Readonly<Record<string, CasePropertyDataType>>>> {
		const names = [
			...new Set(
				caseTypes.flatMap((type) => [type, normalizeCaseScalarTextValue(type)]),
			),
		].sort();
		if (names.length === 0) return {};
		const schemas = trx
			.selectFrom("case_type_schemas")
			.where("app_id", "=", appId)
			.where("case_type", "in", names);
		const projection = schemas.select(["case_type", "schema"]);
		const schemaRows = boundedFlatClose
			? await this.readWithinFlatCloseTransferBudget(
					trx,
					projection,
					sql`payload.case_type asc`,
				)
			: await projection.execute();
		const propertyTypes = new Map<
			string,
			Readonly<Record<string, CasePropertyDataType>>
		>();
		for (const row of schemaRows) {
			propertyTypes.set(
				row.case_type,
				Object.fromEntries(
					decodeStoredCaseSchema(appId, row.case_type, row.schema).dataTypes,
				),
			);
		}
		for (const type of caseTypes) {
			if (propertyTypes.has(type)) continue;
			const restored = propertyTypes.get(normalizeCaseScalarTextValue(type));
			if (restored !== undefined) propertyTypes.set(type, restored);
		}
		return Object.fromEntries(propertyTypes);
	}

	/**
	 * Turn one raw result row into the `CaseRow & { calculated }` shape
	 * every consumer reads.
	 *
	 * Two keyspaces get stripped: the bound tenant's `project_id`, which
	 * `selectAll("c")` materializes but the `CaseRow` contract does not
	 * carry, and every `__nova_calc__<uuid>` alias, whose value moves into
	 * `calculated` under the column's own uuid. `extraAliases` covers the
	 * grouped read's window columns, which exist for exactly as long as it
	 * takes to rebuild the groups.
	 *
	 * Postgres returns calculated-column NULL as JS `null`; the
	 * `CalculatedValue` union admits it. Non-null typed values come back
	 * per pg's per-OID deserializer:
	 *   - text -> string
	 *   - integer -> number
	 *   - numeric -> string (arbitrary-precision decimal)
	 *   - boolean -> boolean
	 *   - date / timestamptz -> Date object (NOT ISO string)
	 *   - jsonb -> object / array. A marked calculated clock restores
	 *     its selected Date while keeping XML timestamp text verbatim.
	 * The contract test for the date arm at
	 * `lib/case-store/__tests__/storeContract.ts` pins the Date shape; the
	 * renderer in `DisplayPreview.tsx` discriminates on `instanceof Date`
	 * to format the temporal value without `JSON.stringify`'s quoted-ISO
	 * output.
	 */
	private shapeCaseRow(
		row: Record<string, unknown>,
		calcAliases: readonly SortProjection[],
		extraAliases: readonly string[] = [],
		searchResult = false,
		schemas?: ReadonlyMap<string, CaseType>,
	): CaseRowWithCalculated {
		const calculatedMap: Record<string, CalculatedValue> = {};
		const sortPeers: Record<string, string> = {};
		const invalidWaits: string[] = [];
		const replayLimits: string[] = [];
		for (const { alias, uuid, peerAlias, heldClock } of calcAliases) {
			// `Object.hasOwn` guards against the rare case where Postgres
			// elides the alias from the row; the explicit guard keeps the
			// map clean of `undefined`-typed slots. A missing alias is
			// treated as null, which is what the interface JSDoc already
			// promises for an expression evaluating to SQL NULL.
			const projected = Object.hasOwn(row, alias) ? row[alias] : null;
			// filteredComparison keeps a failure reason beside the value.
			const comparison =
				peerAlias && Array.isArray(projected) ? projected : undefined;
			calculatedMap[uuid] = displayedValue(
				comparison ? comparison[0] : projected,
				heldClock,
			);
			// A partial page carries internal partition IDs between comparisons.
			// Only a complete list exposes peers and captured failures to Quick Filter.
			if (
				peerAlias &&
				row[FILTER_WHOLE_LIST] === true &&
				typeof row[peerAlias] === "string"
			) {
				sortPeers[uuid] = row[peerAlias];
				if (comparison?.[1] === LIST_REPLAY_LIMIT) replayLimits.push(uuid);
				else if (calculatedMap[uuid] === null) invalidWaits.push(uuid);
			}
		}
		const cleaned = publicCaseRow(row) as Record<string, unknown>;
		if (searchResult) {
			const properties = cleaned.properties as CaseRow["properties"];
			if (Object.hasOwn(properties, "commcare_search_score")) {
				const { commcare_search_score: _storedScore, ...other } = properties;
				cleaned.properties = other;
			}
		}
		for (const { alias } of calcAliases) delete cleaned[alias];
		for (const alias of extraAliases) delete cleaned[alias];
		const held = Object.hasOwn(cleaned, HELD_ON_DEVICE_ALIAS)
			? cleaned[HELD_ON_DEVICE_ALIAS] === true
			: undefined;
		delete cleaned[HELD_ON_DEVICE_ALIAS];
		return {
			...withDeviceDecimals(
				cleaned as unknown as CaseRow,
				schemaDecimalFields(schemas?.get(String(cleaned.case_type))),
			),
			calculated: calculatedMap,
			...(Object.keys(sortPeers).length > 0 && { sortPeers }),
			...(invalidWaits.length > 0 && { invalidWaits }),
			...(replayLimits.length > 0 && { replayLimits }),
			...(held !== undefined && { heldOnDevice: held }),
		};
	}

	async queryGrouped(args: GroupedQueryArgs): Promise<GroupedQueryResult> {
		return this.tileGroupingRead(
			this.withCaseSelect(args, (built, db) =>
				this.readCaseGroups(args, built, db),
			),
		);
	}

	private async tileGroupingRead<T>(read: Promise<T>): Promise<T> {
		try {
			return await read;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "21000")
				throw new TileGroupingAmbiguityError();
			throw error;
		}
	}

	private async readCaseGroups(
		args: GroupedQueryArgs,
		{
			qb: base,
			exprCtx,
			calcAliases,
			display,
			eagerSortValues,
			resultSorts,
			creator,
		}: CaseSelect,
		db: Kysely<Database>,
	): Promise<GroupedQueryResult> {
		// Two selected edges are enough to detect Core's cardinality error;
		// zero edges give the empty key used by the device.
		const indexGroupKey = tileConnectionValue(
			args.indexGroupKey ?? "connected-case",
		);
		const connections = tileConnectionRows(
			args.indexIdentifier,
			args.indexPredicates,
			args.indexTest,
			args.unindexedSearchResults,
			exprCtx,
		);
		const readsAttribute =
			args.unindexedSearchResults && args.indexGroupKey === "relationship";
		const present = readsAttribute
			? sql`where grouping_index.relationship <> 'child'`
			: sql``;
		const selectedKeys = sql<
			string[]
		>`array(select ${indexGroupKey} from (${connections}) as grouping_index ${present} limit 2)`;
		const keyArray = sql.ref(GROUP_CONNECTIONS_ALIAS);
		const groupKey = sql<string>`coalesce(${keyArray}[1], '')`;
		const ambiguous = sql<boolean>`cardinality(${keyArray}) > 1`;

		// The user's sort, as a window ORDER BY. `row_number()` is
		// evaluated after WHERE, so this ordinal is the position the row
		// holds in the fully filtered, fully sorted list — the exact input
		// `groupEntities` clusters over. Each sort value is a hidden column
		// of the filtered read, computed only for the rows the list holds,
		// and the window reads it from the query around that read
		// (`sortKeys.ts::sortedBy`). The ungrouped default is repeated
		// rather than shared with `query` because the two express it in
		// different syntax (an `orderBy` chain there, a window clause
		// here); `__tests__` pin that they agree.
		// The rows are chosen, ordered, clustered and windowed with no display
		// column; the statement computes those for the page's rows alone.
		const filtered = base
			.clearSelect()
			.selectAll("c")
			.select(eagerSortValues)
			.select(selectedKeys.as(GROUP_CONNECTIONS_ALIAS));
		const sorted = args.sort?.length
			? sortedBy(args.sort, exprCtx, args.caseType, {
					resultSorts,
					// Ascending and descending dense ranks add to the number
					// of groups plus one, whatever the number of cases in each.
					...(args.filterBeforeSort && {
						filterWholeList: sql<boolean>`dense_rank() over (order by ${groupKey})
							+ dense_rank() over (order by ${groupKey} desc) <= ${args.groupLimit + 1}`,
					}),
					// Creation time and the case ID end the order, as the
					// ungrouped default does, so the ordinal is total.
					trailing: [sql.ref("c.opened_on"), sql.ref("c.case_id")],
				})
			: undefined;
		const windowOrder = (terms: readonly SortTerm[]) =>
			sql<number>`row_number() over (order by ${sql.join(
				terms.map(
					(part) =>
						sql`${part.expression} ${part.direction === "desc" ? sql`desc` : sql`asc`}`,
				),
				sql`, `,
			)})`.as(ROW_ORDINAL_ALIAS);
		const selected =
			sorted === undefined
				? filtered.select(
						windowOrder([
							{ expression: sql`c.opened_on`, direction: "asc" },
							{ expression: sql`c.case_id`, direction: "asc" },
						]),
					)
				: exprCtx.db
						.selectFrom(
							sorted.inputs(filtered.select(sorted.columns).offset(sql.lit(0))),
						)
						.selectAll(SORTED_ROWS)
						.select(windowOrder(sorted.terms));
		// The statement declares the restore's CTEs, which the rows and the
		// display columns read by name (`withoutCtes`).
		const ctes = base.toOperationNode().with;
		const withCtes =
			ctes === undefined ? sql`with` : sql`${{ toOperationNode: () => ctes }},`;

		// One statement, four window levels:
		//
		//   clustered — each row learns its group's first-appearance
		//               ordinal (`min(row ordinal) over (partition by key)`).
		//   ordinal   — groups are dense-ranked on that, which IS the
		//               first-appearance ordinal `groupEntities` assigns.
		//   totals    — the denominators, computed BEFORE the page filter,
		//               because a window function in the final SELECT runs
		//               after WHERE and would count only the page.
		//
		// `max(group ordinal)` is the group count precisely because the
		// rank is dense; Postgres has no `count(distinct …) over ()`.
		const shown = sorted
			? [...display, ...sorted.sharedDisplay(PAGE_ROWS)]
			: display;
		const paged = await sql<Record<string, unknown>>`
	${withCtes} selected as (${withoutCtes(selected)}),
	matched as (select *, ${groupKey} as ${sql.ref(GROUP_KEY_ALIAS)} from selected),
	clustered as (
		select *, min(${sql.ref(ROW_ORDINAL_ALIAS)}) over (partition by ${sql.ref(GROUP_KEY_ALIAS)}) as ${sql.ref(GROUP_FIRST_ALIAS)}
		from matched
	),
	ordinal as (
		select *, dense_rank() over (order by ${sql.ref(GROUP_FIRST_ALIAS)}) as ${sql.ref(GROUP_ORDINAL_ALIAS)}
		from clustered
	),
	totals as (
		select *,
			max(${sql.ref(GROUP_ORDINAL_ALIAS)}) over () as ${sql.ref(TOTAL_GROUPS_ALIAS)},
			count(*) over () as ${sql.ref(TOTAL_ROWS_ALIAS)},
			bool_or(${ambiguous}) over () as ${sql.ref(GROUP_AMBIGUITY_ALIAS)}
		from ordinal
	)
	select ${sql.ref(PAGE_ROWS)}.*${shown.length > 0 ? sql`, ${sql.join(shown)}` : sql``}
	from totals as ${sql.ref(PAGE_ROWS)}
	where ${sql.ref(GROUP_ORDINAL_ALIAS)} > ${args.groupOffset}
		and ${sql.ref(GROUP_ORDINAL_ALIAS)} <= ${args.groupOffset + args.groupLimit}
	order by ${sql.ref(GROUP_FIRST_ALIAS)}, ${sql.ref(ROW_ORDINAL_ALIAS)}
`.execute(db);

		const rows = paged.rows;
		if (rows.length === 0) {
			// An empty page says nothing about the totals, so ask for them
			// only when there is nothing to read them off. This is the one
			// branch that costs a second statement, and it is the branch
			// where correctness is cheapest: a page past the end still has
			// to report how many groups there really are so the pager can
			// walk back.
			const empty = await sql<{
				total_groups: string | number | null;
				total_rows: string | number | null;
				ambiguous: boolean | null;
			}>`
		${withCtes} selected as (${withoutCtes(selected)})
		select count(distinct ${groupKey}) as total_groups, count(*) as total_rows, bool_or(${ambiguous}) as ambiguous
		from selected
	`.execute(db);
			const totals = empty.rows[0];
			if (totals?.ambiguous) throw new TileGroupingAmbiguityError();
			return {
				groups: [],
				listOrder: [],
				totalGroups: Number(totals?.total_groups ?? 0),
				totalRows: Number(totals?.total_rows ?? 0),
			};
		}

		if (rows[0]?.[GROUP_AMBIGUITY_ALIAS] === true)
			throw new TileGroupingAmbiguityError();

		// Rows arrive already clustered and already in member order, so
		// one linear pass on adjacent keys rebuilds the groups — the same
		// adjacency `getEntitiesForCurrentPage` counts boundaries on.
		const displayed = sorted?.projectedAliases.length
			? [...calcAliases, ...sorted.projectedAliases]
			: calcAliases;
		const shaped = rows.map((row) =>
			this.shapeCaseRow(
				row,
				displayed,
				[...GROUPED_ROW_ALIASES, ...(sorted?.aliases ?? [])],
				args.searchPopulation !== undefined,
				args.caseTypeSchemas,
			),
		);
		const ready = await this.restoreDecimalMetadata(
			db,
			args.appId,
			await withDeferredFilterValues(shaped, args.calculated, creator, exprCtx),
		);
		const groups: { key: string; rows: CaseRowWithCalculated[] }[] = [];
		for (const [index, row] of rows.entries()) {
			const key = String(row[GROUP_KEY_ALIAS] ?? "");
			const last = groups.at(-1);
			const shaped = ready[index];
			if (last !== undefined && last.key === key) last.rows.push(shaped);
			else groups.push({ key, rows: [shaped] });
		}

		// The list's own order, which the clustering set aside: the page's rows by
		// the ordinal the user's sort gave them. `row_number()` gives each row its
		// own ordinal, so the order is total, and the same statement's.
		const listOrder = rows
			.map((row) => ({
				caseId: String(row.case_id),
				ordinal: Number(row[ROW_ORDINAL_ALIAS]),
			}))
			.sort((a, b) => a.ordinal - b.ordinal)
			.map((entry) => entry.caseId);

		const first = rows[0];
		return {
			groups,
			listOrder,
			totalGroups: Number(first[TOTAL_GROUPS_ALIAS] ?? 0),
			totalRows: Number(first[TOTAL_ROWS_ALIAS] ?? 0),
		};
	}

	async count(args: CountArgs): Promise<number> {
		if (args.missingIndexIdentifier !== undefined) {
			// The empty-key population: cases of this type carrying no index
			// with the named identifier. Held rows are included because this
			// answers a question about the stored data an author governs, not
			// about what the running app can currently reach.
			const connections = tileConnectionRows(
				args.missingIndexIdentifier,
				args.missingIndexPredicates,
				args.missingIndexTest,
				false,
				this.buildPredicateContext({
					db: this.db,
					appId: args.appId,
					caseType: args.caseType,
					schemas: new Map(),
					bindings: {},
					reading: "casedb",
				}),
			);
			const missing = await this.tileGroupingRead(
				this.db
					.selectFrom("cases as c")
					.select((eb) => eb.fn.countAll<string>().as("total"))
					.where("c.app_id", "=", args.appId)
					.where("c.case_type", "=", args.caseType)
					.where("c.project_id", "=", this.requireProjectId())
					.where(sql<boolean>`not exists (${connections})`)
					.executeTakeFirst(),
			);
			return Number(missing?.total ?? 0);
		}
		if ("ownerId" in args) {
			if (
				typeof args.ownerId !== "string" ||
				args.ownerId.trim().length === 0
			) {
				throw new Error("Case owner identity must be a nonblank string.");
			}
			let ownerQuery = this.db
				.selectFrom("cases as c")
				.select((eb) => eb.fn.countAll<string>().as("total"))
				.where("c.app_id", "=", args.appId)
				.where("c.owner_id", "=", args.ownerId)
				.where("c.project_id", "=", this.requireProjectId())
				// The worker's OWN case is excluded. This count answers "what of
				// your data stays behind if this worker goes", and the usercase is
				// Nova's bookkeeping rather than the author's data — every worker
				// has exactly one, so counting it would report "1 case kept" for a
				// persona who owns nothing and turn a real signal into noise.
				.where("c.case_type", "!=", USERCASE_CASE_TYPE);
			if (args.includeHeld !== true) {
				ownerQuery = ownerQuery.where(({ not, exists, selectFrom }) =>
					not(
						exists(
							selectFrom("parked_case_values as held")
								.select("held.id")
								.whereRef("held.case_id", "=", "c.case_id")
								.where("held.dismissed_at", "is", null),
						),
					),
				);
			}
			const row = await ownerQuery.executeTakeFirstOrThrow();
			return Number(row.total);
		}

		// Same predicate-context plumbing `query` uses — the WHERE
		// clause emitted here MUST match a predicate-narrowed `query`
		// against the same `(appId, caseType, caseTypeSchemas,
		// predicate)` tuple; the Filters-section preview pairs the
		// count with a limited `query` against the same predicate, so
		// any divergence between the two compile paths would surface
		// as a count vs row-list mismatch.
		if (
			args.searchPopulation?.request !== undefined ||
			args.deviceCasePatch !== undefined ||
			args.datumNodeTest !== undefined ||
			args.openCaseDatum
		) {
			return this.withCaseSelect(
				{
					...args,
					reading: {
						...args.reading,
						columns:
							args.deviceCasePatch !== undefined ||
							args.datumNodeTest !== undefined
								? "casedb"
								: "results",
					},
				},
				async ({ qb }) => {
					const counted = await qb
						.clearSelect()
						.select((eb) => eb.fn.countAll<string>().as("total"))
						.executeTakeFirstOrThrow();
					return Number(counted.total);
				},
			);
		}
		const restore = this.buildRestoreScopeFor(args.appId, args.restoreScope);
		if (restore !== undefined && args.searchPopulation !== undefined) {
			throw new Error(searchPopulationWithRestoreMessage("count"));
		}
		/* A search count reads no closure unless it leaves out what the
		 * searching worker's restore holds; then it reads the same closure
		 * the paired query does, so the two describe one set. */
		const outsideRestore =
			args.searchPopulation?.onlyOutsideRestore === true
				? this.buildRestoreScopeFor(args.appId, args.searchPopulation.heldBy)
				: undefined;
		const ctx = this.buildPredicateContext({
			// The plain handle, never `restore.creator`: only the outermost
			// statement below attaches the CTEs (`sql/statementDb.ts`).
			db: this.db,
			appId: args.appId,
			caseType: args.caseType,
			schemas: args.caseTypeSchemas ?? new Map(),
			lookupTableSchemas: args.lookupTableSchemas,
			knownInputs: args.knownInputs,
			bindings: args.bindings ?? {},
			restore,
			reading: args.reading.filter,
		});

		// pg-driver returns BIGINT counts as
		// strings (numeric-precision-preserving), so the typed
		// builder declares the column as string and the caller
		// `Number(...)` coerces. Tenant filter on the outer scan;
		// `compileRelationPath` handles JOIN-side cases independently
		// — the structural tenant-scoping contract splits the two
		// halves to make cross-tenant reads structurally impossible.
		const projectId = this.requireProjectId();
		const readsHost = args.automationCriteria?.requiresUnambiguousHost ?? false;
		const ambiguityHoldClause =
			args.includeHeld === true
				? sql<boolean>`true`
				: sql<boolean>`not exists (
					select 1
					from parked_case_values as automation_host_held
					where automation_host_held.case_id = automation_host_candidate.case_id
						and automation_host_held.dismissed_at is null
				)`;
		const ambiguousHostCaseCount = readsHost
			? sql<string>`(
				select count(*)
				from cases as automation_host_candidate
				where automation_host_candidate.app_id = ${args.appId}
					and automation_host_candidate.project_id = ${projectId}
					and automation_host_candidate.case_type = ${args.caseType}
					-- Open means "not closed", never "status = 'open'". The column is
					-- nullable with no default and optional on insert, so a great
					-- many rows carry NULL, and equality would drop every one of
					-- them from this probe. That direction fails OPEN: the probe
					-- exists to REFUSE a count whose host resolution is ambiguous,
					-- so a missed row means the count runs on an ambiguous
					-- population and reports a number nobody can trust.
					and automation_host_candidate.status is distinct from 'closed'
					and ${ambiguityHoldClause}
					and (
						select count(distinct automation_host_index.ancestor_id)
						from case_indices as automation_host_index
						where automation_host_index.case_id = automation_host_candidate.case_id
							and automation_host_index.relationship = 'extension'
							and automation_host_index.depth = 1
					) > 1
			)`
			: sql<string>`'0'`;
		let qb = (restore?.creator ?? outsideRestore?.creator ?? this.db)
			.selectFrom("cases as c")
			.select((eb) => [
				eb.fn.countAll<string>().as("total"),
				ambiguousHostCaseCount.as("ambiguous_host_case_count"),
			])
			.where("c.app_id", "=", args.appId)
			.where(matchesCaseTypes("c", [args.caseType], args.reading.filter))
			.where("c.project_id", "=", projectId);
		// Same restore restriction `query` applies, for the same reason the
		// hold exclusion below is duplicated: a count that saw a different
		// population than its row list surfaces as a count-versus-rows
		// mismatch, not as a missing filter.
		if (restore !== undefined) {
			qb = restore.restrict(qb, "c");
		}
		// Same open-cases population `query` reads for a search.
		if (args.searchPopulation !== undefined) {
			qb = qb.where("c.status", "is distinct from", "closed");
		}
		if (outsideRestore !== undefined) {
			const holds = outsideRestore.holds("c");
			qb = qb.where(sql<boolean>`not ${holds}`);
		}
		// Same HOLD exclusion `query` applies — a count must agree with
		// the row list its caller pairs it with.
		if (args.includeHeld !== true) {
			qb = qb.where(({ not, exists, selectFrom }) =>
				not(
					exists(
						selectFrom("parked_case_values as held")
							.select("held.id")
							.whereRef("held.case_id", "=", "c.case_id")
							.where("held.dismissed_at", "is", null),
					),
				),
			);
		}
		const parentScope = this.selectedParentCasesPredicate(
			args.appId,
			args.parentCases,
		);
		if (parentScope !== undefined) {
			qb = qb.where(parentScope);
		}

		if (args.predicate !== undefined) {
			qb = qb.where(compileListFilter(args.predicate, ctx));
		}
		if (args.automationCriteria !== undefined) {
			const group = args.automationCriteria;
			qb = qb.where((whereEb) => {
				const clauses = [
					...group.dates.map(automationDateCriterionClause),
					...group.comparisons.map((criterion) => {
						const comparisonForAlias = (alias: string) => {
							const scalar = RESERVED_SCALAR_COLUMN_BY_PROPERTY.get(
								criterion.property,
							);
							if (scalar === undefined) {
								// HQ compares each resolved Python value directly with the
								// form's string criterion. `->>` alone would stringify JSON
								// numbers and booleans and create matches HQ cannot make.
								const storedJson = sql<unknown | null>`${sql.ref(
									`${alias}.properties`,
								)} -> ${criterion.property}`;
								const storedText = sql<string | null>`${sql.ref(
									`${alias}.properties`,
								)} ->> ${criterion.property}`;
								return criterion.equal
									? sql<boolean>`jsonb_typeof(${storedJson}) = 'string' and ${storedText} = ${criterion.value}`
									: sql<boolean>`(jsonb_typeof(${storedJson}) is distinct from 'string' or ${storedText} <> ${criterion.value})`;
							}
							const storedText = sql<
								string | null
							>`${sql.ref(`${alias}.${scalar.column}`)}::text`;
							return criterion.equal
								? sql<boolean>`${storedText} = ${criterion.value}`
								: sql<boolean>`(${storedText} is null or ${storedText} <> ${criterion.value})`;
						};
						if (criterion.scope === "case") {
							return comparisonForAlias("c");
						}
						const relatedComparison = comparisonForAlias(
							"automation_comparison_related",
						);
						return sql<boolean>`exists (
							select 1
							from case_indices as automation_comparison_index
							join cases as automation_comparison_related
								on automation_comparison_related.case_id = automation_comparison_index.ancestor_id
								and automation_comparison_related.app_id = c.app_id
								and automation_comparison_related.project_id = c.project_id
							where automation_comparison_index.case_id = c.case_id
								and ${automationRelationIndexFilter({
									scope: criterion.scope,
									caseAlias: "c",
									indexAlias: "automation_comparison_index",
									firstHostAlias: "automation_comparison_first_host",
								})}
								and automation_comparison_index.depth = 1
								and ${relatedComparison}
						)`;
					}),
					...group.regexes.map((criterion) => {
						const scalar = RESERVED_SCALAR_COLUMN_BY_PROPERTY.get(
							criterion.property,
						);
						if (scalar !== undefined && !scalar.blankable) {
							return sql<boolean>`false`;
						}
						const matches =
							scalar === undefined
								? sql<boolean>`jsonb_typeof(c.properties -> ${criterion.property}) = 'string'
									and ((c.properties ->> ${criterion.property}) collate "C") ~ ${postgresAutomationRegex(criterion.pattern)}`
								: sql<boolean>`${sql.ref(`c.${scalar.column}`)} is not null
									and ((${sql.ref(`c.${scalar.column}`)}) collate "C") ~ ${postgresAutomationRegex(criterion.pattern)}`;
						return (
							// HQ's REGEX uses Python `re.match`, anchored at the
							// beginning, and only tests actual strings. The lowering adds
							// that anchor and preserves Python's newline semantics.
							matches
						);
					}),
					...group.blankness.map((criterion) => {
						const scalar = RESERVED_SCALAR_COLUMN_BY_PROPERTY.get(
							criterion.property,
						);
						if (criterion.scope !== "case") {
							const relatedHasPropertyValue =
								scalar === undefined
									? automationStringHasValue(
											sql<
												string | null
											>`automation_related.properties ->> ${criterion.property}`,
										)
									: scalar.blankable
										? automationStringHasValue(
												sql<
													string | null
												>`${sql.ref(`automation_related.${scalar.column}`)}`,
											)
										: sql<boolean>`${sql.ref(`automation_related.${scalar.column}`)} is not null`;
							const relatedHasValue = sql<boolean>`exists (
								select 1
								from case_indices as automation_related_index
								join cases as automation_related
									on automation_related.case_id = automation_related_index.ancestor_id
									and automation_related.app_id = c.app_id
									and automation_related.project_id = c.project_id
								where automation_related_index.case_id = c.case_id
									and ${automationRelationIndexFilter({
										scope: criterion.scope,
										caseAlias: "c",
										indexAlias: "automation_related_index",
										firstHostAlias: "automation_blankness_first_host",
									})}
									and automation_related_index.depth = 1
									and ${relatedHasPropertyValue}
							)`;
							return criterion.hasValue
								? relatedHasValue
								: sql<boolean>`not (${relatedHasValue})`;
						}
						const hasValue =
							scalar === undefined
								? automationStringHasValue(
										sql<string | null>`c.properties ->> ${criterion.property}`,
									)
								: scalar.blankable
									? automationStringHasValue(
											sql<string | null>`${sql.ref(`c.${scalar.column}`)}`,
										)
									: sql<boolean>`${sql.ref(`c.${scalar.column}`)} is not null`;
						return criterion.hasValue
							? hasValue
							: sql<boolean>`not (${hasValue})`;
					}),
					...group.closedParents.map(
						(criterion) => sql<boolean>`exists (
							select 1
							from case_indices as automation_parent_index
							join cases as automation_parent
								on automation_parent.case_id = automation_parent_index.ancestor_id
								and automation_parent.app_id = c.app_id
								and automation_parent.project_id = c.project_id
							where automation_parent_index.case_id = c.case_id
								and automation_parent_index.identifier = ${criterion.identifier}
								and automation_parent_index.relationship = ${criterion.relationship}
								and automation_parent_index.depth = 1
								and automation_parent.closed_on is not null
						)`,
					),
					...group.locationOwnerSets.map((ownerIds) =>
						ownerIds.length === 0
							? sql<boolean>`false`
							: sql<boolean>`c.owner_id = any(${sql.val(ownerIds)}::text[])`,
					),
				];
				if (clauses.length === 0) {
					// Python's all([]) is true and any([]) is false. Preserve that
					// identity explicitly rather than relying on a query-builder
					// empty-expression convention or dropping the group entirely.
					return group.operator === "all"
						? sql<boolean>`true`
						: sql<boolean>`false`;
				}
				return group.operator === "all"
					? whereEb.and(clauses)
					: whereEb.or(clauses);
			});
		}

		// `executeTakeFirstOrThrow` is appropriate here — Postgres'
		// `count` aggregate always returns exactly one row even on
		// empty input. A `undefined` from the executor would indicate
		// a structural pg-driver violation rather than a runtime
		// branch the caller can recover from.
		const row = await qb.executeTakeFirstOrThrow();
		const ambiguityCount = Number(row.ambiguous_host_case_count);
		if (readsHost && ambiguityCount > 0) {
			throw new AutomationHostAmbiguityError(ambiguityCount);
		}
		return Number(row.total);
	}

	async insert(args: {
		appId: string;
		row: CaseInsert;
		/** A record supplied from an external history proves only its current links. */
		origin?: "existing-record";
		parentRelationship?: CaseIndicesTable["relationship"];
		parentIdentifier?: string;
	}): Promise<{ caseId: string }> {
		// One transaction across cases + case_indices so a derived
		// edge insert can't observe a partial cases-row commit.
		// Validation runs INSIDE it — the schema `FOR SHARE` must hold
		// until the row commits (the write-vs-sync contract on
		// `getValidator`) — and AFTER the advisory block, keeping the
		// uniform advisory → schema → rows lock order.
		return await this.dataTransaction(async (trx) => {
			await this.authorizeMutation(trx, args.appId);
			await this.lockRelationshipWrites(trx, args.appId);
			const caseId = await this.insertRowInTransaction(trx, {
				appId: args.appId,
				row: args.row,
				...(args.origin === undefined ? {} : { origin: args.origin }),
				...(args.parentRelationship === undefined
					? {}
					: { parentRelationship: args.parentRelationship }),
				...(args.parentIdentifier === undefined
					? {}
					: { parentIdentifier: args.parentIdentifier }),
			});
			return { caseId };
		});
	}

	/**
	 * Single-row insert core shared by `insert` and the submission
	 * envelope: validate, stamp, write the row, derive the parent edge.
	 * Runs on the caller's transaction under the standard lock order.
	 *
	 * `caseId` overrides the column default for callers whose identity
	 * is minted/derived up front (the envelope's create allocations);
	 * `ownerId` overrides the bound owner for an operation's evaluated
	 * owner expression. Ordinary callers omit both.
	 *
	 * `caseIdTaken` makes the insert itself decide whether `caseId` is free:
	 * the row goes in `ON CONFLICT (case_id) DO NOTHING`, and when another
	 * row (in any tenant, committed or committing concurrently) already holds
	 * the id, nothing is written and `caseIdTaken` throws the caller's typed
	 * refusal inside the same transaction.
	 */
	private async insertRowInTransaction(
		trx: Transaction<Database>,
		args: {
			appId: string;
			row: CaseInsert;
			origin?: "existing-record";
			caseId?: string;
			ownerId?: string;
			workerProfileOriginId?: string;
			allowEmptyName?: true;
			keepNameText?: true;
			submittedScalars?: true;
			attribution?: SubmittedCaseAttribution;
			parentRelationship?: CaseIndicesTable["relationship"];
			parentIdentifier?: string;
			caseIdTaken?: () => never;
			neutralTextProperties?: ReadonlySet<string>;
		},
		copiedCaseLeaves?: ReadonlySet<string>,
	): Promise<string> {
		const propertiesObject = parseJsonbInput(args.row.properties);
		await this.validateProperties({
			appId: args.appId,
			caseType: args.row.case_type,
			properties: propertiesObject,
			copiedCaseLeaves,
			neutralTextProperties: args.neutralTextProperties,
			executor: trx,
		});
		let parentTargetType: string | undefined;
		if (
			args.row.parent_case_id !== null &&
			args.row.parent_case_id !== undefined
		) {
			parentTargetType = await this.requireParentCaseType(trx, {
				appId: args.appId,
				parentCaseId: args.row.parent_case_id,
			});
		}

		// `properties` re-stringifies because the `cases` table's JSONB
		// insert side is a JSON string for pg's JSONB cast. The
		// caller may pass either string or `JsonObject`; both converge
		// through `parseJsonbInput` and stringify back to wire form
		// here. Without this, a `JsonObject` caller silently writes
		// `[object Object]` (pg's parameter binder calls `String(value)`
		// on non-string inputs to a text-cast slot).
		const insertRow: InsertObject<Database, "cases"> = {
			...args.row,
			...(args.submittedScalars && {
				case_type: receivedCaseDatetimeText(args.row.case_type),
			}),
			index_history_complete: args.origin !== "existing-record",
			cleared_index_identifiers: [],
			case_name: args.keepNameText
				? args.row.case_name
				: normalizedCaseScalar(
						"case_name",
						args.row.case_name,
						args.allowEmptyName ? "allow" : "reject",
					),
			...(args.row.external_id === null || args.row.external_id === undefined
				? { external_id: null }
				: {
						external_id: args.submittedScalars
							? args.row.external_id
							: normalizedCaseScalar(
									"external_id",
									args.row.external_id,
									"allow",
								),
					}),
			...(args.row.location_id === null || args.row.location_id === undefined
				? { location_id: null }
				: {
						location_id: args.submittedScalars
							? args.row.location_id
							: normalizedCaseScalar(
									"location_id",
									args.row.location_id,
									"allow",
								),
					}),
			...(args.caseId === undefined ? {} : { case_id: args.caseId }),
			app_id: args.appId,
			project_id: this.requireProjectId(),
			owner_id: args.ownerId ?? this.requireOwnerId(),
			...(args.workerProfileOriginId && {
				worker_profile_origin_id: args.workerProfileOriginId,
			}),
			modified_by: args.attribution?.worker ?? this.requireOwnerId(),
			...(args.submittedScalars && {
				opened_by: args.attribution?.worker ?? this.requireOwnerId(),
			}),
			...creationStamps(args.row),
			...(args.attribution?.at !== undefined && {
				opened_on: args.row.opened_on ?? args.attribution.at,
				modified_on: args.attribution.at,
			}),
			parent_case_id: parentColumn(
				args.row.parent_case_id,
				args.parentIdentifier,
			),
			properties: JSON.stringify(propertiesObject),
		};
		const plain = trx.insertInto("cases").values(insertRow);
		const insert =
			args.caseIdTaken === undefined
				? plain
				: plain.onConflict((conflict) =>
						conflict.column("case_id").doNothing(),
					);
		const inserted = await insert.returning("case_id").executeTakeFirst();
		if (inserted === undefined) {
			args.caseIdTaken?.();
			throw new Error(
				"A case insert wrote no row, yet only an insert that refuses a taken id may skip.",
			);
		}
		const caseId = inserted.case_id;

		// Direct-edge derivation: depth=1 edges only; recursive
		// walks compose at read time via `compileRelationPath`.
		// A direct insert defaults to an ordinary child under `parent`. The
		// running-app submission path supplies the committed case type's
		// relationship so extension hosts survive the same way the emitted case
		// block does, and a caller that knows the app names the index the
		// app's forms read the parent through.
		if (
			args.row.parent_case_id !== null &&
			args.row.parent_case_id !== undefined
		) {
			if (parentTargetType === undefined) {
				throw new Error(
					"Parent case type was not captured before edge insert.",
				);
			}
			await trx
				.insertInto("case_indices")
				.values({
					case_id: caseId,
					ancestor_id: args.row.parent_case_id,
					target_case_type: parentTargetType,
					identifier: args.parentIdentifier ?? "parent",
					relationship: args.parentRelationship ?? "child",
					depth: 1,
				})
				.execute();
		}

		return caseId;
	}

	async applySubmission(
		args: ApplySubmissionArgs,
	): Promise<SubmissionEnvelopeResult> {
		// One transaction for the WHOLE submission — every case change of
		// the form's operation program, its own case first, lands together
		// or not at all. Every envelope first adjudicates and claims its durable
		// entry receipt, even with no attachments. Standard lock order:
		// authorize → entry receipt → pure plan → relationship advisory → schema locks in
		// sorted order for every case type the
		// submission names up front (a followup/close bound case's type
		// is discovered inside the update core, which acquires its own
		// schema lock — the same pattern `update` uses).
		return await this.dataTransaction(async (trx) => {
			const authorization = await this.authorizeMutation(trx, args.appId);
			const replay = await prepareSubmissionReceipt(trx, {
				appId: args.appId,
				projectId: this.requireProjectId(),
				actorUserId: this.requireActorUserId(),
				receipt: args.submissionReceipt,
				...(args.captureIntent === undefined
					? {}
					: { captureIntent: args.captureIntent }),
				...(authorization === undefined
					? {}
					: {
							authorizedAppMutationSeq: authorization.appMutationSeq,
						}),
			});
			if (replay !== undefined) return replay;
			const activities =
				args.connect === undefined
					? undefined
					: submittedActivityFacts(args.connect);
			if (activities && "issue" in activities)
				throw new CaptureSubmissionRejectedError(activities.issue);
			const prepared = prepareSubmissionEnvelope(args, this.appTestNamespace);
			if (prepared.flatClose)
				await this.checkFlatCloseSelection(trx, prepared.flatClose);
			await this.lockRelationshipWrites(trx, args.appId);
			if (args.recordSelection) {
				const { audience, id, revision } = args.recordSelection;
				const ordinary = args.ordinary;
				if (
					(ordinary.kind !== "followup" && ordinary.kind !== "close") ||
					(ordinary.selection.kind !== "multiple" && !audience.endpoint) ||
					audience.app !== args.appId ||
					audience.project !== this.requireProjectId() ||
					audience.actor !== this.requireActorUserId() ||
					audience.worker !== this.ownerId
				)
					throw new CaptureSubmissionRejectedError(
						"Reopen the form with its saved case choices.",
					);
				const selected = await readSealedPreviewSelection(
					trx,
					audience,
					id,
					revision,
					audience.endpoint
						? CASE_SELECTION_MAXIMUM
						: ordinary.selection.maximum,
				);
				if (
					!selected ||
					selected.records.length !== ordinary.caseIds.length ||
					selected.records.some(
						({ caseId }, index) => caseId !== ordinary.caseIds[index],
					)
				)
					throw new CaptureSubmissionRejectedError(
						"The case selection changed. Open the case list again to choose cases.",
					);
				const parentConstraint = this.selectedParentCasesPredicate(
					args.appId,
					selected.parents ?? undefined,
				);
				if (parentConstraint) {
					const selectedIds = [...new Set(ordinary.caseIds)];
					const matching = await trx
						.selectFrom("cases as c")
						.select((eb) => eb.fn.countAll<string>().as("total"))
						.where("c.app_id", "=", args.appId)
						.where("c.project_id", "=", audience.project)
						.where(sql<boolean>`c.case_id = ANY(${selectedIds}::text[])`)
						.where(parentConstraint)
						.executeTakeFirstOrThrow();
					if (Number(matching.total) !== selectedIds.length)
						throw new CaptureSubmissionRejectedError(
							"A case moved out of the selected list. Open the list again to choose cases.",
						);
				}
			}

			const flatCloseCaseType = prepared.flatClose?.caseType;
			if (flatCloseCaseType !== undefined)
				await this.lockFlatCloseCaseType(trx, args.appId, flatCloseCaseType);
			else await this.lockSubmissionSchemas(trx, args);
			const {
				deviceExternalIds,
				devicePropertySpellings,
				deviceOwners,
				deviceCaseIdLeaves,
				deviceTimes,
				deviceWrites,
				deviceUnchangedTimes,
				receivedDevicePatch,
				...effects
			} = await executeSubmissionEnvelope(
				trx,
				this.submissionEnvelopeHost(flatCloseCaseType),
				args,
				prepared,
			);
			const openingReads =
				args.operations?.openingReads ?? args.selectionOpening;
			const opening = openingReads?.cases;
			const blankEndpointIds = new Set(openingReads?.androidEndpointBlankCases);
			const unchanged = new Set(effects.primaryCaseIds);
			for (const effect of effects.operations)
				if (effect.childlessBlock || effect.executed)
					unchanged.add(effect.caseId);
			for (const id of deviceTimes.keys()) unchanged.delete(id);
			// Core assigns the submitted block's time on-device. The persisted
			// row can keep a later time that HQ already knew.
			const submittedOn =
				deviceTimes.size === 0
					? undefined
					: (
							await trx
								.selectNoFrom(sql<Date>`now()`.as("submitted_on"))
								.executeTakeFirstOrThrow()
						).submitted_on;
			// A childless block leaves Core alone. An empty update advances the
			// clock of that same device row, preserving the rest of the opening.
			const fromOpening: CaseRow[] = [];
			const openedWrittenRows = new Map<string, CaseRow>();
			for (const row of opening?.rows ?? []) {
				const id = row.case_id;
				if (unchanged.has(id)) fromOpening.push(row);
				else if (deviceWrites.has(id)) openedWrittenRows.set(id, row);
				else if (deviceTimes.has(id)) {
					const modifiedOn = deviceTime(
						deviceTimes.get(id)?.modifiedAt,
						submittedOn,
					);
					fromOpening.push({
						...row,
						modified_on: modifiedOn ?? row.modified_on,
						...(modifiedOn !== undefined && {
							deviceLocalModifiedOn: true as const,
						}),
					});
				}
			}
			const keptIds = new Set(fromOpening.map((row) => row.case_id));
			const unchangedIds = fromOpening.flatMap(({ case_id }) =>
				unchanged.has(case_id) ? [case_id] : [],
			);
			const affectedCaseIds = [
				...effects.primaryCaseIds,
				...effects.createdChildren.map((child) => child.caseId),
				...deviceTimes.keys(),
				...deviceUnchangedTimes.keys(),
			].filter((id) => !keptIds.has(id) && !blankEndpointIds.has(id));
			const locallyOpenedIds = new Set(
				[...deviceWrites].flatMap(([id, change]) =>
					!openedWrittenRows.has(id) &&
					(change.created === "fresh" ||
						(change.created === "existing" && opening !== undefined))
						? [id]
						: [],
				),
			);
			const restored = await this.readCaseDatabasePatchInTransaction(trx, {
				appId: args.appId,
				projectId: this.requireProjectId(),
				caseIds: affectedCaseIds,
				...(prepared.flatClose && { boundedFlatClose: true }),
			});
			const storedPatch = devicePatch(
				restored,
				deviceExternalIds,
				devicePropertySpellings,
				deviceOwners,
				openedWrittenRows,
				deviceWrites,
				deviceCaseIdLeaves,
				deviceTimes,
				locallyOpenedIds,
				submittedOn,
				deviceUnchangedTimes,
			);
			const caseDatabasePatch = projectDeviceWrites(
				storedPatch,
				openedWrittenRows,
				opening?.indices ?? [],
				deviceWrites,
				opening === undefined ? undefined : this.requireOwnerId(),
			);
			const base =
				fromOpening.length === 0 && openedWrittenRows.size === 0
					? caseDatabasePatch
					: {
							...caseDatabasePatch,
							rows: [...caseDatabasePatch.rows, ...fromOpening],
							indices: [
								...caseDatabasePatch.indices,
								...(opening?.indices ?? []).filter((edge) =>
									keptIds.has(edge.case_id),
								),
							],
							propertyTypes: {
								...Object.fromEntries(
									[...fromOpening, ...openedWrittenRows.values()].flatMap(
										({ case_type: type }) => {
											const properties = ownRecordValue(
												opening?.propertyTypes,
												type,
											);
											return properties === undefined
												? []
												: [[type, properties]];
										},
									),
								),
								...caseDatabasePatch.propertyTypes,
							},
						};
			const combined =
				receivedDevicePatch === undefined
					? base
					: applyReceivedCaseDevicePatch(base, opening, receivedDevicePatch);
			for (const row of caseDatabasePatch.rows)
				if (deviceUnchangedTimes.has(row.case_id))
					unchangedIds.push(row.case_id);
			const unchangedDeviceIds = [
				...new Set([
					...unchangedIds,
					...(receivedDevicePatch?.unchanged ?? []),
				]),
			];
			const patch: DeviceCaseDatabase =
				unchangedDeviceIds.length === 0
					? combined
					: {
							...combined,
							unchangedCaseIds:
								unchangedDeviceIds.length === combined.rows.length
									? "all"
									: unchangedDeviceIds,
						};
			// The bounded budget limits selected case data. An all-unchanged
			// marker is fixed receipt metadata, even for a large selection.
			if (prepared.flatClose) assertFlatCloseCaseBytes(combined);
			const guards = args.submissionReceipt.linkGuardTypes;
			const linkGuardTypes = guards && new Map(guards);
			if (linkGuardTypes) {
				const supplied = new Set([
					...(args.submissionReceipt.openingSelections ?? []),
					...effects.primaryCaseIds,
					...effects.operations.flatMap((effect) =>
						effect.iteration === 0 && effect.selection === 0 && effect.executed
							? [effect.caseId]
							: [],
					),
				]);
				for (const id of patch.unsyncedReceivedCaseIds ?? [])
					linkGuardTypes.delete(id);
				for (const row of patch.rows)
					if (supplied.has(row.case_id))
						linkGuardTypes.set(row.case_id, row.case_type);
			}
			const result: SubmissionEnvelopeResult = {
				...effects,
				...(args.submissionLocation !== undefined && {
					submissionLocation: args.submissionLocation,
				}),
				...(activities ? { activities: activities.facts } : {}),
				blueprintDigest: args.submissionReceipt.blueprintDigest,
				...(args.recordSelection && {
					recordSelection: {
						id: args.recordSelection.id,
						revision: args.recordSelection.revision,
					},
				}),
				...(args.submissionReceipt.openingModuleUuid && {
					openingModuleUuid: args.submissionReceipt.openingModuleUuid,
				}),
				...(args.submissionReceipt.registrationHost && {
					registrationHost: args.submissionReceipt.registrationHost,
				}),
				...(args.operations?.suppliedCaseIds?.size && {
					suppliedCaseIds: [...args.operations.suppliedCaseIds],
				}),
				...(args.submissionReceipt.openingCarryScope && {
					openingCarryScope: args.submissionReceipt.openingCarryScope,
				}),
				...(args.submissionReceipt.previousChoicesDigest && {
					previousChoicesDigest: args.submissionReceipt.previousChoicesDigest,
				}),
				...(args.submissionReceipt.openingSelections?.length && {
					openingSelections: args.submissionReceipt.openingSelections,
				}),
				...(linkGuardTypes && { linkGuardTypes: [...linkGuardTypes] }),
				caseDatabasePatch: {
					...patch,
					rows: markUnrestoredCaseRows(patch, restored),
				},
			};
			if (args.webActivity !== undefined)
				await recordWebFormActivity(
					trx,
					{
						appId: args.appId,
						projectId: this.requireProjectId(),
						actorId: this.requireActorUserId(),
						workerId: this.requireOwnerId(),
					},
					args.submissionReceipt.entryKey,
					args.webActivity,
					"submitted",
				);
			return completeSubmissionReceipt(trx, {
				appId: args.appId,
				projectId: this.requireProjectId(),
				actorUserId: this.requireActorUserId(),
				receipt: args.submissionReceipt,
				result,
			});
		});
	}

	/** Dynamic destinations can need a first schema. Take the lifecycle advisory
	 * locks before any schema row locks, then lock the union of read and write
	 * types in the same order as schema maintenance. */
	private async lockSubmissionSchemas(
		trx: Transaction<Database>,
		args: ApplySubmissionArgs,
	) {
		const program = args.operations;
		const required = new Set(submissionCaseTypes(args));
		// The expression can reach any declared type. Lock active candidates in
		// lifecycle order, but require a schema only if the submission uses it.
		const computedCandidates = program?.operations.some(
			({ operation }) =>
				(operation.action === "create" &&
					operation.typeExpression !== undefined) ||
				operation.retypeExpression !== undefined,
		)
			? [...program.caseTypeSchemas.keys()].filter(
					(type) => !RESERVED_CASE_OPERATION_TYPES.has(type),
				)
			: [];
		const paths =
			program?.operations.flatMap(({ operation }) =>
				(operation.writes ?? []).flatMap((write) =>
					write.fromLinkedRecord && write.via ? [write.via] : [],
				),
			) ?? [];
		if (
			(!paths.length || !program?.openingReads) &&
			computedCandidates.length === 0
		) {
			await this.lockValidators(trx, args.appId, required);
			return;
		}
		const destinations = new Set<string>();
		if (program?.openingReads) {
			const origins = new Set([
				...(program.sessionCaseIds ?? []),
				...(program.entryDatums?.values() ?? []),
			]);
			for (const origin of origins) {
				for (const via of paths) {
					const signed = openingLinkedRoute(
						program.openingReads,
						args.appId,
						origin,
						via,
					);
					if (signed.destination)
						destinations.add(signed.destination.case_type);
				}
			}
		}
		for (const type of [...destinations].sort())
			await sql`SELECT pg_advisory_xact_lock(hashtextextended(${caseSchemaIndexLockScope(args.appId, type)},0))`.execute(
				trx,
			);
		for (const type of [
			...new Set([...required, ...destinations, ...computedCandidates]),
		].sort()) {
			if (required.has(type)) {
				await this.getValidator(args.appId, type, trx);
			} else {
				await trx
					.selectFrom("case_type_schemas")
					.select("case_type")
					.where("app_id", "=", args.appId)
					.where("case_type", "=", type)
					.forUpdate()
					.execute();
			}
		}
	}

	/** Establish a property only after the executor has verified a signed link.
	 * The relationship and destination schema locks live to the end of the submission. */
	private async linkedPropertyType(
		trx: Transaction<Database>,
		write: LinkedPropertyWrite,
		effect: "lookup" | "save",
	): Promise<CasePropertyDataType> {
		const { appId, caseType, property, answerType, catalog } = write;
		if (!isCaseWritePropertyName(property))
			throw new CaptureSubmissionRejectedError(
				"The linked record's property cannot receive answers from this form.",
			);
		const row = await trx
			.selectFrom("case_type_schemas")
			.select(["schema", "is_active", "linked_properties"])
			.where("app_id", "=", appId)
			.where("case_type", "=", caseType)
			.forUpdate()
			.executeTakeFirst();
		if ((row && !row.is_active) || (!row && catalog))
			throw new SchemaNotSyncedError(appId, caseType);
		const decoded = row && decodeStoredCaseSchema(appId, caseType, row.schema);
		const existing = decoded?.dataTypes.get(property);
		const declared = catalog?.properties.find(
			(entry) => entry.name === property,
		);
		if (
			declared
				? (declared.data_type ?? "text") !== existing
				: existing && !row?.linked_properties.includes(property)
		)
			throw new SchemaNotSyncedError(appId, caseType);
		if (existing) {
			if (
				!isWriteAssignable(answerType, existing, false) &&
				!(write.keepsSubmittedText && acceptsRetainedCaseText(existing))
			)
				throw new CaptureSubmissionRejectedError(
					"The linked record's property takes a different kind of answer.",
				);

			return existing;
		}
		if (effect === "lookup") return answerType;
		const validate = castConformance(answerType);
		const candidates = trx
			.selectFrom("cases")
			.select([
				"case_id",
				sql<unknown>`properties -> ${property}::text`.as("value"),
			])
			.where("app_id", "=", appId)
			.where("project_id", "=", this.requireProjectId())
			.where("case_type", "=", caseType)
			.where(sql<boolean>`properties ? ${property}`)
			.orderBy("case_id")
			.limit(128);
		let after: string | undefined;
		for (;;) {
			const batch = await (after === undefined
				? candidates
				: candidates.where("case_id", ">", after)
			).execute();
			if (batch.some(({ value }) => !validate(value)))
				throw new CaptureSubmissionRejectedError(
					"The linked property already holds a value of a different kind.",
				);
			if (batch.length < 128) break;
			after = batch[batch.length - 1].case_id;
		}
		const schema =
			decoded?.schema ??
			caseTypeToJsonSchema({ name: caseType, properties: [] });
		schema.properties[property] = schemaForDataType(answerType);
		const values = {
			schema: JSON.stringify(schema),
			linked_properties: [...(row?.linked_properties ?? []), property],
		};
		await trx
			.insertInto("case_type_schemas")
			.values({
				app_id: appId,
				case_type: caseType,
				linked_only: true,
				...values,
			})
			.onConflict((oc) =>
				oc.columns(["app_id", "case_type"]).doUpdateSet(values),
			)
			.execute();
		return answerType;
	}

	/** The narrow store internals the envelope executor borrows — see
	 * `SubmissionEnvelopeHost`. */
	private submissionEnvelopeHost(
		lockedFlatCloseCaseType?: string,
	): SubmissionEnvelopeHost {
		return {
			projectId: this.requireProjectId(),
			// The WORKER, not the member: a submission's `acting-user` and its
			// create-time owner are what a device would record, and on a device
			// that is whoever is logged in.
			actingUserId: this.requireOwnerId(),
			readPropertyTypes: (trx, appId, caseTypes) =>
				this.readCaseDatabasePropertyTypes(trx, appId, caseTypes),
			linkedPropertyType: (trx, write, effect) =>
				this.linkedPropertyType(trx, write, effect),
			validateProperties: (trx, a, copiedCaseLeaves) =>
				this.validateProperties({
					appId: a.appId,
					caseType: a.caseType,
					properties: a.properties,
					writtenProperties: a.writtenProperties,
					neutralTextProperties: a.neutralTextProperties,
					copiedCaseLeaves,
					executor: trx,
				}),
			insertCase: (trx, a, copiedCaseLeaves) =>
				this.insertRowInTransaction(
					trx,
					{
						appId: a.appId,
						row: {
							case_type: a.seed.caseType,
							case_name: a.seed.caseName,
							external_id: a.seed.externalId ?? null,
							location_id: a.seed.locationId ?? null,
							...(a.seed.openedOn !== undefined && {
								opened_on: a.seed.openedOn,
							}),
							status: "open",
							properties: a.seed.properties,
							...(a.seed.parentCaseId === undefined
								? {}
								: { parent_case_id: a.seed.parentCaseId }),
						},
						...(a.caseId === undefined ? {} : { caseId: a.caseId }),
						...(a.ownerId === undefined ? {} : { ownerId: a.ownerId }),
						...(a.allowEmptyName && { allowEmptyName: true as const }),
						...(a.keepNameText && { keepNameText: true as const }),
						submittedScalars: true,
						attribution: a.attribution,
						...(a.neutralTextProperties !== undefined && {
							neutralTextProperties: a.neutralTextProperties,
						}),
						...(a.seed.parentRelationship === undefined
							? {}
							: { parentRelationship: a.seed.parentRelationship }),
						...(a.caseIdTaken === undefined
							? {}
							: { caseIdTaken: a.caseIdTaken }),
					},
					copiedCaseLeaves,
				),
			updateCase: (trx, a, copiedCaseLeaves) =>
				this.updateInTransaction(trx, a, copiedCaseLeaves, true),
			checkFlatCloseSelection: (trx, a) => this.checkFlatCloseSelection(trx, a),
			closeCase: (trx, a) =>
				this.closeCaseInTransaction(
					trx,
					a,
					a.neutralCaseType ?? lockedFlatCloseCaseType,
					true,
				),
		};
	}

	/**
	 * Bulk-insert rows + derived `case_indices` edges against the
	 * caller's transaction. Reserved for the bulk callers
	 * (`generateSampleData` / `resetSampleData` /
	 * `insertWithChildren`); per-row latency of N sequential
	 * `insert` calls is perceptible at sample-data scale.
	 *
	 * Shape: hoist the JSON Schema validator out of the per-row loop
	 * (the per-row path pays a `case_type_schemas` SELECT per row
	 * even on cache hit; hoisting is the single biggest latency
	 * win), validate every row against the cached validator, bulk
	 * INSERT into `cases`, bulk INSERT derived edges into
	 * `case_indices`. ~3 round-trips per batch vs N for the per-row
	 * path. All-or-nothing on validation failure — stricter than
	 * per-row `insert` (which commits earlier rows before hitting a
	 * bad one); aligns with every existing bulk caller's contract.
	 *
	 * `case_id` is generated up-front in TS so the parallel
	 * `case_indices` insert can reference each row's id without
	 * depending on `RETURNING` ordering. UUID v7 in TS uses the same
	 * RFC 9562 shape as Postgres's built-in, so B-tree clustering on
	 * the primary-key page is identical to the column-default path.
	 *
	 * Throws `CasePropertiesValidationError` on the first row that
	 * fails validation; the caller's transaction rolls back so no
	 * partial-batch row lands. All rows must share the same
	 * `case_type`.
	 */
	private async insertManyInTransaction(
		trx: Transaction<Database>,
		args: {
			appId: string;
			rows: ReadonlyArray<CaseInsert>;
			parentRelationship?: CaseIndicesTable["relationship"];
			parentIdentifier?: string;
		},
	): Promise<{ caseIds: ReadonlyArray<string> }> {
		if (args.rows.length === 0) {
			return { caseIds: [] };
		}

		// All rows must share one `case_type` so the hoisted-validator
		// optimization holds (one validator-fetch per `(appId,
		// caseType)`). Sample-data generation operates on one case-
		// type per call; `insertWithChildren` chunks at its call site.
		const caseTypes = new Set(args.rows.map((row) => row.case_type));
		if (caseTypes.size !== 1) {
			throw new Error(
				compilerBugMessage({
					where: "case-store.PostgresCaseStore.insertManyInTransaction",
					invariant: `every row in a bulk-insert batch must share the same \`case_type\`; received ${caseTypes.size} distinct types`,
					detail:
						"The hoisted-validator optimization fetches the JSON Schema validator ONCE per `(appId, caseType)` at the top of the transaction. A mixed-type batch would defeat that optimization or quietly validate every row against the wrong schema. The current callers (`generateSampleData`, `resetSampleData`'s regeneration step) always operate on one case-type at a time, so the constraint is structurally satisfied at every call site.\n\nHint: chunk the batch by `case_type` at the call site, or call `insert` per row if mixed-type ordering matters.",
				}),
			);
		}
		const caseType = args.rows[0]?.case_type;
		if (caseType === undefined) {
			throw new Error(
				compilerBugMessage({
					where: "case-store.PostgresCaseStore.insertManyInTransaction",
					invariant:
						"first row's `case_type` is undefined while the input array is non-empty",
					detail:
						"The early-return at the top of the function rejects empty inputs; reaching this throw means an entry in the array was undefined, which would be an upstream lifecycle bug.",
				}),
			);
		}

		// `case_id ?? uuidv7()` lets a caller supply an explicit id
		// while defaulting to the generator. Generated up-front so
		// the parallel `case_indices` insert can reference each row's
		// id without depending on `RETURNING` ordering.
		const caseIds: string[] = args.rows.map((row) => row.case_id ?? uuidv7());

		const validator = await this.getValidator(args.appId, caseType, trx);

		const insertRows: InsertObject<Database, "cases">[] = args.rows.map(
			(row, index) => {
				const propertiesObject = parseJsonbInput(row.properties);
				this.assertValidProperties(validator, {
					appId: args.appId,
					caseType,
					properties: propertiesObject,
				});
				return {
					...row,
					index_history_complete: true,
					cleared_index_identifiers: [],
					case_id: caseIds[index],
					app_id: args.appId,
					project_id: this.requireProjectId(),
					// The WORKER, exactly as the single-row insert stamps it. The
					// two paths must agree: a split here would mean sample data
					// generated while previewing as a persona belonged to the
					// signed-in member while everything else that persona wrote
					// belonged to the persona.
					owner_id: this.requireOwnerId(),
					modified_by: this.requireOwnerId(),
					case_name: normalizedCaseScalar("case_name", row.case_name, "reject"),
					...(row.external_id === null || row.external_id === undefined
						? { external_id: null }
						: {
								external_id: normalizedCaseScalar(
									"external_id",
									row.external_id,
									"allow",
								),
							}),
					...(row.location_id === null || row.location_id === undefined
						? { location_id: null }
						: {
								location_id: normalizedCaseScalar(
									"location_id",
									row.location_id,
									"allow",
								),
							}),
					...creationStamps(row),
					parent_case_id: parentColumn(
						row.parent_case_id,
						args.parentIdentifier,
					),
					properties: JSON.stringify(propertiesObject),
				};
			},
		);

		// Cases first so derived edges' `ancestor_id` references can
		// resolve. No FK constraint declared, so the order is
		// functional rather than structural.
		await trx.insertInto("cases").values(insertRows).execute();

		const parentIds = [
			...new Set(
				args.rows.flatMap((row) =>
					row.parent_case_id === null || row.parent_case_id === undefined
						? []
						: [row.parent_case_id],
				),
			),
		];
		const parentTypes = new Map<string, string>();
		if (parentIds.length > 0) {
			for (const parent of await trx
				.selectFrom("cases as parent")
				.select(["parent.case_id", "parent.case_type"])
				.where("parent.app_id", "=", args.appId)
				.where("parent.project_id", "=", this.requireProjectId())
				.where("parent.case_id", "in", parentIds)
				.execute()) {
				parentTypes.set(parent.case_id, parent.case_type);
			}
			const missing = parentIds.find((id) => !parentTypes.has(id));
			if (missing !== undefined) throw new CaseNotFoundError(missing);
		}

		const indexRows: Insertable<CaseIndicesTable>[] = [];
		for (let i = 0; i < args.rows.length; i++) {
			const row = args.rows[i];
			const caseId = caseIds[i];
			if (row === undefined || caseId === undefined) {
				continue;
			}
			if (row.parent_case_id === null || row.parent_case_id === undefined) {
				continue;
			}
			const targetCaseType = parentTypes.get(row.parent_case_id);
			if (targetCaseType === undefined) {
				throw new CaseNotFoundError(row.parent_case_id);
			}
			indexRows.push({
				case_id: caseId,
				ancestor_id: row.parent_case_id,
				target_case_type: targetCaseType,
				identifier: args.parentIdentifier ?? "parent",
				relationship: args.parentRelationship ?? "child",
				depth: 1,
			});
		}
		if (indexRows.length > 0) {
			await trx.insertInto("case_indices").values(indexRows).execute();
		}

		return { caseIds };
	}

	async update(args: CaseUpdateArgs): Promise<void> {
		if (
			args.patch.parent_case_id !== undefined &&
			args.patch.parent_case_id !== null &&
			args.parentRelationship === undefined
		) {
			throw new TypeError(
				"A non-null parent_case_id update requires parentRelationship.",
			);
		}
		await this.dataTransaction(async (trx) => {
			await this.authorizeMutation(trx, args.appId);
			await this.lockRelationshipWrites(trx, args.appId);
			await this.updateInTransaction(trx, args);
		});
	}

	private workerProfileCases(db: Kysely<Database>, appId: string) {
		return db
			.selectFrom("cases")
			.where("app_id", "=", appId)
			.where("project_id", "=", this.requireProjectId())
			.where("case_type", "=", USERCASE_CASE_TYPE);
	}

	private findWorkerProfileCase(db: Kysely<Database>, appId: string) {
		const workerId = this.requireOwnerId();
		// HQ looks up the profile by external ID. NULL is also the storage
		// left by older Nova materializations, before that key was written.
		return this.workerProfileCases(db, appId)
			.where(({ or, and, eb }) =>
				or([
					eb("external_id", "=", workerId),
					and([
						eb("external_id", "is", null),
						eb(sql<string>`properties->>'hq_user_id'`, "=", workerId),
					]),
				]),
			)
			.selectAll()
			.executeTakeFirst();
	}

	async closeWorkerProfile(appId: string): Promise<void> {
		await this.dataTransaction(async (trx) => {
			await this.authorizeMutation(trx, appId);
			await this.lockRelationshipWrites(trx, appId);
			const existing = await this.findWorkerProfileCase(trx, appId);
			if (existing)
				await this.closeCaseInTransaction(trx, {
					appId,
					caseId: existing.case_id,
				});
		});
	}

	private async workerRecordInSnapshot(db: Kysely<Database>, appId: string) {
		const workerId = this.requireOwnerId();
		const cases = this.workerProfileCases(db, appId);
		const matching = await cases
			.where(sql<string>`properties->>'hq_user_id'`, "=", workerId)
			.limit(2)
			.selectAll()
			.execute();
		const [first] = matching;
		const hasHistory =
			first !== undefined ||
			(await db
				.selectFrom("cases")
				.where("app_id", "=", appId)
				.where("project_id", "=", this.requireProjectId())
				.where("worker_profile_origin_id", "=", workerId)
				.select("case_id")
				.limit(1)
				.executeTakeFirst()) !== undefined;
		return {
			case:
				matching.length === 1 &&
				first !== undefined &&
				first.owner_id === workerId
					? publicCaseRow(first)
					: undefined,
			hasHistory,
		};
	}

	async readWorkerRecord(appId: string) {
		return this.dataTransaction(
			(db) => this.workerRecordInSnapshot(db, appId),
			true,
		);
	}

	async syncWorkerProfile({
		appId,
		initialCaseId,
		caseName,
		locationId,
		properties,
		ensureOnly,
	}: Parameters<NonNullable<CaseStore["syncWorkerProfile"]>>[0]): ReturnType<
		NonNullable<CaseStore["syncWorkerProfile"]>
	> {
		const workerId = this.requireOwnerId();
		if (properties.hq_user_id !== workerId)
			throw new Error("The worker profile must match the case store's worker.");
		return this.dataTransaction(async (trx) => {
			await this.authorizeMutation(trx, appId);
			await this.lockRelationshipWrites(trx, appId);
			const existing = await this.findWorkerProfileCase(trx, appId);
			if (existing === undefined || ensureOnly) {
				const device = await this.workerRecordInSnapshot(trx, appId);
				if (ensureOnly && (device.hasHistory || existing !== undefined))
					return { created: false, changed: 0, ...device };
				if (existing === undefined) {
					await this.insertRowInTransaction(trx, {
						appId,
						workerProfileOriginId: workerId,
						row: {
							...(device.hasHistory ? {} : { case_id: initialCaseId }),
							case_type: USERCASE_CASE_TYPE,
							case_name: caseName,
							external_id: workerId,
							...(locationId !== undefined && { location_id: locationId }),
							status: "open",
							properties,
						},
					});
					return {
						created: true,
						changed:
							Object.keys(properties).length + Number(locationId !== undefined),
						...(await this.workerRecordInSnapshot(trx, appId)),
					};
				}
			}
			const changed = usercaseChangedFields(existing.properties, properties);
			const renamed = existing.case_name !== caseName;
			const reopened = existing.status === "closed";
			const relocated =
				locationId !== undefined && existing.location_id !== locationId;
			const restoreOwner = existing.owner_id !== workerId;
			if (
				renamed ||
				reopened ||
				relocated ||
				restoreOwner ||
				Object.keys(changed).length > 0
			)
				await this.updateInTransaction(trx, {
					appId,
					caseId: existing.case_id,
					workerProfileSync: true,
					preserveExistingProperties: true,
					patch: {
						...(renamed && { case_name: caseName }),
						...(reopened && { status: "open", closed_on: null }),
						...(relocated && { location_id: locationId }),
						...(Object.keys(changed).length > 0 && { properties: changed }),
					},
				});
			return {
				created: false,
				changed:
					Object.keys(changed).length +
					Number(relocated) +
					Number(restoreOwner) +
					Number(reopened),
				...(await this.workerRecordInSnapshot(trx, appId)),
			};
		});
	}

	/** Validated update core for `update` and atomic parked-value replace. */
	private async updateInTransaction(
		trx: Transaction<Database>,
		args: {
			appId: string;
			caseId: string;
			patch: CaseUpdate;
			attribution?: SubmittedCaseAttribution;
			submittedCaseType?: string;
			parentRelationship?: CaseIndicesTable["relationship"];
			parentIdentifier?: string;
			allowBlankName?: true;
			keepNameText?: true;
			preserveExistingProperties?: boolean;
			workerProfileSync?: true;
			neutralTextProperties?: ReadonlySet<string>;
		},
		copiedCaseLeaves?: ReadonlySet<string>,
		submitted = false,
	): Promise<void> {
		// Discover the immutable type without a row lock, then acquire its schema
		// lock before re-reading the case `FOR UPDATE`. This preserves the global
		// app -> membership -> relationship -> schema -> case-row order while
		// making merge + validation + write atomic against concurrent updates.
		const discovered = await trx
			.selectFrom("cases as c")
			.select("c.case_type")
			.where("c.app_id", "=", args.appId)
			.where("c.case_id", "=", args.caseId)
			.where("c.project_id", "=", this.requireProjectId())
			.executeTakeFirst();
		if (discovered === undefined) throw new CaseNotFoundError(args.caseId);

		const schemaType = submitted
			? (args.submittedCaseType ??
				normalizeCaseScalarTextValue(discovered.case_type))
			: discovered.case_type;
		// A submitted scalar can target a calculated type with no schema.
		// Administrative edits still check any declared schema before writing.
		const validator =
			args.patch.properties !== undefined &&
			args.neutralTextProperties === undefined
				? await this.getValidator(args.appId, schemaType, trx)
				: !submitted
					? await this.getValidator(args.appId, schemaType, trx, true)
					: undefined;
		const existing = await trx
			.selectFrom("cases as c")
			.select([
				"c.case_type",
				"c.parent_case_id",
				"c.properties",
				"c.external_id",
				"c.worker_profile_origin_id",
			])
			.where("c.app_id", "=", args.appId)
			.where("c.case_id", "=", args.caseId)
			.where("c.project_id", "=", this.requireProjectId())
			.forUpdate()
			.executeTakeFirst();
		if (existing === undefined || existing.case_type !== discovered.case_type) {
			throw new CaseNotFoundError(args.caseId);
		}
		const workerId = this.requireOwnerId();
		if (
			args.workerProfileSync &&
			(existing.case_type !== USERCASE_CASE_TYPE ||
				(existing.external_id !== workerId &&
					(existing.external_id !== null ||
						existing.properties.hq_user_id !== workerId)))
		)
			throw new CaseNotFoundError(args.caseId);
		let parentTargetType: string | undefined;
		if (
			args.patch.parent_case_id !== undefined &&
			args.patch.parent_case_id !== null
		) {
			parentTargetType = await this.requireParentCaseType(trx, {
				appId: args.appId,
				parentCaseId: args.patch.parent_case_id,
			});
		}

		let mergedProperties: Record<string, unknown> | undefined;
		let writtenProperties: string[] = [];
		if (args.patch.properties !== undefined) {
			const incoming = parseJsonbInput(args.patch.properties);
			writtenProperties = Object.keys(incoming);
			if (args.neutralTextProperties !== undefined) {
				await this.validateProperties({
					appId: args.appId,
					caseType: schemaType,
					properties: incoming,
					copiedCaseLeaves,
					neutralTextProperties: args.neutralTextProperties,
					executor: trx,
				});
				mergedProperties = { ...existing.properties, ...incoming };
			} else if (validator !== undefined && submitted) {
				// A received form changes only its own leaves. A previous type change can
				// leave older text on a property the current type declares as numeric.
				this.assertValidProperties(validator, {
					appId: args.appId,
					caseType: schemaType,
					properties: incoming,
					copiedCaseLeaves,
				});
				mergedProperties = { ...existing.properties, ...incoming };
			} else if (validator !== undefined) {
				const inherited: Record<string, unknown> = {};
				for (const [key, value] of Object.entries(existing.properties)) {
					if (validator.declared.has(key)) inherited[key] = value;
				}
				mergedProperties = {
					...inherited,
					...incoming,
				};
				this.assertValidProperties(validator, {
					appId: args.appId,
					caseType: schemaType,
					properties: mergedProperties,
					writtenProperties: incoming,
					copiedCaseLeaves,
				});
				if (validator.linkedOnly || args.preserveExistingProperties)
					mergedProperties = { ...existing.properties, ...mergedProperties };
			}
		}

		if (
			submitted &&
			schemaType !== normalizeCaseScalarTextValue(existing.case_type) &&
			mergedProperties !== undefined &&
			writtenProperties.some(
				(key) => typeof mergedProperties?.[key] === "number",
			)
		) {
			const types = await this.readCaseDatabasePropertyTypes(trx, args.appId, [
				schemaType,
				existing.case_type,
			]);
			for (const key of writtenProperties) {
				const value = mergedProperties[key];
				const submittedType = types[schemaType]?.[key];
				if (
					typeof value === "number" &&
					submittedType !== types[existing.case_type]?.[key]
				)
					mergedProperties[key] = restoredCasePropertyText(
						value,
						submittedType,
					);
			}
		}

		const {
			properties: _patchProperties,
			parent_case_id: patchParent,
			...patchRest
		} = args.patch;
		const parentIdentifier = args.parentIdentifier ?? "parent";
		const normalizedPatch = {
			...patchRest,
			// The column is the case's `parent` index alone (`parentColumn`), so
			// a parent assigned under another index leaves it as it stands.
			...(patchParent === undefined || parentIdentifier !== "parent"
				? {}
				: { parent_case_id: patchParent }),
			...(args.patch.case_name === undefined
				? {}
				: {
						case_name: args.keepNameText
							? args.patch.case_name
							: normalizedCaseScalar(
									"case_name",
									args.patch.case_name,
									args.allowBlankName ? "allow" : "reject",
								),
					}),
			...(args.patch.external_id === undefined
				? {}
				: {
						external_id: submitted
							? args.patch.external_id
							: normalizedCaseScalar(
									"external_id",
									args.patch.external_id,
									"allow",
								),
					}),
			...(args.patch.location_id === undefined
				? {}
				: {
						location_id: submitted
							? args.patch.location_id
							: normalizedCaseScalar(
									"location_id",
									args.patch.location_id,
									"allow",
								),
					}),
		};
		await trx
			.updateTable("cases as c")
			.set({
				...(submitted &&
					submittedCaseStamp(this.requireOwnerId(), args.attribution)),
				...normalizedPatch,
				...(args.workerProfileSync && { owner_id: workerId }),
				...(existing.case_type === USERCASE_CASE_TYPE &&
					existing.worker_profile_origin_id === null &&
					typeof existing.properties.hq_user_id === "string" &&
					existing.properties.hq_user_id !== "" && {
						worker_profile_origin_id: existing.properties.hq_user_id,
					}),
				modified_by: args.attribution?.worker ?? workerId,
				...(args.patch.closed_on === null && { closed_by: null }),
				...(!submitted && { modified_on: sql<Date>`now()` }),
				...(mergedProperties !== undefined
					? {
							properties: JSON.stringify(mergedProperties),
							legacy_time_tags: sql<string>`c.legacy_time_tags - ${writtenProperties}::text[]`,
						}
					: {}),
			})
			.where("c.app_id", "=", args.appId)
			.where("c.case_id", "=", args.caseId)
			.where("c.project_id", "=", this.requireProjectId())
			.execute();

		if (args.patch.parent_case_id === null) {
			await replaceCaseIndex(
				trx,
				{ appId: args.appId, projectId: this.requireProjectId() },
				args.caseId,
				parentIdentifier,
				null,
			);
		} else if (args.patch.parent_case_id !== undefined) {
			if (args.parentRelationship === undefined) {
				throw new TypeError(
					"A non-null parent_case_id update requires parentRelationship.",
				);
			}
			if (parentTargetType === undefined) {
				throw new Error(
					"Parent case type was not captured before edge replacement.",
				);
			}
			await replaceCaseIndex(
				trx,
				{ appId: args.appId, projectId: this.requireProjectId() },
				args.caseId,
				parentIdentifier,
				{
					id: args.patch.parent_case_id,
					caseType: parentTargetType,
					relationship: args.parentRelationship,
				},
			);
		}
	}

	async close(args: { appId: string; caseId: string }): Promise<void> {
		await this.db.transaction().execute(async (trx) => {
			await this.authorizeMutation(trx, args.appId);
			await this.lockRelationshipWrites(trx, args.appId);
			await this.closeCaseInTransaction(trx, args);
		});
	}

	/**
	 * Lifecycle-close core shared by `close` and the submission
	 * envelope. Status is NOT caller input: CCHQ's built-in `@status`
	 * is exactly `open` / `closed`, so close owns the canonical
	 * `closed` write alongside the timestamp. `coalesce` preserves an
	 * existing closure timestamp while the second WHERE arm lets a
	 * re-close repair rows written by the old close path (`closed_on`
	 * present but status still `open`). `modified_on` advances only for
	 * a genuinely open row; status-only repair preserves the original
	 * close event's timestamp. Import/reopen flows go through `update`
	 * with both lifecycle fields.
	 */
	private async closeCaseInTransaction(
		trx: Transaction<Database>,
		args: {
			appId: string;
			caseId: string;
			attribution?: SubmittedCaseAttribution;
			targetById?: true;
		},
		lockedFlatCloseCaseType?: string,
		submitted = false,
	): Promise<void> {
		if (
			lockedFlatCloseCaseType === undefined &&
			!(submitted && args.targetById)
		) {
			const discovered = await trx
				.selectFrom("cases as c")
				.select("c.case_type")
				.where("c.app_id", "=", args.appId)
				.where("c.case_id", "=", args.caseId)
				.where("c.project_id", "=", this.requireProjectId())
				.executeTakeFirst();
			if (discovered === undefined) return;
			const schemaType = submitted
				? normalizeCaseScalarTextValue(discovered.case_type)
				: discovered.case_type;
			await this.getValidator(args.appId, schemaType, trx);
		}
		let close = trx
			.updateTable("cases as c")
			.set(
				submitted
					? {
							...submittedCaseStamp(this.requireOwnerId(), args.attribution),
							status: "closed",
							closed_on: args.attribution?.at ?? sql<Date>`now()`,
							closed_by: args.attribution?.worker ?? this.requireOwnerId(),
						}
					: {
							owner_id: sql<
								string | null
							>`case when c.closed_on is null then coalesce(nullif(c.owner_id, ''), ${this.requireOwnerId()}) else c.owner_id end`,
							closed_on: sql<Date>`coalesce(c.closed_on, now())`,
							modified_on: sql<Date>`case when c.closed_on is null then now() else c.modified_on end`,
							modified_by: sql<
								string | null
							>`case when c.closed_on is null then ${this.requireOwnerId()} else c.modified_by end`,
							status: "closed",
						},
			)
			.where("c.app_id", "=", args.appId)
			.where("c.case_id", "=", args.caseId)
			.where("c.project_id", "=", this.requireProjectId());
		// Every fresh form is a new HQ transaction, including another close.
		// A replay returns its receipt without executing this update.
		if (!submitted)
			close = close.where((eb) =>
				eb.or([
					eb("c.closed_on", "is", null),
					eb("c.status", "is distinct from", "closed"),
				]),
			);
		if (lockedFlatCloseCaseType !== undefined) {
			const reading =
				normalizeCaseScalarTextValue(lockedFlatCloseCaseType) ===
				lockedFlatCloseCaseType
					? "casedb"
					: "search";
			close = close.where(
				matchesCaseTypes("c", [lockedFlatCloseCaseType], reading),
			);
		}
		await close.execute();
	}

	async claimCases(args: ClaimCasesArgs): Promise<{
		readonly created: readonly string[];
		readonly alreadyClaimed: readonly string[];
	}> {
		const sealed = args.sealedSearches ?? [];
		const endpointArguments = args.endpointArguments ?? [];
		if (
			args.caseIds.length > 0 ||
			(sealed.length === 0 && endpointArguments.length === 0)
		)
			requireClaimCaseIds(
				args.caseIds,
				this.appTestNamespace && args.fromSearches !== undefined
					? APP_TEST_RECORD_LIMIT
					: undefined,
			);
		const projectId = this.requireProjectId();
		const ownerId = this.requireOwnerId();
		return await this.dataTransaction(async (trx) => {
			const authorization = await this.authorizeMutation(trx, args.appId);
			if (
				args.expectedAppMutationSeq !== undefined &&
				args.expectedAppMutationSeq !== authorization?.appMutationSeq
			) {
				throw new CaseSearchUnavailableError({
					kind: "search-settings-changed",
				});
			}
			await this.lockRelationshipWrites(trx, args.appId);
			const fromSearches: (NonNullable<
				ClaimCasesArgs["fromSearches"]
			>[number] & {
				selectedFromSearch?: ReadonlyMap<string, string>;
			})[] = [...(args.fromSearches ?? [])];
			const requested = new Set(args.caseIds);
			for (const { audience, id, revision } of endpointArguments) {
				if (
					audience.app !== args.appId ||
					audience.project !== projectId ||
					audience.actor !== this.requireActorUserId() ||
					audience.worker !== ownerId
				)
					throw new CaseNotFoundError(id);
				const selected = await readSealedPreviewSelection(
					trx,
					audience,
					id,
					revision,
					CASE_SELECTION_MAXIMUM,
				);
				if (!selected) throw new CaseNotFoundError(id);
				for (const { caseId } of selected.records) requested.add(caseId);
			}
			for (const {
				audience,
				id,
				revision,
				maximum,
				query,
				prerequisite,
			} of sealed) {
				if (
					audience.app !== args.appId ||
					audience.project !== projectId ||
					audience.actor !== this.requireActorUserId() ||
					audience.worker !== ownerId ||
					query.appId !== args.appId ||
					(query.searchPopulation?.request === undefined &&
						!(prerequisite && query.restoreScope))
				) {
					throw new CaseNotFoundError(id);
				}
				const selected = await readSealedPreviewSelection(
					trx,
					audience,
					id,
					revision,
					maximum,
				);
				if (!selected) throw new CaseNotFoundError(id);

				// Keep all selected rows in the membership check. Only rows
				// absent from the restore recorded at selection are claim targets.
				fromSearches.push({
					query,
					...(prerequisite && { prerequisite }),
					caseIds: selected.records.map(({ caseId }) => caseId),
					selectedFromSearch: new Map(
						selected.records.map(({ caseId, caseType }) => [caseId, caseType]),
					),
				});
				if (!prerequisite)
					for (const record of selected.records) {
						if (record.heldOnDevice === false) requested.add(record.caseId);
					}
			}
			const restore = this.buildRestoreScopeFor(
				args.appId,
				args.entryPointRestoreScope,
				trx,
			);
			if (restore && requested.size > 0) {
				const held = await restore.liveRows
					.select("live.case_id")
					.where(sql<boolean>`live.case_id = ANY(${[...requested]}::text[])`)
					.execute();
				for (const row of held) requested.delete(row.case_id);
			}
			const caseIds = [...requested].sort();
			// The claim row's schema lock, before any row lock. A missing row
			// refuses here with `SchemaNotSyncedError`, which a healing store
			// answers by materializing it.
			await this.lockValidators(trx, args.appId, [CASE_CLAIM_CASE_TYPE]);
			// Existence only, open or closed (`cleanup.py::get_first_claims`).
			// Locking each host in case id order is what makes two claims of one
			// host serialize, whatever order their callers named the ids in.
			const hosts = await trx
				.selectFrom("cases as host")
				.select(["host.case_id", "host.case_type", "host.case_name"])
				.where("host.app_id", "=", args.appId)
				.where("host.project_id", "=", projectId)
				.where(sql<boolean>`host.case_id = ANY(${caseIds}::text[])`)
				.orderBy("host.case_id", "asc")
				.forUpdate()
				.execute();
			const hostById = new Map(hosts.map((row) => [row.case_id, row]));
			const missing = caseIds.find((caseId) => !hostById.has(caseId));
			if (missing !== undefined) throw new CaseNotFoundError(missing);

			// Reapply the completed search after the host locks. The server limit
			// and inline datum run before the chosen IDs narrow the read. Neither a
			// supporting row nor a request-only type can become a claim this way.
			if (args.fromSearches !== undefined || sealed.length > 0) {
				const accepted = new Set<string>();
				for (const source of fromSearches) {
					const completed =
						source.query.searchPopulation?.request !== undefined;
					const heldParent =
						source.prerequisite && source.query.restoreScope !== undefined;
					if (
						source.query.appId !== args.appId ||
						!(completed || heldParent) ||
						!source.caseIds.length
					) {
						throw new CaseNotFoundError(caseIds[0]);
					}
					const rows = await this.withCaseSelect(
						source.query,
						({ qb }) =>
							qb
								.clearSelect()
								.select(["c.case_id", "c.case_type"])
								.where(sql<boolean>`c.case_id = ANY(${source.caseIds}::text[])`)
								.execute(),
						trx,
					);
					const found = new Map(
						rows.map((row) => [row.case_id, row.case_type]),
					);
					for (const id of source.caseIds) {
						if (
							!found.has(id) ||
							(source.selectedFromSearch &&
								source.selectedFromSearch.get(id) !== found.get(id)) ||
							(!source.prerequisite &&
								!source.selectedFromSearch &&
								!hostById.has(id))
						)
							throw new CaseNotFoundError(id);
						if (!source.prerequisite) accepted.add(id);
					}
				}
				const refused = caseIds.find((id) => !accepted.has(id));
				if (refused !== undefined) throw new CaseNotFoundError(refused);
			}

			if (caseIds.length === 0) return { created: [], alreadyClaimed: [] };

			// HQ's existing claim: an open claim-type case the worker owns whose
			// extension index targets the host (`get_first_claims`).
			const held = await trx
				.selectFrom("case_indices as claim_edge")
				.innerJoin("cases as claim", (join) =>
					join
						.onRef("claim.case_id", "=", "claim_edge.case_id")
						.on("claim.app_id", "=", args.appId)
						.on("claim.project_id", "=", projectId),
				)
				.select("claim_edge.ancestor_id")
				.where("claim_edge.depth", "=", 1)
				.where("claim_edge.identifier", "=", CASE_CLAIM_HOST_INDEX)
				.where("claim_edge.relationship", "=", "extension")
				.where(sql<boolean>`claim_edge.ancestor_id = ANY(${caseIds}::text[])`)
				.where("claim.case_type", "=", CASE_CLAIM_CASE_TYPE)
				.where("claim.owner_id", "=", ownerId)
				.where("claim.status", "is distinct from", "closed")
				.execute();
			const claimed = new Set(held.map((row) => row.ancestor_id));

			const host = this.submissionEnvelopeHost();
			const created: string[] = [];
			const alreadyClaimed: string[] = [];
			for (const caseId of caseIds) {
				if (claimed.has(caseId)) {
					alreadyClaimed.push(caseId);
					continue;
				}
				const target = hostById.get(caseId);
				if (target === undefined) throw new CaseNotFoundError(caseId);
				// HQ's claim block (`cleanup.py::claim_case`): named after the
				// host, owned by the worker, no properties.
				const claimId = await host.insertCase(trx, {
					appId: args.appId,
					seed: {
						caseType: CASE_CLAIM_CASE_TYPE,
						caseName: target.case_name,
						properties: {},
					},
					ownerId,
				});
				await applyLinkEffect(trx, host, args.appId, claimId, {
					identifier: CASE_CLAIM_HOST_INDEX,
					relationship: "extension",
					targetType: target.case_type,
					targetCaseId: target.case_id,
				});
				created.push(caseId);
			}
			return { created, alreadyClaimed };
		});
	}

	async releaseClaims(args: {
		readonly appId: string;
	}): Promise<{ readonly released: number }> {
		const projectId = this.requireProjectId();
		const ownerId = this.requireOwnerId();
		return await this.dataTransaction(async (trx) => {
			await this.authorizeMutation(trx, args.appId);
			await this.lockRelationshipWrites(trx, args.appId);
			// The claim type's schema lock before any row lock, as `close` takes
			// its case's. Only `claimCases` writes a claim row, and it requires
			// the schema row, so an app without one holds no claim to release.
			const schema = await trx
				.selectFrom("case_type_schemas")
				.select("case_type_schemas.case_type")
				.where("case_type_schemas.app_id", "=", args.appId)
				.where("case_type_schemas.case_type", "=", CASE_CLAIM_CASE_TYPE)
				.where("case_type_schemas.is_active", "=", true)
				.forShare()
				.executeTakeFirst();
			if (schema === undefined) return { released: 0 };
			// `close`'s lifecycle write, over every open claim at once.
			const result = await trx
				.updateTable("cases as c")
				.set({
					owner_id: sql<
						string | null
					>`case when c.closed_on is null then coalesce(nullif(c.owner_id, ''), ${this.requireOwnerId()}) else c.owner_id end`,
					closed_on: sql<Date>`coalesce(c.closed_on, now())`,
					modified_on: sql<Date>`case when c.closed_on is null then now() else c.modified_on end`,
					modified_by: sql<
						string | null
					>`case when c.closed_on is null then ${this.requireOwnerId()} else c.modified_by end`,
					status: "closed",
				})
				.where("c.app_id", "=", args.appId)
				.where("c.project_id", "=", projectId)
				.where("c.case_type", "=", CASE_CLAIM_CASE_TYPE)
				.where("c.owner_id", "=", ownerId)
				.where("c.status", "is distinct from", "closed")
				.executeTakeFirst();
			return { released: Number(result.numUpdatedRows) };
		});
	}

	async countClaims(args: { readonly appId: string }): Promise<number> {
		const row = await this.db
			.selectFrom("cases as c")
			.select((eb) => eb.fn.countAll<string>().as("claims"))
			.where("c.app_id", "=", args.appId)
			.where("c.project_id", "=", this.requireProjectId())
			.where("c.case_type", "=", CASE_CLAIM_CASE_TYPE)
			.where("c.owner_id", "=", this.requireOwnerId())
			.where("c.status", "is distinct from", "closed")
			.executeTakeFirstOrThrow();
		return Number(row.claims);
	}

	async traverse(
		args: Parameters<CaseStore["traverse"]>[0],
	): Promise<CaseRow[]> {
		return this.dataTransaction(
			(db) => this.traverseInSnapshot(db, args),
			true,
		);
	}

	private async traverseInSnapshot(
		base: Kysely<Database>,
		args: Parameters<CaseStore["traverse"]>[0],
	): Promise<CaseRow[]> {
		const db =
			args.deviceCasePatch === undefined
				? base
				: await withSubmittedDeviceCases(
						base,
						args.appId,
						this.requireProjectId(),
						args.deviceCasePatch,
					);
		// Self-paths return the anchor row directly; synthesizing a
		// join-on-self would just duplicate the read.
		if (args.via.kind === "self") {
			const rows = await db
				.selectFrom("cases as c")
				.selectAll("c")
				.where("c.app_id", "=", args.appId)
				.where("c.case_id", "=", args.caseId)
				.where("c.project_id", "=", this.requireProjectId())
				.execute();
			// Strip the bound-tenant key off the `selectAll` rows — the
			// non-self arms below already omit it via explicit projection.
			return this.restoreDecimalMetadata(
				db,
				args.appId,
				rows.map(publicCaseRow),
			);
		}

		// Non-self path: compile the relation-walk subquery, join it
		// against the anchor row. The compiler enforces tenant scope
		// on every joined `cases` row inside its subquery; the outer
		// scan adds the anchor's Project filter.
		const compiled = compileRelationPath(args.via, {
			db: subqueriesOf(db),
			appId: args.appId,
			projectId: this.requireProjectId(),
			anchorAlias: "c",
			reading: "casedb",
		});
		// `self` short-circuited above; the other three arms return
		// `kind: "joined"`. The narrowing is structural.
		if (compiled.kind !== "joined") {
			return [];
		}

		// The leaf row exposes every `cases` column plus
		// `anchor_case_id`. Adding a new column to `cases` requires
		// extending this list AND the leaf-builder projections in
		// `compileRelationPath.ts` — a missed column would fall
		// through to `undefined` at runtime even though the type-cast
		// below narrows to `CaseRow`.
		const leafAlias = compiled.leafAlias;
		// Lateral: over the device overlay the walk reads its first hop by the
		// anchor's key (`compileRelationPath.ts::keyedHops`).
		const rows = await db
			.selectFrom("cases as c")
			.innerJoinLateral(compiled.buildLeafSubquery(), (jb) =>
				jb.onRef(`${leafAlias}.anchor_case_id`, "=", "c.case_id"),
			)
			.where("c.app_id", "=", args.appId)
			.where("c.case_id", "=", args.caseId)
			.where("c.project_id", "=", this.requireProjectId())
			.select([
				`${leafAlias}.case_id as case_id`,
				`${leafAlias}.app_id as app_id`,
				`${leafAlias}.case_type as case_type`,
				`${leafAlias}.owner_id as owner_id`,
				`${leafAlias}.modified_by as modified_by`,
				`${leafAlias}.status as status`,
				`${leafAlias}.opened_on as opened_on`,
				`${leafAlias}.modified_on as modified_on`,
				`${leafAlias}.closed_on as closed_on`,
				`${leafAlias}.case_name as case_name`,
				`${leafAlias}.external_id as external_id`,
				`${leafAlias}.location_id as location_id`,
				`${leafAlias}.parent_case_id as parent_case_id`,
				`${leafAlias}.properties as properties`,
				`${leafAlias}.legacy_time_tags as legacy_time_tags`,
				`${leafAlias}.__nova_device_case_metadata as __nova_device_case_metadata`,
			])
			.execute();
		// Cast through `unknown` because Kysely's typed builder over
		// runtime-suffixed alias strings widens the leaf's column
		// type. The projection above pulls each `CaseRow` field by
		// name; the runtime shape matches exactly.
		return this.restoreDecimalMetadata(
			db,
			args.appId,
			(rows as unknown as CaseRow[]).map(publicCaseRow),
		);
	}

	/**
	 * The consent preview for a prospective retype — see
	 * `ConversionImpact`. Runs the same stored-value cast over the
	 * migration's OWN population (every row of the app's case type
	 * carrying the property — no tenant filter, no hold filter), so
	 * the numbers a consent surface shows are the numbers the
	 * migration would produce for the same data. Read-only; plain
	 * reads outside a transaction (a concurrent write can shift the
	 * outcome regardless — the post-migration report is the truth).
	 */
	async conversionImpact(args: {
		appId: string;
		caseType: string;
		property: string;
		toType: CasePropertyDataType;
	}): Promise<ConversionImpact> {
		// Only rows holding the key leave Postgres. Select the value,
		// legacy clock tags and stored property type for the same cast. The
		// property rides as a BOUND parameter (not the migration code's
		// `sql.lit`): this method is reachable from a Server Action, so
		// its property name is client input, not a blueprint-validated
		// identifier.
		const rows = await this.db
			.selectFrom("cases as c")
			.leftJoin("case_type_schemas as s", (join) =>
				join
					.onRef("s.app_id", "=", "c.app_id")
					.onRef("s.case_type", "=", "c.case_type"),
			)
			.select(["c.case_id", "c.legacy_time_tags"])
			.select(sql<JsonValue>`c.properties -> ${args.property}`.as("value"))
			.select(
				sql<unknown>`s.schema -> 'properties' -> ${args.property}`.as(
					"propertySchema",
				),
			)
			.where("c.app_id", "=", args.appId)
			.where("c.case_type", "=", args.caseType)
			.where(sql<boolean>`c.properties ? ${args.property}`)
			.execute();
		const propertySchema = rows[0]?.propertySchema;
		const fromType =
			propertySchema == null
				? undefined
				: strictStoredDataType(
						args.appId,
						args.caseType,
						args.property,
						propertySchema,
					);

		let totalWithValue = 0;
		const failingCaseIds: string[] = [];
		const samples: JsonValue[] = [];
		for (const row of rows) {
			if (row.value == null) continue;
			totalWithValue++;
			const cast = castStoredRetype(
				row,
				args.property,
				row.value,
				args.toType,
				fromType,
			);
			if (cast.ok) continue;
			failingCaseIds.push(row.case_id);
			if (samples.length < CONVERSION_IMPACT_SAMPLE_CAP) {
				samples.push(row.value);
			}
		}

		let alreadyHeld = 0;
		if (failingCaseIds.length > 0) {
			const heldRow = await this.db
				.selectFrom("parked_case_values as held")
				.select(sql<string>`count(DISTINCT held.case_id)`.as("held"))
				.where("held.app_id", "=", args.appId)
				.where("held.dismissed_at", "is", null)
				.where(sql<boolean>`held.case_id = ANY(${failingCaseIds}::text[])`)
				.executeTakeFirstOrThrow();
			alreadyHeld = Number(heldRow.held);
		}

		return {
			totalWithValue,
			uncastable: failingCaseIds.length,
			alreadyHeld,
			samples,
		};
	}

	async applySchemaChange(
		args: ApplySchemaChangeArgs,
	): Promise<MigrationReport> {
		return this.db.transaction().execute(async (tx) => {
			await this.authorizeSchemaMutation(tx, args.appId);
			return this.applySchemaChangeInTransaction(tx, args);
		});
	}

	async applyCasePropertyRenameInTransaction(
		tx: Transaction<Database>,
		args: ApplyCasePropertyRenameArgs,
	): Promise<CasePropertyRenameReport> {
		const desiredSeq = safePersistedSequence(
			args.desiredSeq,
			`case-property rename sequence for app ${args.appId}`,
		);
		if (args.entries.length === 0) {
			throw new Error("A case-property rename plan must not be empty.");
		}
		const sourceKeys = new Set<string>();
		const destinationKeys = new Set<string>();
		const entriesByCaseType = new Map<
			string,
			Array<{ from: string; to: string }>
		>();
		for (const entry of args.entries) {
			const sourceKey = `${entry.caseType}\0${entry.from}`;
			const destinationKey = `${entry.caseType}\0${entry.to}`;
			if (
				entry.from === entry.to ||
				sourceKeys.has(sourceKey) ||
				destinationKeys.has(destinationKey) ||
				CASE_SCALAR_PROPERTY_NAMES.has(entry.from) ||
				CASE_SCALAR_PROPERTY_NAMES.has(entry.to)
			) {
				throw new Error(
					"Case-property rename storage received a non-bijective or scalar plan.",
				);
			}
			sourceKeys.add(sourceKey);
			destinationKeys.add(destinationKey);
			const caseType = args.caseTypeSchemas.get(entry.caseType);
			if (
				caseType === undefined ||
				!caseType.properties.some((property) => property.name === entry.to)
			) {
				throw new Error(
					"Case-property rename storage plan disagrees with the committed candidate catalog.",
				);
			}
			const group = entriesByCaseType.get(entry.caseType) ?? [];
			group.push({ from: entry.from, to: entry.to });
			entriesByCaseType.set(entry.caseType, group);
		}
		const caseTypes = [...entriesByCaseType.keys()].sort();
		for (const caseType of caseTypes) {
			await sql`
				SELECT pg_advisory_xact_lock(
					hashtextextended(${caseSchemaIndexLockScope(args.appId, caseType)}, 0)
				)
			`.execute(tx);
		}

		// App lock is already held by the guarded writer. Lock schemas before
		// cases, matching every ordinary row writer's schema→case order.
		const priorSchemaRows = await tx
			.selectFrom("case_type_schemas")
			.select([
				"case_type",
				"schema",
				"synced_seq",
				"is_active",
				"linked_properties",
			])
			.where("app_id", "=", args.appId)
			.where("case_type", "in", caseTypes)
			.orderBy("case_type")
			.forUpdate()
			.execute();
		const caseRows = await tx
			.selectFrom("cases")
			.select(["case_id", "case_type", "properties", "legacy_time_tags"])
			.where("app_id", "=", args.appId)
			.where("case_type", "in", caseTypes)
			.orderBy("case_type")
			.orderBy("case_id")
			.forUpdate()
			.execute();
		const parkedRows = await tx
			.selectFrom("parked_case_values")
			.select(["id", "case_id", "case_type", "property"])
			.where("app_id", "=", args.appId)
			.where("case_type", "in", caseTypes)
			.orderBy("case_type")
			.orderBy("case_id")
			.orderBy("id")
			.forUpdate()
			.execute();

		for (const caseType of caseTypes) {
			const renames = entriesByCaseType.get(caseType) ?? [];
			const movingSources = new Set(renames.map((entry) => entry.from));
			for (const row of caseRows) {
				if (row.case_type !== caseType) continue;
				for (const rename of renames) {
					if (
						!movingSources.has(rename.to) &&
						Object.hasOwn(row.properties, rename.to)
					) {
						throw new CasePropertyRenameStorageConflictError(
							caseType,
							rename.to,
							"case-row",
						);
					}
				}
			}
			for (const rename of renames) {
				if (
					!movingSources.has(rename.to) &&
					parkedRows.some(
						(row) => row.case_type === caseType && row.property === rename.to,
					)
				) {
					throw new CasePropertyRenameStorageConflictError(
						caseType,
						rename.to,
						"parked-value",
					);
				}
			}
		}

		for (const caseType of caseTypes) {
			const priorSchemaRow = priorSchemaRows.find(
				(row) => row.case_type === caseType,
			);
			if (priorSchemaRow !== undefined) {
				decodeStoredCaseSchema(args.appId, caseType, priorSchemaRow.schema);
			}
			if (
				priorSchemaRow !== undefined &&
				!priorSchemaRow.is_active &&
				desiredSeq <=
					safePersistedSequence(
						priorSchemaRow.synced_seq,
						`stored case_type_schemas.synced_seq for ${args.appId}/${caseType}`,
					)
			) {
				throw new Error(
					`A stale case-property rename cannot reactivate retired case type ${caseType}.`,
				);
			}
		}

		for (const caseType of caseTypes) {
			const declaration = args.caseTypeSchemas.get(caseType);
			if (declaration === undefined) {
				throw new CaseTypeNotInBlueprintError(args.appId, caseType);
			}
			const schema = caseTypeToJsonSchema(declaration);
			const prior = priorSchemaRows.find((row) => row.case_type === caseType);
			const retained = retainLinkedProperties(
				args.appId,
				caseType,
				schema,
				prior,
			);
			await tx
				.insertInto("case_type_schemas")
				.values({
					app_id: args.appId,
					case_type: caseType,
					schema: JSON.stringify(schema),
					linked_only: false,
					linked_properties: retained,
					synced_seq: desiredSeq,
				})
				.onConflict((conflict) =>
					conflict.columns(["app_id", "case_type"]).doUpdateSet({
						schema: JSON.stringify(schema),
						linked_only: false,
						linked_properties: retained,
						synced_seq: desiredSeq,
					}),
				)
				.execute();
		}

		const caseUpdates: Array<{
			caseId: string;
			properties: JsonObject;
			legacyTimeTags: Record<string, string>;
		}> = [];
		for (const row of caseRows) {
			const renames = entriesByCaseType.get(row.case_type) ?? [];
			if (
				!renames.some(
					(rename) =>
						Object.hasOwn(row.properties, rename.from) ||
						Object.hasOwn(row.legacy_time_tags, rename.from),
				)
			) {
				continue;
			}
			const sources = new Set(renames.map((rename) => rename.from));
			const properties = recordFromEntries<JsonValue>([]);
			const legacyTimeTags = recordFromEntries(
				Object.entries(row.legacy_time_tags).filter(
					([key]) => !sources.has(key),
				),
			);
			for (const [key, value] of Object.entries(row.properties)) {
				if (!sources.has(key)) properties[key] = value;
			}
			for (const rename of renames) {
				if (Object.hasOwn(row.properties, rename.from)) {
					properties[rename.to] = row.properties[rename.from] as JsonValue;
					delete legacyTimeTags[rename.to];
					if (Object.hasOwn(row.legacy_time_tags, rename.from))
						legacyTimeTags[rename.to] = row.legacy_time_tags[rename.from];
				}
			}
			caseUpdates.push({ caseId: row.case_id, properties, legacyTimeTags });
		}
		if (caseUpdates.length > 0) {
			const values = caseUpdates.map(
				(row) =>
					sql`(${row.caseId}::text, ${JSON.stringify(row.properties)}::jsonb, ${JSON.stringify(row.legacyTimeTags)}::jsonb)`,
			);
			const updated = await sql`
				UPDATE cases
				SET properties = incoming.properties, legacy_time_tags = incoming.legacy_time_tags
				FROM (VALUES ${sql.join(values)})
					AS incoming(case_id, properties, legacy_time_tags)
				WHERE cases.app_id = ${args.appId}
				  AND cases.case_id = incoming.case_id
			`.execute(tx);
			if (Number(updated.numAffectedRows) !== caseUpdates.length) {
				throw new Error("Case-property rename lost a locked live case row.");
			}
		}

		const parkedUpdates = parkedRows.flatMap((row) => {
			const rename = (entriesByCaseType.get(row.case_type) ?? []).find(
				(entry) => entry.from === row.property,
			);
			return rename === undefined ? [] : [{ id: row.id, property: rename.to }];
		});
		if (parkedUpdates.length > 0) {
			const values = parkedUpdates.map(
				(row) => sql`(${row.id}::uuid, ${row.property}::text)`,
			);
			const updated = await sql`
				UPDATE parked_case_values
				SET property = incoming.property
				FROM (VALUES ${sql.join(values)})
					AS incoming(id, property)
				WHERE parked_case_values.app_id = ${args.appId}
				  AND parked_case_values.id = incoming.id
			`.execute(tx);
			if (Number(updated.numAffectedRows) !== parkedUpdates.length) {
				throw new Error("Case-property rename lost a locked parked value.");
			}
		}

		return {
			renamedRows: caseUpdates.length,
			renamedParkedValues: parkedUpdates.length,
			caseTypes,
		};
	}

	async retireSchemasInTransaction(
		tx: Transaction<Database>,
		args: ApplyCaseTypeSchemaRetirementArgs,
	): Promise<readonly string[]> {
		return retireCaseTypeSchemasInTransaction(tx, args);
	}

	async applySchemaChangeInTransaction(
		tx: Transaction<Database>,
		args: ApplySchemaChangeArgs,
	): Promise<MigrationReport> {
		// `change` (a per-row migration) and `syncedSeq` (the monotone additive
		// gate) are mutually exclusive: the migration path runs pre-commit with
		// no committed seq, the additive path carries a seq and no migration. If
		// they combined, the coarse gate's whole-call `return` could silently
		// skip a migration's per-row work on a stale seq — so reject the
		// impossible state loudly rather than corrupt data.
		if (args.change !== undefined && args.syncedSeq !== undefined) {
			throw new Error(
				compilerBugMessage({
					where: "case-store.PostgresCaseStore.applySchemaChange",
					invariant:
						"`change` and `syncedSeq` are both set; a per-row migration and the monotone additive gate are mutually exclusive",
					detail:
						"`change` describes a per-row reshape (rename / retype / narrow-options) that runs pre-commit with no committed seq; `syncedSeq` is the monotone gate for an additive sync that carries a committed seq and no migration. Reaching this means a caller combined them, the coarse `synced_seq` gate could then skip the migration's per-row work on a stale seq. Hint: run the migration un-versioned (Phase 1) and let the post-commit sweep advance `synced_seq` additively.",
				}),
			);
		}
		const incomingSeq =
			args.syncedSeq === undefined
				? undefined
				: safePersistedSequence(
						args.syncedSeq,
						`case_type_schemas.synced_seq for ${args.appId}/${args.caseType}`,
					);
		const caseType = args.caseTypeSchemas.get(args.caseType);
		if (caseType === undefined) {
			throw new CaseTypeNotInBlueprintError(args.appId, args.caseType);
		}
		const schema = caseTypeToJsonSchema(caseType);

		await sql`
			SELECT pg_advisory_xact_lock(
				hashtextextended(
					${caseSchemaIndexLockScope(args.appId, args.caseType)},
					0
				)
			)
		`.execute(tx);
		// The lifecycle row is the sequence fence. Lock and read it before
		// clearing a hard-purge tombstone or doing any row work. In particular,
		// an equal-sequence sync may retry an ACTIVE row, but it must never
		// resurrect an INACTIVE row retired by that sequence.
		const priorRow = await tx
			.selectFrom("case_type_schemas")
			.select(["schema", "synced_seq", "is_active", "linked_properties"])
			.where("app_id", "=", args.appId)
			.where("case_type", "=", args.caseType)
			.forUpdate()
			.executeTakeFirst();
		const retained = retainLinkedProperties(
			args.appId,
			args.caseType,
			schema,
			priorRow,
		);
		// The schema lock excludes every record writer. Keep the check and the
		// new schema in the Blueprint transaction: a separate preflight races.
		for (const property of args.removedProperties ?? []) {
			const live = await tx
				.selectFrom("cases")
				.select("case_id")
				.where("app_id", "=", args.appId)
				.where("case_type", "=", args.caseType)
				.where(sql<boolean>`properties ? ${property}`)
				.limit(1)
				.executeTakeFirst();
			const parked = await tx
				.selectFrom("parked_case_values")
				.select("id")
				.where("app_id", "=", args.appId)
				.where("case_type", "=", args.caseType)
				.where("property", "=", property)
				.limit(1)
				.executeTakeFirst();
			if (live || parked)
				throw new CasePropertyHasSavedValuesError(args.caseType, property);
		}
		if (
			incomingSeq === undefined &&
			priorRow !== undefined &&
			!priorRow.is_active
		) {
			throw new Error(
				`An unversioned schema migration cannot reactivate retired case type ${args.caseType}.`,
			);
		}

		// Monotone `synced_seq` gate — the coarse half. When the caller carries
		// a `syncedSeq` (the multiplayer additive sync + heal), read the row's
		// recorded seq: an incoming seq BELOW it is a stale sync a fresher
		// concurrent writer already superseded, so the ENTIRE call no-ops
		// (schema UPSERT and row reshaping both skipped). A
		// `syncedSeq` call never carries a `change` (they're mutually exclusive
		// — the throw above fires first), so there's no caller-intent migration
		// to skip here. The DETECTED string↔array reshape (Phase A step 2) can
		// be skipped by this no-op, and that is safe by construction: the
		// reshape derives from the stored row itself, so the fresher writer
		// that advanced the row already ran its own detection against the same
		// stored state in its own transaction. An absent row means "proceed"
		// (first sync). node-postgres returns `bigint`/`int8` as a string, so
		// every read crosses the shared nonnegative safe-sequence boundary. The
		// fine half is the guarded UPSERT SET below — a lost SELECT→UPSERT race
		// re-converges on the next sync (perf-only, not a correctness gate).
		if (args.syncedSeq !== undefined) {
			if (
				priorRow !== undefined &&
				incomingSeq !== undefined &&
				(incomingSeq <
					safePersistedSequence(
						priorRow.synced_seq,
						`stored case_type_schemas.synced_seq for ${args.appId}/${args.caseType}`,
					) ||
					(!priorRow.is_active &&
						incomingSeq ===
							safePersistedSequence(
								priorRow.synced_seq,
								`stored case_type_schemas.synced_seq for ${args.appId}/${args.caseType}`,
							)))
			) {
				return {
					migrated: 0,
					reshaped: 0,
					retyped: 0,
					restored: 0,
					skipped: 0,
					parkedIds: [],
					failureReasons: [],
				};
			}
		}

		// Phase A: schema sync + per-row work in one transaction. `won` records
		// whether THIS call actually advanced the row — false only when the
		// versioned fine-gate WHERE suppressed the UPSERT (a monotone loser).
		// The step-2 reshape is gated on it.
		let won = true;
		const report = await (async (trx: Transaction<Database>) => {
			// Read the stored schema BEFORE the UPSERT overwrites it — the
			// string↔array reshape (step 2) diffs stored vs desired per
			// property. `FOR UPDATE` serializes concurrent syncs of the same
			// type, so a second syncer blocks here, then reads the winner's
			// committed schema and detects no remaining flip — the reshape
			// scan runs once per transition, not once per racer. It also
			// serializes ROW WRITERS: every insert/update holds this row
			// `FOR SHARE` through `validateProperties` until its own commit
			// (contract on `getValidator`), so a row validated against the
			// old schema is committed — and visible to the reshape scan —
			// before this lock is granted; none can slip between the scan
			// and the schema flip. An absent row locks nothing: first sync,
			// nothing to reshape.
			// Step 1: schema regen + UPSERT. Always runs. `RETURNING synced_seq`
			// is the win signal: Postgres emits a row only when the statement
			// actually inserted or updated, so a versioned loser (the DO UPDATE
			// WHERE was false) returns NOTHING.
			const upserted = await trx
				.insertInto("case_type_schemas")
				.values({
					app_id: args.appId,
					case_type: args.caseType,
					schema: JSON.stringify(schema),
					linked_only: false,
					linked_properties: retained,
					...(incomingSeq !== undefined && { synced_seq: incomingSeq }),
				})
				.onConflict((oc) => {
					const conflict = oc.columns(["app_id", "case_type"]);
					if (incomingSeq === undefined) {
						return conflict.doUpdateSet({
							schema: JSON.stringify(schema),
							linked_only: false,
							linked_properties: retained,
						});
					}
					// The fine half of the monotone gate — the UPSERT SET itself
					// can't regress `synced_seq` even if a fresher writer landed
					// between the coarse SELECT above and here. Omitted on the
					// un-versioned path (a plain additive UPSERT always wins its
					// own conflict).
					return conflict
						.doUpdateSet((eb) => ({
							schema: JSON.stringify(schema),
							linked_only: false,
							linked_properties: retained,
							synced_seq: eb.ref("excluded.synced_seq"),
						}))
						.where(
							sql<boolean>`excluded.synced_seq > case_type_schemas.synced_seq OR (case_type_schemas.is_active AND excluded.synced_seq = case_type_schemas.synced_seq)`,
						);
				})
				.returning("synced_seq")
				.executeTakeFirst();
			// A versioned loser returns no row. The un-versioned path never has
			// a suppressing WHERE, so it always returns a row (always a winner).
			won = upserted !== undefined;

			// Step 2: stored↔desired per-property transition detection. On
			// every WINNING sync the stored schema diffs against the newly
			// derived one and every same-name property whose validation
			// semantics changed migrates in the SAME transaction as the
			// schema write — so the schema row and the row population can
			// never disagree, whichever caller synced (the guarded
			// post-commit sweep, drain-end effect, point-of-use heal,
			// or a drift script). Without it, a
			// regenerated schema strands every pre-transition row:
			// merged-document write validation rejects the old value on
			// the row's next write of ANY property. Two families:
			// string↔array flips take the TOTAL reshape; every other
			// change (a `format` keyword, string→integer, array→date, …)
			// takes the per-row cast whose uncastable values PARK. A
			// fine-gate loser skips both — the winner's schema is what's
			// stored, and the winner ran its own detection; a stale-seq
			// no-op is equally safe because detection derives from the
			// stored row itself.
			let reshaped = 0;
			let retyped = 0;
			let detectedParkedIds: string[] = [];
			let detectedFailureReasons: string[] = [];
			let transitions: PropertyTransitions = {
				flips: [],
				retypes: [],
				widenings: [],
			};
			if (won) {
				// Exclude the caller-targeted property: the explicit generic
				// migration rewrites that same key, so detecting it here would
				// double rewrite and double count.
				const priorSchema =
					priorRow === undefined
						? undefined
						: decodeStoredCaseSchema(
								args.appId,
								args.caseType,
								priorRow.schema,
							);
				transitions = detectPropertyTransitions(
					priorSchema,
					caseType,
					args.change === undefined ? undefined : args.property,
				);
				if (transitions.flips.length > 0) {
					reshaped = await this.runShapeReshape(trx, {
						appId: args.appId,
						caseType: args.caseType,
						flips: transitions.flips,
					});
				}
				if (transitions.retypes.length > 0) {
					const detected = await this.runRetypeMigrations(trx, {
						appId: args.appId,
						caseType: args.caseType,
						retypes: transitions.retypes,
					});
					retyped = detected.migrated;
					detectedParkedIds = detected.parkedIds;
					detectedFailureReasons = detected.failureReasons;
				}
			}

			// Step 3: caller-intent per-row migration. Additive blueprint
			// mutations (no `change`) skip this; adding a property does not
			// require migrating the existing row population.
			const migration =
				args.change === undefined
					? undefined
					: await this.runPerRowMigration(trx, {
							appId: args.appId,
							caseType: args.caseType,
							property: args.property,
							change: args.change,
						});

			// Step 4: restore previously-parked values whose property's
			// declared TYPE changed in this sync and whose original value
			// the new schema accepts — the winning sync's closing move, so
			// a convert-back or an undo batch automatically recovers what the
			// forward conversion set aside. Identity WIDENINGS count: a
			// date→text convert-back rewrites no rows, but it is exactly
			// the transition the parked text values were waiting for.
			// Scoped to type-changed properties on purpose: a
			// narrow-options park's select value always conforms (selects
			// carry no enum), so an unscoped restore would silently undo
			// the opt-in flush on the type's next same-type sync. Runs
			// AFTER the migrations, so a value parked moments ago in this
			// same transaction is re-checked against the schema that
			// parked it and stays put.
			const transitionedProperties = new Set<string>([
				...transitions.flips.map((flip) => flip.property),
				...transitions.retypes.map((retype) => retype.property),
				...transitions.widenings.map((widening) => widening.property),
				...(args.change !== undefined && args.change.kind === "retype"
					? [this.requireMigrationProperty(args.property, "retype")]
					: []),
			]);
			const restored =
				won && transitionedProperties.size > 0
					? await this.restoreConformantParked(trx, {
							appId: args.appId,
							caseType: args.caseType,
							schema,
							properties: transitionedProperties,
						})
					: 0;

			// Step 2's work reports on its OWN axes rather than folding
			// into `migrated`: one physical row can be rewritten by both a
			// detected transition and the `change`-targeted migration, so
			// a sum would count it twice. Park ids and reasons concatenate
			// — each names a distinct VALUE.
			return {
				migrated: migration?.migrated ?? 0,
				reshaped,
				retyped,
				restored,
				skipped: migration?.skipped ?? 0,
				parkedIds: [...detectedParkedIds, ...(migration?.parkedIds ?? [])],
				failureReasons: [
					...detectedFailureReasons,
					...(migration?.failureReasons ?? []),
				],
			};
		})(tx);

		return report;
	}

	/** Package-private maintenance/test escape hatch; never exposed by the barrel factory. */
	async purgeSchemaForMaintenance(args: {
		appId: string;
		caseType: string;
	}): Promise<void> {
		// Phase A: lock the live app placement, then DELETE the schema row in
		// that same transaction. Idempotent when the schema row is absent.
		await this.db.transaction().execute(async (trx) => {
			await this.authorizeSchemaMutation(trx, args.appId);
			await sql`
				SELECT pg_advisory_xact_lock(
					hashtextextended(
						${caseSchemaIndexLockScope(args.appId, args.caseType)},
						0
					)
				)
			`.execute(trx);
			await trx
				.deleteFrom("case_type_schemas")
				.where("app_id", "=", args.appId)
				.where("case_type", "=", args.caseType)
				.execute();
		});
	}

	async generateSampleData(
		args: GenerateSampleDataArgs,
	): Promise<{ inserted: number }> {
		// Transactional body lives in `generateSampleDataInTransaction`
		// so `resetSampleData` can pass its own `trx` and the full
		// delete + regenerate runs as one Postgres transaction.
		return await this.db.transaction().execute(async (trx) => {
			await this.authorizeMutation(trx, args.appId);
			await this.lockRelationshipWrites(trx, args.appId);
			await this.getValidator(args.appId, args.caseType.name, trx);
			return await this.generateSampleDataInTransaction(trx, args);
		});
	}

	/**
	 * Generate sample rows + bulk-insert against the caller's
	 * transaction. Parent-ref resolution runs inside the same
	 * transaction so a `resetSampleData` reset reads the post-delete
	 * row population (the parent type may have been deleted in the
	 * same operation).
	 */
	private async generateSampleDataInTransaction(
		trx: Transaction<Database>,
		args: GenerateSampleDataArgs,
	): Promise<{ inserted: number }> {
		// Parent ids feed the generator's `parentRefs` so generated
		// children's `parent_case_id` resolves to real edges via the
		// bulk-insert path. When the case-type declares no parent or
		// no parents exist, the generator emits orphan rows.
		const parentRefs = await this.resolveParentRefs(trx, {
			appId: args.appId,
			caseType: args.caseType,
		});

		const rows = this.sampleGenerator.generate({
			appId: args.appId,
			caseType: args.caseType,
			count: args.count,
			seed: args.seed,
			parentRefs,
		});

		// Generated rows participate in JSON Schema validation,
		// `case_indices` derivation, and tenant scoping the same way
		// user-authored rows do; the bulk path collapses ~30
		// round-trips to ~4 per batch.
		const { caseIds } = await this.insertManyInTransaction(trx, {
			appId: args.appId,
			rows,
			parentRelationship:
				args.parentRelationship ?? args.caseType.relationship ?? "child",
			...(args.parentIdentifier === undefined
				? {}
				: { parentIdentifier: args.parentIdentifier }),
		});
		return { inserted: caseIds.length };
	}

	async resetSampleData(
		args: ResetSampleDataArgs,
	): Promise<{ deleted: number; inserted: number }> {
		// One Postgres transaction across the whole operation —
		// edges + rows delete, regenerate, validate, bulk-insert. A
		// mid-operation failure rolls back deletion alongside partial
		// regeneration so the user never lands on an empty case type.
		const caseTypeName = args.caseType.name;
		return await this.db.transaction().execute(async (trx) => {
			await this.authorizeMutation(trx, args.appId);
			await this.lockRelationshipWrites(trx, args.appId);
			// Take the schema `FOR SHARE` BEFORE the row deletes below —
			// the bulk insert's hoisted validator fetch would otherwise
			// acquire it after this transaction already holds `cases` row
			// locks, inverting the advisory → schema → rows order every
			// other writer follows (a concurrent `applySchemaChange`
			// holding the schema lock while its reshape waits on the
			// deleted rows would deadlock-cycle). Also pre-warms the
			// compiled-validator cache the bulk path reuses.
			await this.getValidator(args.appId, caseTypeName, trx);
			const resetCaseIds = () =>
				trx
					.selectFrom("cases as reset_cases")
					.select("reset_cases.case_id")
					.where("reset_cases.app_id", "=", args.appId)
					.where("reset_cases.case_type", "=", caseTypeName)
					.where("reset_cases.project_id", "=", this.requireProjectId());
			const tenantCaseIds = () =>
				trx
					.selectFrom("cases as tenant_cases")
					.select("tenant_cases.case_id")
					.where("tenant_cases.app_id", "=", args.appId)
					.where("tenant_cases.project_id", "=", this.requireProjectId());

			/* Replacing a parent population cannot preserve its children's
			 * exact relationships: every referenced parent is about to receive a
			 * new id. Preserve the surviving child cases and detach them rather
			 * than cascading an unexpected delete or assigning a random new
			 * parent. `case_indices` has no FK, so remove both outgoing edges from
			 * reset rows and tenant-local incoming/derived edges to those rows
			 * before the parent rows disappear. */
			/* A claim of a deleted case means nothing and its `host` edge would
			 * dangle, so the claim rows go with their hosts, before the detach
			 * below reads which edges remain. */
			const claimsOfResetCases = await trx
				.selectFrom("case_indices as claim_edge")
				.innerJoin("cases as claim", (join) =>
					join
						.onRef("claim.case_id", "=", "claim_edge.case_id")
						.on("claim.app_id", "=", args.appId)
						.on("claim.project_id", "=", this.requireProjectId()),
				)
				.select("claim.case_id")
				.distinct()
				.where("claim.case_type", "=", CASE_CLAIM_CASE_TYPE)
				.where("claim_edge.depth", "=", 1)
				.where("claim_edge.identifier", "=", CASE_CLAIM_HOST_INDEX)
				.where("claim_edge.ancestor_id", "in", resetCaseIds())
				.execute();
			if (claimsOfResetCases.length > 0) {
				const claimIds = claimsOfResetCases.map((row) => row.case_id);
				await clearCaseIndices(
					trx,
					{ appId: args.appId, projectId: this.requireProjectId() },
					trx
						.deleteFrom("case_indices")
						.where((eb) =>
							eb.or([
								eb("case_id", "in", claimIds),
								eb.and([
									eb("ancestor_id", "in", claimIds),
									eb("case_id", "in", tenantCaseIds()),
								]),
							]),
						),
				);
				await trx
					.deleteFrom("cases")
					.where("app_id", "=", args.appId)
					.where("project_id", "=", this.requireProjectId())
					.where("case_id", "in", claimIds)
					.execute();
			}
			await clearCaseIndices(
				trx,
				{ appId: args.appId, projectId: this.requireProjectId() },
				trx
					.deleteFrom("case_indices")
					.where((eb) =>
						eb.or([
							eb("case_id", "in", resetCaseIds()),
							eb.and([
								eb("ancestor_id", "in", resetCaseIds()),
								eb("case_id", "in", tenantCaseIds()),
							]),
						]),
					),
			);
			await trx
				.updateTable("cases")
				.set({ parent_case_id: null, modified_on: new Date() })
				.where("app_id", "=", args.appId)
				.where("project_id", "=", this.requireProjectId())
				.where("parent_case_id", "in", resetCaseIds())
				.execute();
			const deleteResult = await trx
				.deleteFrom("cases")
				.where("app_id", "=", args.appId)
				.where("case_type", "=", caseTypeName)
				.where("project_id", "=", this.requireProjectId())
				.executeTakeFirst();
			const deleted = Number(deleteResult.numDeletedRows ?? 0);

			const { inserted } = await this.generateSampleDataInTransaction(trx, {
				appId: args.appId,
				caseType: args.caseType,
				count: args.count,
				seed: Date.now().toString(),
				...(args.parentIdentifier === undefined
					? {}
					: { parentIdentifier: args.parentIdentifier }),
				...(args.parentRelationship === undefined
					? {}
					: { parentRelationship: args.parentRelationship }),
			});

			return { deleted, inserted };
		});
	}

	/**
	 * Build the `parentRefs` map the generator consumes to populate
	 * `parent_case_id`. The generator picks one id per child row at
	 * random; an empty map produces orphan rows.
	 *
	 * `executor` shares the transaction with the bulk insert that
	 * consumes its output — `resetSampleData` passes its outer
	 * transaction so the read sees the post-delete row population.
	 */
	private async resolveParentRefs(
		executor: Transaction<Database>,
		args: {
			appId: string;
			caseType: CaseType;
		},
	): Promise<ReadonlyMap<string, ReadonlyArray<string>>> {
		const parentType = args.caseType.parent_type;
		if (parentType === undefined) {
			return new Map();
		}
		const parents = await executor
			.selectFrom("cases")
			.select("case_id")
			.where("app_id", "=", args.appId)
			.where("case_type", "=", parentType)
			.where("project_id", "=", this.requireProjectId())
			.execute();
		return new Map([[parentType, parents.map((p) => p.case_id)]]);
	}

	/**
	 * Dispatch to the per-row migration matching the `change` shape.
	 * Two arms: `retype(fromType, toType)` and
	 * `narrow-options(removedOptions)`. No arm removes a row — a value
	 * the new declaration cannot hold PARKS (`parked_case_values`) with
	 * its key dropped, and the row stays present and writable.
	 */
	private async runPerRowMigration(
		trx: Transaction<Database>,
		args: {
			appId: string;
			caseType: string;
			property: string | undefined;
			change: SchemaChangeKind;
		},
	): Promise<MigrationReport> {
		switch (args.change.kind) {
			case "retype":
				return await this.runRetypeMigrations(trx, {
					appId: args.appId,
					caseType: args.caseType,
					retypes: [
						{
							property: this.requireMigrationProperty(args.property, "retype"),
							fromType: args.change.fromType,
							toType: args.change.toType,
						},
					],
				});
			case "narrow-options":
				return await this.runNarrowOptionsMigration(trx, {
					appId: args.appId,
					caseType: args.caseType,
					property: this.requireMigrationProperty(
						args.property,
						"narrow-options",
					),
					removedOptions: args.change.removedOptions,
				});
		}
	}

	/**
	 * The `retype` / `narrow-options` arms target ONE property and
	 * require the paired `property` argument; a `rename` change
	 * carries its own targets in `renames` and never reaches this.
	 */
	private requireMigrationProperty(
		property: string | undefined,
		kind: "retype" | "narrow-options",
	): string {
		if (property !== undefined) return property;
		throw new Error(
			compilerBugMessage({
				where: "case-store.PostgresCaseStore.runPerRowMigration",
				invariant: `\`property\` is undefined for a \`${kind}\` change; that migration targets a specific property and the per-row loop reads from it`,
				detail:
					"The `ApplySchemaChangeArgs` contract pairs `property` with the `retype` / `narrow-options` change arms. Hint: pass `property` alongside the change at the call site.",
			}),
		);
	}

	/**
	 * Rewrite every row whose value for a flipped property still holds
	 * the OLD shape (Phase A step 2). The SELECT carries a
	 * `jsonb_typeof` filter per flip so only MISMATCHED rows leave
	 * Postgres — conforming and property-less rows never load into
	 * Node, bounding the scan's memory to the affected population
	 * (which also keeps the schema-row lock window short on a large
	 * case type). Final classification still runs in TypeScript,
	 * mirroring the retype arm; the writes flow through
	 * `bulkUpdateProperties` — two round-trips regardless of row
	 * count. Rows already in the target shape are untouched (no
	 * write, no `modified_on` stamp), which is also what makes a
	 * re-detection of the same transition a no-op. Both rewrite arms
	 * are TOTAL (`tryCastValue` cannot fail for them — see
	 * `detectPropertyTransitions`), so unlike the retype arms there
	 * is no park path here.
	 *
	 * App-scoped, not tenant-scoped — the same rule as every per-row
	 * migration: a schema change reshapes EVERY member's rows of the
	 * case type, so the filter is `(app_id, case_type)` only.
	 *
	 * Returns the number of rows rewritten.
	 */
	private async runShapeReshape(
		trx: Transaction<Database>,
		args: {
			appId: string;
			caseType: string;
			flips: readonly ShapeFlip[];
		},
	): Promise<number> {
		// `jsonb_typeof` of an ABSENT key is SQL NULL, so both arms'
		// comparisons resolve unknown and the row is filtered — matching
		// the loop's value-absent skip. JSON `null` values are likewise
		// excluded on both arms.
		const rows = await trx
			.selectFrom("cases as c")
			.select(["c.case_id", "c.properties", "c.legacy_time_tags"])
			.where("c.app_id", "=", args.appId)
			.where("c.case_type", "=", args.caseType)
			.where((eb) =>
				eb.or(
					args.flips.map((flip) =>
						flip.toType === "multi_select"
							? sql<boolean>`jsonb_typeof(c.properties->${sql.lit(flip.property)}) NOT IN ('array', 'null')`
							: sql<boolean>`jsonb_typeof(c.properties->${sql.lit(flip.property)}) = 'array'`,
					),
				),
			)
			.execute();

		const migratedRows: {
			caseId: string;
			newProperties: JsonObject;
			legacyTimeTags: Readonly<Record<string, string>>;
		}[] = [];
		for (const row of rows) {
			let next: JsonObject | undefined;
			const legacyTimeTags = { ...row.legacy_time_tags };
			for (const flip of args.flips) {
				const source = next ?? row.properties;
				const value = ownRecordValue(source, flip.property);
				if (value === undefined || value === null) continue;
				const conforms =
					flip.toType === "multi_select"
						? Array.isArray(value)
						: !Array.isArray(value);
				if (conforms) continue;
				const cast = tryCastValue(
					restoredLegacyWallClock(row, flip.property, value),
					flip.toType,
				);
				if (!cast.ok) continue; // unreachable — both shape conversions are total
				next = { ...source, [flip.property]: cast.value as JsonValue };
				delete legacyTimeTags[flip.property];
			}
			if (next !== undefined) {
				migratedRows.push({
					caseId: row.case_id,
					newProperties: next,
					legacyTimeTags,
				});
			}
		}

		if (migratedRows.length > 0) {
			await this.bulkUpdateProperties(trx, {
				appId: args.appId,
				rows: migratedRows,
			});
		}
		return migratedRows.length;
	}

	/**
	 * Retype: cast each row's values into their properties' new
	 * declarations — ALL entries in one row scan. A successful cast
	 * rewrites the value in place; an uncastable value PARKS: its key
	 * drops from the row (merged-document validation would reject it
	 * under the new declaration) and a `parked_case_values` entry
	 * preserves it. The row itself always stays. JSON null drops its key.
	 * An explicit empty leaf stays present in the destination shape.
	 *
	 * Classification runs in TypeScript because the Postgres-side cast
	 * produces a transaction-fatal exception on the first bad value,
	 * and per-value parking needs per-value failure observation. The
	 * writes then flow through bulk SQL — constant round-trips
	 * regardless of row count.
	 *
	 * Consumed by the write-time retype detection (possibly several
	 * properties in one sync) and the explicit `retype` change arm
	 * (exactly one).
	 */
	private async runRetypeMigrations(
		trx: Transaction<Database>,
		args: {
			appId: string;
			caseType: string;
			retypes: ReadonlyArray<DetectedRetype>;
		},
	): Promise<MigrationReport> {
		const totalRow = await trx
			.selectFrom("cases as c")
			.select((eb) => eb.fn.countAll<string>().as("total"))
			.where("c.app_id", "=", args.appId)
			.where("c.case_type", "=", args.caseType)
			.executeTakeFirstOrThrow();
		const totalCount = Number(totalRow.total);

		// Only rows holding at least one targeted key leave Postgres —
		// `?` tests key presence, so key-less rows never load into Node.
		const rows = await trx
			.selectFrom("cases as c")
			.selectAll("c")
			.where("c.app_id", "=", args.appId)
			.where("c.case_type", "=", args.caseType)
			.where((eb) =>
				eb.or(
					args.retypes.map(
						(retype) =>
							sql<boolean>`c.properties ? ${sql.lit(retype.property)}`,
					),
				),
			)
			.execute();

		const migratedRows: {
			caseId: string;
			newProperties: JsonObject;
			legacyTimeTags: Readonly<Record<string, string>>;
		}[] = [];
		const parks: ParkEntry[] = [];
		const failureReasons: string[] = [];

		for (const row of rows) {
			let next: JsonObject | undefined;
			const legacyTimeTags = { ...row.legacy_time_tags };
			for (const retype of args.retypes) {
				const source = next ?? row.properties;
				if (!Object.hasOwn(source, retype.property)) continue;
				const value = source[retype.property];
				if (value === null) {
					next = withoutKey(source, retype.property);
					delete legacyTimeTags[retype.property];
					continue;
				}
				const cast = castStoredRetype(
					row,
					retype.property,
					value,
					retype.toType,
					retype.fromType,
				);
				if (cast.ok) {
					next = { ...source, [retype.property]: cast.value as JsonValue };
				} else {
					const reason = `cast ${retype.fromType}→${retype.toType} failed for property '${retype.property}': ${cast.reason}`;
					parks.push({
						caseId: row.case_id,
						caseType: row.case_type,
						property: retype.property,
						value,
						legacyTimeTag: row.legacy_time_tags[retype.property] === value,
						reason,
						fromType: retype.fromType,
						toType: retype.toType,
					});
					failureReasons.push(reason);
					next = withoutKey(source, retype.property);
				}
				if (legacyTimeTags[retype.property] !== next[retype.property])
					delete legacyTimeTags[retype.property];
			}
			if (next !== undefined) {
				migratedRows.push({
					caseId: row.case_id,
					newProperties: next,
					legacyTimeTags,
				});
			}
		}

		// `UPDATE cases SET properties = data.new_props ... FROM
		// (VALUES ...) AS data(case_id, new_props) WHERE cases.case_id
		// = data.case_id` — each row gets its own recomputed JSONB
		// from a VALUES table. A single `jsonb_set` on a fixed key
		// wouldn't work because the cast value's typed shape varies
		// across rows.
		if (migratedRows.length > 0) {
			await this.bulkUpdateProperties(trx, {
				appId: args.appId,
				rows: migratedRows,
			});
		}
		const parkedIds = await this.bulkPark(trx, args.appId, parks);

		return {
			migrated: migratedRows.length,
			reshaped: 0,
			retyped: 0,
			restored: 0,
			skipped: totalCount - rows.length,
			parkedIds,
			failureReasons,
		};
	}

	/**
	 * Narrow-options: a select value matching the removed set PARKS.
	 * A single-select's value parks whole and its key drops; a
	 * multi-select keeps its SURVIVING elements in the row (the key
	 * drops only when none survive) while the FULL original array
	 * parks — the entry preserves the exact pre-flush selection, so a
	 * restore is faithful rather than a merge puzzle. Deliberate
	 * opt-in flush: stored values outside the current options are
	 * otherwise legitimate history (see the `single_select` rationale
	 * in the JSON Schema generator). Constant round-trips.
	 */
	private async runNarrowOptionsMigration(
		trx: Transaction<Database>,
		args: {
			appId: string;
			caseType: string;
			property: string;
			removedOptions: string[];
		},
	): Promise<MigrationReport> {
		const removedSet = new Set(args.removedOptions);
		const rows = await trx
			.selectFrom("cases as c")
			.selectAll("c")
			.where("c.app_id", "=", args.appId)
			.where("c.case_type", "=", args.caseType)
			.execute();

		const migratedRows: {
			caseId: string;
			newProperties: JsonObject;
			legacyTimeTags: Readonly<Record<string, string>>;
		}[] = [];
		const parks: ParkEntry[] = [];
		let skipped = 0;
		const failureReasons: string[] = [];

		for (const row of rows) {
			const propsRecord = row.properties;
			const rawValue = propsRecord[args.property];
			if (rawValue === undefined || rawValue === null) {
				skipped++;
				continue;
			}

			const conflict = findRemovedOptionConflict(rawValue, removedSet);
			if (conflict === null) {
				skipped++;
				continue;
			}

			const reason = `option '${conflict}' removed from property '${args.property}'; case ${row.case_id}'s value was set aside`;
			// Not a type change — the park's transition carries the select
			// type (read off the value's own shape) on both sides.
			const selectType = Array.isArray(rawValue)
				? ("multi_select" as const)
				: ("single_select" as const);
			parks.push({
				caseId: row.case_id,
				caseType: row.case_type,
				property: args.property,
				value: rawValue,
				legacyTimeTag: row.legacy_time_tags[args.property] === rawValue,
				reason,
				fromType: selectType,
				toType: selectType,
			});
			failureReasons.push(reason);

			const survivors = Array.isArray(rawValue)
				? rawValue.filter(
						(element) =>
							!(typeof element === "string" && removedSet.has(element)),
					)
				: [];
			const legacyTimeTags = { ...row.legacy_time_tags };
			delete legacyTimeTags[args.property];
			migratedRows.push({
				caseId: row.case_id,
				legacyTimeTags,
				newProperties:
					survivors.length > 0
						? { ...propsRecord, [args.property]: survivors }
						: withoutKey(propsRecord, args.property),
			});
		}

		if (migratedRows.length > 0) {
			await this.bulkUpdateProperties(trx, {
				appId: args.appId,
				rows: migratedRows,
			});
		}
		const parkedIds = await this.bulkPark(trx, args.appId, parks);

		return {
			migrated: migratedRows.length,
			reshaped: 0,
			retyped: 0,
			restored: 0,
			skipped,
			parkedIds,
			failureReasons,
		};
	}

	/**
	 * Bulk-update `properties` for the row set. Joins `cases` to a
	 * `VALUES` table mapping `case_id → new properties`. The outer
	 * WHERE pins app + owner. `modified_on = now()` stamps every row
	 * uniformly.
	 */
	private async bulkUpdateProperties(
		trx: Transaction<Database>,
		args: {
			appId: string;
			rows: ReadonlyArray<{
				caseId: string;
				newProperties: JsonObject;
				legacyTimeTags?: Readonly<Record<string, string>>;
			}>;
		},
	): Promise<void> {
		// `VALUES (...)` carries `(case_id, new_props)` pairs; each
		// pair stringifies + casts to JSONB so the SET side flows as
		// a typed JSONB value.
		const entries = args.rows.map(
			({ caseId, newProperties, legacyTimeTags }) =>
				sql`(${caseId}::text, ${JSON.stringify(newProperties)}::jsonb, ${legacyTimeTags === undefined ? null : JSON.stringify(legacyTimeTags)}::jsonb)`,
		);
		await sql`
			UPDATE cases
			   SET properties = data.new_props,
			       legacy_time_tags = coalesce(data.legacy_time_tags, cases.legacy_time_tags),
			       modified_on = now()
			  FROM (VALUES ${sql.join(entries)}) AS data(case_id, new_props, legacy_time_tags)
			 WHERE cases.case_id = data.case_id
			   AND cases.app_id = ${args.appId}
		`.execute(trx);
	}

	/**
	 * Insert park entries — one per VALUE a migration could not carry
	 * into its property's new declaration — and return their ids in
	 * entry order. The rows the values came from are NOT touched here;
	 * each caller drops the keys in its own row rewrite. `appId` is
	 * passed explicitly rather than read off `entries[0]` so the
	 * helper stays well-defined for empty inputs.
	 */
	private async bulkPark(
		trx: Transaction<Database>,
		appId: string,
		entries: ReadonlyArray<ParkEntry>,
	): Promise<string[]> {
		if (entries.length === 0) return [];
		const inserted = await trx
			.insertInto("parked_case_values")
			.values(
				entries.map((entry) => ({
					app_id: appId,
					case_id: entry.caseId,
					case_type: entry.caseType,
					property: entry.property,
					original_value: JSON.stringify(entry.value),
					legacy_time_tag: entry.legacyTimeTag,
					reason: entry.reason,
					from_type: entry.fromType,
					to_type: entry.toType,
				})),
			)
			.returning("id")
			.execute();
		return inserted.map((row) => row.id);
	}

	/**
	 * Restore every parked value of the sync's TRANSITIONED properties
	 * whose original value conforms to the JUST-WRITTEN derived schema
	 * and whose key is free — the winning sync's closing move (Phase A
	 * step 4). Same
	 * safety rules as `unparkValues` (row exists, key free, value
	 * conforms; a blocked entry stays parked), checked against the
	 * in-memory derived schema the transaction just UPSERTed rather
	 * than a re-read of the stored row (identical bytes). The cases
	 * read locks `FOR UPDATE`, consistent with the transaction's
	 * advisory → schema → cases lock order. Returns the restore count
	 * for the report's `restored` axis.
	 */
	private async restoreConformantParked(
		trx: Transaction<Database>,
		args: {
			appId: string;
			caseType: string;
			schema: CaseTypeJsonSchema;
			/** Only entries of these properties are candidates — the sync's
			 *  TRANSITIONED set (see the step-4 comment for why the scope
			 *  is load-bearing). */
			properties: ReadonlySet<string>;
		},
	): Promise<number> {
		// Dismissed entries stay put: the user reviewed them and chose
		// the archive, so a later convert-back doesn't resurrect them —
		// the review surface's explicit Restore is their only way back.
		const entries = await trx
			.selectFrom("parked_case_values as p")
			.selectAll("p")
			.where("p.app_id", "=", args.appId)
			.where("p.case_type", "=", args.caseType)
			.where("p.property", "in", [...args.properties])
			.where("p.dismissed_at", "is", null)
			.execute();
		if (entries.length === 0) return 0;

		const ajv = createCasePropertyValidator();
		const validators = new Map<string, ValidateFunction<unknown> | null>();
		const { dataTypes } = decodeStoredCaseSchema(
			args.appId,
			args.caseType,
			args.schema,
		);
		const restoredAs = (
			property: string,
			value: unknown,
			fromType: string,
		): { readonly value: unknown } | undefined => {
			let validate = validators.get(property);
			if (validate === undefined) {
				const propSchema = ownRecordValue(args.schema.properties, property);
				validate = propSchema !== undefined ? ajv.compile(propSchema) : null;
				validators.set(property, validate);
			}
			if (validate === null) return undefined;
			return parkedValueRestoredAs(
				value,
				fromType,
				dataTypes.get(property),
				validate,
			);
		};
		const candidates = entries.flatMap((entry) => {
			const restored = restoredAs(
				entry.property,
				entry.original_value,
				entry.from_type,
			);
			return restored === undefined ? [] : [{ entry, value: restored.value }];
		});
		if (candidates.length === 0) return 0;

		const rows = await trx
			.selectFrom("cases as c")
			.select(["c.case_id", "c.properties", "c.legacy_time_tags"])
			.where("c.app_id", "=", args.appId)
			.where(
				"c.case_id",
				"in",
				candidates.map(({ entry }) => entry.case_id),
			)
			.forUpdate()
			.execute();
		const rowByCaseId = new Map(rows.map((row) => [row.case_id, row]));
		const nextByCaseId = new Map<string, RestoringProperties>();
		const restoredIds: string[] = [];
		for (const { entry, value } of candidates) {
			const row = rowByCaseId.get(entry.case_id);
			if (row === undefined) continue;
			const next = nextByCaseId.get(entry.case_id) ?? {
				newProperties: row.properties,
				legacyTimeTags: row.legacy_time_tags,
			};
			const current = next.newProperties;
			if (
				Object.hasOwn(current, entry.property) &&
				current[entry.property] !== null
			) {
				continue; // a real value occupies the key — the entry stays
			}
			nextByCaseId.set(
				entry.case_id,
				restoreParkedProperty(next, entry, value),
			);
			restoredIds.push(entry.id);
		}

		if (nextByCaseId.size > 0) {
			await this.bulkUpdateProperties(trx, {
				appId: args.appId,
				rows: [...nextByCaseId.entries()].map(([caseId, restored]) => ({
					caseId,
					...restored,
				})),
			});
		}
		if (restoredIds.length > 0) {
			await trx
				.deleteFrom("parked_case_values")
				.where("parked_case_values.app_id", "=", args.appId)
				.where("parked_case_values.id", "in", restoredIds)
				.execute();
		}
		return restoredIds.length;
	}

	/**
	 * Write parked values back under their keys and delete the restored
	 * entries. A restore happens ONLY when it is safe on
	 * every axis, else the entry is KEPT (lossless beats tidy; the
	 * review surface settles it):
	 *
	 *   - the row still exists, and its key holds no real concurrent
	 *     value (the cases read is `FOR UPDATE`, so a concurrent
	 *     `update()`'s merged write serializes against the restore
	 *     instead of clobbering it);
	 *   - the value CONFORMS to the property's declaration in the
	 *     CURRENTLY-STORED schema row, checked here rather than trusted from
	 *     the caller — a concurrent peer can commit a differently typed
	 *     declaration before restoration, and an unchecked restore would then
	 *     poison the row against merged-document validation or write an orphan key the
	 *     write-time shed silently eats. An undeclared property keeps
	 *     the entry for the same reason.
	 */
	async unparkValues(args: {
		appId: string;
		ids: ReadonlyArray<string>;
	}): Promise<{ restored: number; kept: number }> {
		if (args.ids.length === 0) return { restored: 0, kept: 0 };
		return await this.db.transaction().execute(async (trx) => {
			await this.authorizeSchemaMutation(trx, args.appId);
			const entries = await trx
				.selectFrom("parked_case_values as p")
				.selectAll("p")
				.where("p.app_id", "=", args.appId)
				.where("p.id", "in", [...args.ids])
				.execute();
			// Every requested entry can have vanished with its rows (a
			// cascade from sample-data replace / case deletion) — return
			// the honest nothing-to-restore rather than compiling an
			// empty `IN ()`.
			if (entries.length === 0) {
				return { restored: 0, kept: args.ids.length };
			}
			const result = await this.restoreEntries(trx, args.appId, entries, {
				overwriteExisting: false,
			});
			// Never-overwrite caller: nothing can be displaced.
			return { restored: result.restored, kept: result.kept };
		});
	}

	/**
	 * The shared restore core `unparkValues` and `restoreParkedValues`
	 * (the review surface) both run on their
	 * ALREADY-FETCHED entries: lock the case rows `FOR UPDATE`, prove
	 * each entry safe (row exists, value conforms to the
	 * CURRENTLY-stored schema), write the safe values back grouped per
	 * row, and delete exactly the restored entries. A blocked entry is
	 * KEPT — lossless beats tidy; the review surface settles it.
	 *
	 * `overwriteExisting` splits the two callers on the one axis where
	 * they differ: the review's Put back is a HUMAN decision made
	 * against the whole record, so it writes the original over
	 * whatever the slot holds; automatic restoration never overwrites —
	 * an occupied key keeps its entry for
	 * review. An overwrite never DESTROYS: when the displaced value
	 * carries information the original doesn't already contain (it
	 * isn't equal, and isn't a multi-select subset — the narrow
	 * flush's survivors), it is archived as a NEW dismissed entry, so
	 * every value a put back displaces stays recoverable under the
	 * Dismissed filter. The hold makes an occupied slot unreachable in
	 * the normal flow, but dismissal round-trips can land real data
	 * under a parked key (dismiss releases the case → a form writes →
	 * move-back re-holds) — that data must never silently vanish.
	 */
	private async restoreEntries(
		trx: Transaction<Database>,
		appId: string,
		entries: ReadonlyArray<Selectable<ParkedCaseValuesTable>>,
		opts: { overwriteExisting: boolean },
	): Promise<{ restored: number; kept: number; displaced: number }> {
		const { restoredAs, currentTypeOf } = await this.parkedValueFitClassifier(
			trx,
			appId,
			new Set(entries.map((entry) => entry.case_type)),
		);
		const rows = await trx
			.selectFrom("cases as c")
			.select(["c.case_id", "c.properties", "c.legacy_time_tags"])
			.where("c.app_id", "=", appId)
			.where(
				"c.case_id",
				"in",
				entries.map((entry) => entry.case_id),
			)
			.forUpdate()
			.execute();
		const rowByCaseId = new Map(rows.map((row) => [row.case_id, row]));

		// Group per row so several restored properties on one case
		// compose into a single rewrite.
		const nextByCaseId = new Map<string, RestoringProperties>();
		const restoredIds: string[] = [];
		const displaced: Array<{
			caseId: string;
			caseType: string;
			property: string;
			value: JsonValue;
			legacyTimeTag: boolean;
		}> = [];
		let kept = 0;
		for (const entry of entries) {
			const row = rowByCaseId.get(entry.case_id);
			if (row === undefined) {
				// The row vanished (cascade would have removed the entry
				// with it inside one transaction, but the id list can span
				// operations) — nothing to restore into.
				kept++;
				continue;
			}
			const next = nextByCaseId.get(entry.case_id) ?? {
				newProperties: row.properties,
				legacyTimeTags: row.legacy_time_tags,
			};
			const current = next.newProperties;
			const occupant = Object.hasOwn(current, entry.property)
				? current[entry.property]
				: undefined;
			const occupied = occupant !== undefined && occupant !== null;
			if (!opts.overwriteExisting && occupied) {
				// Automatic caller + a real value under the key: keep the
				// entry rather than clobber without a human decision.
				kept++;
				continue;
			}
			const restored = restoredAs(
				entry.case_type,
				entry.property,
				entry.original_value,
				entry.from_type,
			);
			if (restored === undefined) {
				kept++;
				continue;
			}
			const legacyTimeTag = next.legacyTimeTags[entry.property] === occupant;
			if (
				occupied &&
				(legacyTimeTag !== entry.legacy_time_tag ||
					!occupantRedundant(occupant, entry.original_value))
			) {
				displaced.push({
					caseId: entry.case_id,
					caseType: entry.case_type,
					property: entry.property,
					value: occupant as JsonValue,
					legacyTimeTag,
				});
			}
			nextByCaseId.set(
				entry.case_id,
				restoreParkedProperty(next, entry, restored.value),
			);
			restoredIds.push(entry.id);
		}

		if (nextByCaseId.size > 0) {
			await this.bulkUpdateProperties(trx, {
				appId,
				rows: [...nextByCaseId.entries()].map(([caseId, restored]) => ({
					caseId,
					...restored,
				})),
			});
		}
		if (restoredIds.length > 0) {
			await trx
				.deleteFrom("parked_case_values")
				.where("parked_case_values.app_id", "=", appId)
				.where("parked_case_values.id", "in", restoredIds)
				.execute();
		}
		if (displaced.length > 0) {
			// The displaced values land ARCHIVED (dismissed at birth):
			// recoverable under the Dismissed filter, but holding nothing
			// — the user just resolved this case, and a fresh active
			// entry would silently re-hold it. Both type slots carry the
			// property's CURRENT declared type (the displaced value lived
			// under it) — there is no transition, only a displacement.
			await trx
				.insertInto("parked_case_values")
				.values(
					displaced.map((d) => ({
						app_id: appId,
						case_id: d.caseId,
						case_type: d.caseType,
						property: d.property,
						original_value: JSON.stringify(d.value),
						legacy_time_tag: d.legacyTimeTag,
						reason: `displaced when the reviewed value was put back under '${d.property}'`,
						from_type: currentTypeOf(d.caseType, d.property) ?? "text",
						to_type: currentTypeOf(d.caseType, d.property) ?? "text",
						dismissed_at: new Date(),
					})),
				)
				.execute();
		}
		return { restored: restoredIds.length, kept, displaced: displaced.length };
	}

	async listParkedValues(args: {
		appId: string;
		caseType: string;
	}): Promise<ParkedValueEntry[]> {
		const projectId = this.requireProjectId();
		// REPEATABLE READ so the two statements — the entry list and the
		// schema read the standings are computed against — see one
		// snapshot (default READ COMMITTED snapshots per statement); the
		// write paths re-prove every verdict anyway, so this only keeps
		// the listing self-consistent. The `cases` join is the tenant
		// gate — an entry is only as visible as its row. No occupancy
		// read: an active entry HOLDS its case out of the running app,
		// so nothing can land a newer value in the parked slot.
		return await this.db
			.transaction()
			.setIsolationLevel("repeatable read")
			.execute(async (trx) => {
				const rows = await trx
					.selectFrom("parked_case_values as p")
					.innerJoin("cases as c", "c.case_id", "p.case_id")
					.selectAll("p")
					.select("c.case_name")
					.where("p.app_id", "=", args.appId)
					.where("p.case_type", "=", args.caseType)
					.where("c.project_id", "=", projectId)
					.orderBy("p.created_at", "desc")
					.orderBy("p.id", "desc")
					.execute();
				if (rows.length === 0) return [];
				const { classify } = await this.parkedValueFitClassifier(
					trx,
					args.appId,
					new Set(rows.map((row) => row.case_type)),
				);
				// `from_type`/`to_type` were written from typed tokens by
				// `bulkPark` — the only writer — so the read-side narrowing
				// trusts the column the same way `original_value` trusts
				// its jsonb shape.
				return rows.map((row) => ({
					id: row.id,
					caseId: row.case_id,
					caseName: row.case_name,
					caseType: row.case_type,
					property: row.property,
					originalValue: row.original_value,
					reason: row.reason,
					fromType: row.from_type as CasePropertyDataType,
					toType: row.to_type as CasePropertyDataType,
					createdAt: row.created_at,
					dismissedAt: row.dismissed_at,
					standing: classify(
						row.case_type,
						row.property,
						row.original_value,
						row.from_type,
					),
				}));
			});
	}

	async restoreParkedValues(args: {
		appId: string;
		ids: ReadonlyArray<string>;
	}): Promise<{ restored: number; kept: number; displaced: number }> {
		const projectId = this.requireProjectId();
		if (args.ids.length === 0) return { restored: 0, kept: 0, displaced: 0 };
		return await this.db.transaction().execute(async (trx) => {
			await this.authorizeMutation(trx, args.appId);
			await this.lockRelationshipWrites(trx, args.appId);
			// The `cases` join is the tenant gate; an id it filters out
			// (vanished row, foreign Project) counts as `kept`, exactly
			// like every other blocked entry — never touched, never
			// distinguished (the boundary stays structural).
			const entries = await trx
				.selectFrom("parked_case_values as p")
				.innerJoin("cases as c", "c.case_id", "p.case_id")
				.selectAll("p")
				.where("p.app_id", "=", args.appId)
				.where("p.id", "in", [...args.ids])
				// A DISMISSED entry has no direct way back to the case: its
				// case may be live again and its slot may hold a peer's
				// replacement, so a stale client's Put back must fall to
				// `kept` (the refreshed list explains), never overwrite.
				// Move back to review first — that re-holds the case and
				// re-offers Put back against fresh standings.
				.where("p.dismissed_at", "is", null)
				.where("c.project_id", "=", projectId)
				.execute();
			if (entries.length === 0) {
				return { restored: 0, kept: args.ids.length, displaced: 0 };
			}
			const result = await this.restoreEntries(trx, args.appId, entries, {
				overwriteExisting: true,
			});
			return {
				restored: result.restored,
				kept: result.kept + (args.ids.length - entries.length),
				displaced: result.displaced,
			};
		});
	}

	async setParkedValuesDismissed(args: {
		appId: string;
		ids: ReadonlyArray<string>;
		dismissed: boolean;
	}): Promise<number> {
		const projectId = this.requireProjectId();
		if (args.ids.length === 0) return 0;
		return await this.db.transaction().execute(async (trx) => {
			await this.authorizeMutation(trx, args.appId);
			await this.lockRelationshipWrites(trx, args.appId);
			const entries = await trx
				.selectFrom("parked_case_values as p")
				.innerJoin("cases as c", "c.case_id", "p.case_id")
				.select("c.case_type")
				.where("p.app_id", "=", args.appId)
				.where("p.id", "in", [...args.ids])
				.where("c.project_id", "=", projectId)
				.execute();
			if (entries.length === 0) return 0;
			await this.lockValidators(
				trx,
				args.appId,
				entries.map((entry) => entry.case_type),
			);
			const result = await trx
				.updateTable("parked_case_values as p")
				.set({ dismissed_at: args.dismissed ? new Date() : null })
				.where("p.app_id", "=", args.appId)
				.where("p.id", "in", [...args.ids])
				.where(({ exists, selectFrom }) =>
					exists(
						selectFrom("cases as c")
							.select("c.case_id")
							.whereRef("c.case_id", "=", "p.case_id")
							.where("c.project_id", "=", projectId),
					),
				)
				.executeTakeFirst();
			return Number(result.numUpdatedRows);
		});
	}

	async replaceParkedValue(args: {
		appId: string;
		id: string;
		value: JsonValue;
	}): Promise<void> {
		const projectId = this.requireProjectId();
		await this.db.transaction().execute(async (trx) => {
			await this.authorizeMutation(trx, args.appId);
			await this.lockRelationshipWrites(trx, args.appId);
			const discovered = await trx
				.selectFrom("parked_case_values as p")
				.innerJoin("cases as c", "c.case_id", "p.case_id")
				.select(["p.case_id", "c.case_type"])
				.where("p.app_id", "=", args.appId)
				.where("p.id", "=", args.id)
				.where("c.project_id", "=", projectId)
				.executeTakeFirst();
			if (discovered === undefined) {
				throw new ParkedValueNotFoundError(args.id);
			}
			await this.getValidator(args.appId, discovered.case_type, trx);
			const entry = await trx
				.selectFrom("parked_case_values as p")
				.innerJoin("cases as c", "c.case_id", "p.case_id")
				.select(["p.id", "p.case_id", "p.property", "c.case_type"])
				.where("p.app_id", "=", args.appId)
				.where("p.id", "=", args.id)
				.where("c.project_id", "=", projectId)
				.forUpdate("p")
				.executeTakeFirst();
			if (
				entry === undefined ||
				entry.case_type !== discovered.case_type ||
				entry.case_id !== discovered.case_id
			) {
				throw new ParkedValueNotFoundError(args.id);
			}
			await this.updateInTransaction(trx, {
				appId: args.appId,
				caseId: entry.case_id,
				patch: { properties: { [entry.property]: args.value } },
			});
			await trx
				.updateTable("parked_case_values")
				.set({ dismissed_at: new Date() })
				.where("id", "=", entry.id)
				.execute();
		});
	}

	/**
	 * Build the per-`(caseType, property)` fit classifier both restores
	 * and the review listing read: it loads the involved types'
	 * CURRENTLY-STORED schema rows inside the caller's transaction and
	 * strictly decodes their canonical Nova shape before compiling a
	 * per-property ajv validator on demand. `"fits"` is the only arm a
	 * restore proceeds on; `"undeclared"` covers only a property the
	 * canonical schema no longer declares or an absent schema row;
	 * malformed stored bytes throw rather than becoming a second format;
	 * `"blocked"` is a live declaration rejecting the value.
	 */
	private async parkedValueFitClassifier(
		trx: Transaction<Database>,
		appId: string,
		caseTypes: ReadonlySet<string>,
	): Promise<{
		classify: (
			caseType: string,
			property: string,
			value: unknown,
			fromType: string,
		) => "fits" | "blocked" | "undeclared";
		/** What a restore writes for a value that fits (`classify`'s
		 *  `"fits"`), else `undefined` (`parkedValueRestoredAs`). */
		restoredAs: (
			caseType: string,
			property: string,
			value: unknown,
			fromType: string,
		) => { readonly value: unknown } | undefined;
		/** The CURRENT declared type token for a property, from the same
		 *  stored schema the classifier validates against — `undefined`
		 *  only for an undeclared property or absent schema row. */
		currentTypeOf: (
			caseType: string,
			property: string,
		) => CasePropertyDataType | undefined;
	}> {
		const schemaRows = await trx
			.selectFrom("case_type_schemas")
			.select(["case_type", "schema"])
			.where("app_id", "=", appId)
			.where("case_type", "in", [...caseTypes].sort())
			.where("is_active", "=", true)
			.orderBy("case_type")
			.forShare()
			.execute();
		const schemasByType = new Map<string, DecodedStoredCaseSchema>();
		for (const row of schemaRows) {
			schemasByType.set(
				row.case_type,
				decodeStoredCaseSchema(appId, row.case_type, row.schema),
			);
		}
		const ajv = createCasePropertyValidator();
		const cache = new Map<string, ValidateFunction<unknown> | null>();
		const fitOf = (
			caseType: string,
			property: string,
			value: unknown,
			fromType: string,
		):
			| { readonly kind: "fits"; readonly value: unknown }
			| { readonly kind: "blocked" | "undeclared" } => {
			const key = `${caseType}\u0000${property}`;
			let validate = cache.get(key);
			if (validate === undefined) {
				const propSchema = ownRecordValue(
					schemasByType.get(caseType)?.schema.properties,
					property,
				);
				validate = propSchema === undefined ? null : ajv.compile(propSchema);
				cache.set(key, validate);
			}
			if (validate === null) return { kind: "undeclared" };
			const restored = parkedValueRestoredAs(
				value,
				fromType,
				schemasByType.get(caseType)?.dataTypes.get(property),
				validate,
			);
			return restored === undefined
				? { kind: "blocked" }
				: { kind: "fits", value: restored.value };
		};
		return {
			classify: (caseType, property, value, fromType) =>
				fitOf(caseType, property, value, fromType).kind,
			restoredAs: (caseType, property, value, fromType) => {
				const fitted = fitOf(caseType, property, value, fromType);
				return fitted.kind === "fits" ? { value: fitted.value } : undefined;
			},
			currentTypeOf: (caseType, property) =>
				schemasByType.get(caseType)?.dataTypes.get(property),
		};
	}

	/**
	 * Validate a candidate `properties` payload against the case
	 * type's JSON Schema. Throws on failure; returns on success.
	 *
	 * `executor` is the caller's WRITING transaction — required, not
	 * optional, for two structural reasons: the schema read's
	 * `FOR SHARE` must hold until the write commits (the write-vs-sync
	 * serialization contract on `getValidator`), and a `pg.Pool` with
	 * `max: 1` (the per-test harness's size) deadlocks if the read
	 * runs off-transaction while the pool's only connection is held
	 * by the in-flight transaction.
	 */
	private async validateProperties(args: {
		writtenProperties?: Readonly<Record<string, unknown>>;
		copiedCaseLeaves?: ReadonlySet<string>;
		appId: string;
		caseType: string;
		properties: Record<string, unknown>;
		executor: Transaction<Database>;
		neutralTextProperties?: ReadonlySet<string>;
	}): Promise<void> {
		let properties = args.properties;
		if (args.neutralTextProperties !== undefined) {
			const allowed = args.neutralTextProperties;
			const pairs = Object.entries(properties);
			assertNeutralTextProperties(
				args.appId,
				args.caseType,
				Object.fromEntries(pairs.filter(([key]) => allowed.has(key))),
				allowed,
			);
			properties = Object.fromEntries(
				pairs.filter(([key]) => !allowed.has(key)),
			);
			if (Object.keys(properties).length === 0) return;
		}
		const validator = await this.getValidator(
			args.appId,
			args.caseType,
			args.executor,
		);
		this.assertValidProperties(validator, { ...args, properties });
	}

	/**
	 * Run an already-fetched validator over a candidate document and
	 * project AJV's errors onto `CasePropertyFailure` so API routes
	 * get one consistent shape across per-row and bulk paths —
	 * `ajvErrorToCaseFailure` names the offending key on an
	 * `additionalProperties` failure (AJV's default message doesn't).
	 */
	private assertValidProperties(
		validator: ValidatorCacheEntry,
		args: {
			/** Present only when all other properties came from the locked case row. */
			writtenProperties?: Readonly<Record<string, unknown>>;
			copiedCaseLeaves?: ReadonlySet<string>;
			appId: string;
			caseType: string;
			properties: Record<string, unknown>;
		},
	): void {
		// A type change or a native untyped case leaf can put saved text under
		// a typed declaration. Explicit typed answers still pass validation.
		let candidate = args.properties;
		if (args.writtenProperties !== undefined || args.copiedCaseLeaves?.size) {
			for (const key of validator.lexicallyRetainedProperties) {
				if (
					typeof candidate[key] === "string" &&
					((args.writtenProperties !== undefined &&
						!Object.hasOwn(args.writtenProperties, key)) ||
						args.copiedCaseLeaves?.has(key))
				) {
					if (candidate === args.properties) candidate = { ...candidate };
					delete candidate[key];
				}
			}
		}
		const ok = validator.validate(candidate);
		if (!ok) {
			const failures = (validator.validate.errors ?? []).map(
				ajvErrorToCaseFailure,
			);
			throw new CasePropertiesValidationError(
				args.appId,
				args.caseType,
				failures,
			);
		}
	}

	/**
	 * Read the case-type JSON Schema and return a compiled ajv
	 * validator. Caches per `(appId, caseType, schemaJson)` — a
	 * schema row update automatically invalidates the cache because
	 * the JSON-stringified content changes.
	 *
	 * The read takes `FOR SHARE` on the schema row, held to the end
	 * of the caller's WRITING transaction — the writer half of the
	 * write-vs-sync serialization contract. `applySchemaChange` takes
	 * the same row `FOR UPDATE` before its Phase-A reshape, so a row
	 * write and a schema flip order strictly: a write that validated
	 * against the OLD schema commits before the sync's reshape scan
	 * runs (the scan sees its row), and a write that starts after the
	 * sync holds the lock validates against the NEW schema. Without
	 * the lock, a scalar row validated against the old schema could
	 * commit after the reshape's scan — permanently stranded under
	 * the flipped schema, with detection never firing again.
	 *
	 * Lock-ordering rule (deadlock-freedom): every transaction that
	 * takes both acquires the relationship advisory lock
	 * (`lockRelationshipWrites`) BEFORE this schema lock, and both
	 * before any `cases` row locks. The executor is therefore
	 * REQUIRED to be the caller's transaction — on a bare connection
	 * the lock would release at statement end and the contract above
	 * silently would not hold.
	 *
	 * Throws `SchemaNotSyncedError` when no schema row exists; the
	 * blueprint mutator must run `applySchemaChange` first so the
	 * row is materialized before any write reaches this validator.
	 */
	private getValidator(
		appId: string,
		caseType: string,
		executor: Transaction<Database>,
	): Promise<ValidatorCacheEntry>;
	private getValidator(
		appId: string,
		caseType: string,
		executor: Transaction<Database>,
		allowUndeclared: true,
	): Promise<ValidatorCacheEntry | undefined>;
	private async getValidator(
		appId: string,
		caseType: string,
		executor: Transaction<Database>,
		allowUndeclared = false,
	): Promise<ValidatorCacheEntry | undefined> {
		const row = await executor
			.selectFrom("case_type_schemas")
			.select(["schema", "linked_only"])
			.where("app_id", "=", appId)
			.where("case_type", "=", caseType)
			.where("is_active", "=", true)
			.forShare()
			.executeTakeFirst();
		if (row === undefined) {
			if (allowUndeclared) return undefined;
			throw new SchemaNotSyncedError(appId, caseType);
		}

		const schemaJson = JSON.stringify(row.schema);
		const cacheKey = `${appId}::${caseType}`;
		const cached = this.validatorCache.get(cacheKey);
		if (
			cached !== undefined &&
			cached.schemaJson === schemaJson &&
			cached.linkedOnly === row.linked_only
		) {
			return cached;
		}

		const decoded = decodeStoredCaseSchema(appId, caseType, row.schema);
		const validate = compileCasePropertyValidator(this.ajv, decoded.schema);
		const entry: ValidatorCacheEntry = {
			schemaJson,
			linkedOnly: row.linked_only,
			validate,
			declared: new Set(decoded.dataTypes.keys()),
			lexicallyRetainedProperties: new Set(
				[...decoded.dataTypes]
					.filter(([, type]) => acceptsRetainedCaseText(type))
					.map(([key]) => key),
			),
		};
		this.validatorCache.set(cacheKey, entry);
		return entry;
	}

	/** Centralized factory so schema-map + bindings defaults stay aligned across every predicate-compile site. */
	private buildPredicateContext(args: {
		db: Kysely<Database>;
		appId: string;
		caseType: string;
		schemas: ReadonlyMap<string, CaseType>;
		lookupTableSchemas?: PredicateCompileContext["lookupTableSchemas"];
		knownInputs?: PredicateCompileContext["knownInputs"];
		bindings: PredicateCompileContext["bindings"];
		/** Bound only by a read standing at a device — see `RestoreScope`. */
		restore?: RestoreScopeQuery;
		/** The predicate's reading — see `CaseFilterReading`. */
		reading: CaseFilterReading["filter"];
	}): PredicateCompileContext {
		return {
			reading: args.reading,
			db: subqueriesOf(args.db),
			appId: args.appId,
			projectId: this.requireProjectId(),
			anchorAlias: "c",
			currentCaseType: args.caseType,
			caseTypeSchemas: args.schemas,
			knownInputs: args.knownInputs,
			...(args.lookupTableSchemas === undefined
				? {}
				: { lookupTableSchemas: args.lookupTableSchemas }),
			...(args.restore === undefined
				? {}
				: { restrictToRestoreScope: args.restore.restrictEachRow }),
			bindings: args.bindings,
		};
	}

	/**
	 * Compile one worker's restore closure, or nothing when the caller did not
	 * ask for one. Absent is the whole tenant — see `RestoreScope`.
	 */
	private buildRestoreScopeFor(
		appId: string,
		scope: RestoreScope | undefined,
		db = this.db,
	): RestoreScopeQuery | undefined {
		return scope === undefined
			? undefined
			: buildRestoreScope(db, {
					appId,
					projectId: this.requireProjectId(),
					...scope,
				});
	}

	/** The searching worker's closure for a search population read; nothing
	 *  for any other read. A read is a device's or a search's, never both. */
	private searchPopulationHeldBy(
		args: Pick<QueryArgs, "appId" | "restoreScope" | "searchPopulation">,
		db = this.db,
	): RestoreScopeQuery | undefined {
		if (args.searchPopulation === undefined) return undefined;
		if (args.restoreScope !== undefined) {
			throw new Error(searchPopulationWithRestoreMessage("query"));
		}
		return this.buildRestoreScopeFor(
			args.appId,
			args.searchPopulation.heldBy,
			db,
		);
	}
}

function assertNeutralTextProperties(
	appId: string,
	caseType: string,
	properties: Readonly<Record<string, unknown>>,
	allowed: ReadonlySet<string>,
): void {
	const failures = Object.entries(properties).flatMap(([property, value]) =>
		allowed.has(property) && typeof value === "string"
			? []
			: [
					{
						path: `/${property}`,
						message:
							"This case type accepts the form's declared text properties.",
					},
				],
	);
	if (failures.length > 0)
		throw new CasePropertiesValidationError(appId, caseType, failures);
}

/**
 * Every case type a submission names up front, for the envelope's
 * sorted schema-lock acquisition: the followup/close module type, the own
 * arm's case type, each operation's declared type, implicit and guarded
 * assignments, retype and link targets, and the type each write through
 * an index reaches. For a bound case the update core also acquires
 * the schema lock for the actual type it discovers, just as `update` does.
 */
function submissionCaseTypes(args: ApplySubmissionArgs): string[] {
	const types = new Set<string>();
	const ordinary = args.ordinary;
	if (ordinary.kind === "followup" || ordinary.kind === "close") {
		types.add(ordinary.caseType);
		for (const type of ordinary.additionalCaseTypes ?? []) types.add(type);
	}
	const ownCase = args.operations?.ownCase;
	if (ownCase !== undefined) types.add(ownCase.caseType);
	for (const entry of args.operations?.operations ?? []) {
		if (entry.operation.caseType) types.add(entry.operation.caseType);
		// A shared entry can select a different type from the one the
		// physical form writes in its update or a following guard.
		if (entry.implicitType) types.add(entry.implicitType);
		if (entry.guardCaseType) types.add(entry.guardCaseType);
		if (entry.operation.retype !== undefined) {
			types.add(entry.operation.retype);
		}
		for (const link of entry.operation.links ?? []) {
			if (link.targetType) types.add(link.targetType);
			if (typeof link.nativeIndex === "object")
				types.add(link.nativeIndex.lookupType);
		}
		for (const caseType of entry.parentUserCaseTypes ?? []) types.add(caseType);
		for (const caseType of entry.viaCaseTypes?.values() ?? []) {
			types.add(caseType);
		}
	}
	return [...types];
}

/**
 * The submission's post-write rows as the submitting device holds them:
 * where CommCare HQ's server copied a saved `hq_user_id` into a case's
 * external id, the device keeps the external id it had
 * (`submissionEnvelope.ts::DeviceExternalIds`) until its next sync.
 */
function assertFlatCloseCaseBytes(patch: DeviceCaseDatabase): void {
	if (Buffer.byteLength(JSON.stringify(patch), "utf8") > FLAT_CLOSE_CASE_BYTES)
		throw new FlatClosePayloadTooLargeError();
}

/** An ordinary case ID can still have local text or links that the server
 * will restore differently. Pin those rows in the same authenticated journal
 * used for lexical ID aliases. */
function markUnrestoredCaseRows(
	patch: DeviceCaseDatabase,
	restored: DeviceCaseDatabase,
): readonly CaseRow[] {
	const byId = new Map(restored.rows.map((row) => [row.case_id, row]));
	const byCase = (indices: DeviceCaseDatabase["indices"]) => {
		const links = new Map<string, Map<string, string>>();
		for (const edge of indices) {
			const current = links.get(edge.case_id) ?? new Map<string, string>();
			current.set(edge.identifier, aliasLinkDigest(edge));
			links.set(edge.case_id, current);
		}
		return links;
	};
	const localLinks = byCase(patch.indices);
	const serverLinks = byCase(restored.indices);
	return patch.rows.map((row) => {
		const received = byId.get(row.case_id);
		if (received === undefined) return row;
		const {
			deviceDiffersFromRestore: _previous,
			deviceLocalOpenedOn: _localOpened,
			deviceLocalModifiedOn: _localModified,
			...local
		} = row;
		return row.deviceLocalOpenedOn ||
			row.deviceLocalModifiedOn ||
			!isDeepStrictEqual(local, received) ||
			!isDeepStrictEqual(
				localLinks.get(row.case_id),
				serverLinks.get(row.case_id),
			)
			? { ...row, deviceDiffersFromRestore: true }
			: row;
	});
}

/** Restore the device's own case IDs and edges before sealing the receipt. */
function applyReceivedCaseDevicePatch(
	base: DeviceCaseDatabase,
	opening: DeviceCaseDatabase | undefined,
	received: ReceivedCaseDevicePatch,
): DeviceCaseDatabase {
	const rows = new Map(base.rows.map((row) => [row.case_id, row]));
	const replacedIds = new Set(received.rows.map((row) => row.case_id));
	for (const row of received.rows) rows.set(row.case_id, row);

	const edges = new Map<
		string,
		Map<string, DeviceCaseDatabase["indices"][number]>
	>();
	const add = (edge: DeviceCaseDatabase["indices"][number]) => {
		let forCase = edges.get(edge.case_id);
		if (forCase === undefined) {
			forCase = new Map();
			edges.set(edge.case_id, forCase);
		}
		forCase.set(edge.identifier, edge);
	};
	for (const edge of base.indices) {
		if (!replacedIds.has(edge.case_id)) add(edge);
	}
	for (const edge of opening?.indices ?? []) {
		if (replacedIds.has(edge.case_id)) add(edge);
	}
	for (const { caseId, identifier, edge } of received.indices) {
		edges.get(caseId)?.delete(identifier);
		if (edge !== null) add(edge);
		if (identifier === "parent") {
			const source = rows.get(caseId);
			if (source)
				rows.set(caseId, {
					...source,
					parent_case_id: edge?.ancestor_id ?? null,
				});
		}
	}
	return {
		...base,
		rows: [...rows.values()],
		indices: [...edges.values()].flatMap((forCase) => [...forCase.values()]),
		...(received.unsynced.length > 0 && {
			unsyncedReceivedCaseIds: received.unsynced,
		}),
	};
}

/** Apply the submitted leaves to the device record, using the signed opening when supplied. The server
 * might know newer values and edges the worker will learn on the next sync. */
function projectDeviceWrites(
	patch: DeviceCaseDatabase,
	openedRows: ReadonlyMap<string, CaseRow>,
	indices: DeviceCaseDatabase["indices"],
	changes: ReadonlyMap<string, DeviceCaseWrites>,
	deviceWorker?: string,
): DeviceCaseDatabase {
	const opening = new Map(openedRows);
	if (deviceWorker !== undefined)
		for (const row of patch.rows) {
			const writes = changes.get(row.case_id);
			if (writes?.created === undefined || opening.has(row.case_id)) continue;
			// HQ can merge a keyed create onto a case it received after entry.
			// Core creates a fresh record if this device has never seen its ID.
			opening.set(row.case_id, {
				case_id: row.case_id,
				app_id: row.app_id,
				case_type: row.case_type,
				case_name: row.case_name,
				owner_id: deviceWorker,
				modified_by: null,
				status: "open",
				opened_on: row.opened_on,
				modified_on: row.modified_on,
				closed_on: null,
				external_id: null,
				location_id: null,
				parent_case_id: null,
				properties: {},
				deviceLocalOpenedOn: true,
			});
		}
	const preservesEdge = ({
		case_id,
		identifier,
	}: DeviceCaseDatabase["indices"][number]) =>
		opening.has(case_id) &&
		changes.get(case_id)?.indices.has(identifier) !== true;
	const changedEdges = new Map<
		string,
		Map<string, DeviceCaseDatabase["indices"][number]>
	>();
	for (const edge of patch.indices) {
		if (
			changes.get(edge.case_id)?.indices.has(edge.identifier) !== true ||
			!opening.has(edge.case_id)
		)
			continue;
		let byIdentifier = changedEdges.get(edge.case_id);
		if (byIdentifier === undefined) {
			byIdentifier = new Map();
			changedEdges.set(edge.case_id, byIdentifier);
		}
		byIdentifier.set(edge.identifier, edge);
	}
	return {
		...patch,
		rows: patch.rows.map((after) => {
			const writes = changes.get(after.case_id);
			if (writes === undefined) return after;
			const before = opening.get(after.case_id) ?? after;
			const properties = { ...before.properties };
			const savedProperties = { ...before.saved_case_properties };
			for (const key of writes.savedProperties) {
				const value = after.saved_case_properties?.[key];
				if (value !== undefined) savedProperties[key] = value;
			}
			const legacyTimeTags = { ...before.legacy_time_tags };
			for (const key of writes.properties) {
				delete legacyTimeTags[key];
				if (Object.hasOwn(after.properties, key))
					properties[key] = after.properties[key];
				else if (key === "userid") delete properties[key];
				// The SQL schema can clear a typed storage value. Core still
				// records the submitted empty element as a present empty key.
				else properties[key] = "";
			}
			return {
				...before,
				...Object.fromEntries(
					[...writes.columns].map((key) => [key, after[key]]),
				),
				modified_on: after.modified_on,
				...(writes.columns.has("opened_on") && {
					deviceLocalOpenedOn: after.deviceLocalOpenedOn,
					deviceInvalidOpenedOn: after.deviceInvalidOpenedOn,
				}),
				...(after.deviceEmptyExternalId && {
					deviceEmptyExternalId: true as const,
				}),
				...(after.deviceEmptyLocationId && {
					deviceEmptyLocationId: true as const,
				}),
				...(after.deviceLocalModifiedOn && {
					deviceLocalModifiedOn: true as const,
				}),
				properties,
				...(Object.keys(savedProperties).length > 0 && {
					saved_case_properties: savedProperties,
				}),
				...(before.legacy_time_tags !== undefined && {
					legacy_time_tags: legacyTimeTags,
				}),
			};
		}),
		indices: [
			...patch.indices.filter((edge) => !opening.has(edge.case_id)),
			...indices.filter(preservesEdge),
			...[...changedEdges].flatMap(([caseId, edges]) => {
				const ordered = changes.get(caseId)?.indices ?? [];
				return [...ordered].flatMap((identifier) => {
					const edge = edges.get(identifier);
					return edge === undefined ? [] : [edge];
				});
			}),
		],
	};
}

function deviceTime(at: string | undefined, submittedOn: Date | undefined) {
	return at === undefined ? submittedOn : new Date(at);
}

function devicePatch(
	patch: DeviceCaseDatabase,
	deviceExternalIds: ReadonlyMap<string, string | null>,
	devicePropertySpellings: ReadonlyMap<
		string,
		Readonly<Record<string, string | string[]>>
	>,
	deviceOwners: ReadonlyMap<string, DeviceOwner>,
	opening: ReadonlyMap<string, CaseRow>,
	changes: ReadonlyMap<string, DeviceCaseWrites>,
	deviceCaseIdLeaves: ReadonlySet<string>,
	deviceTimes: ReadonlyMap<string, DeviceCaseTimes>,
	locallyOpenedIds: ReadonlySet<string>,
	submittedOn: Date | undefined,
	deviceUnchangedTimes: ReadonlyMap<string, Date | null>,
): DeviceCaseDatabase {
	if (
		!deviceOwners.size &&
		!deviceExternalIds.size &&
		!devicePropertySpellings.size &&
		!deviceCaseIdLeaves.size &&
		!deviceTimes.size &&
		!deviceUnchangedTimes.size
	)
		return patch;
	return {
		...patch,
		rows: patch.rows.map((row) => {
			const owner = deviceOwners.get(row.case_id);
			const external = deviceExternalIds.get(row.case_id);
			const spellings = devicePropertySpellings.get(row.case_id);
			const {
				case_name: submittedName,
				case_type: submittedType,
				location_id: submittedLocation,
				external_id: _externalId,
				owner_id: _ownerId,
				status: savedStatus,
				last_modified: savedLastModified,
				...propertySpellings
			} = spellings ?? {};
			const columns = changes.get(row.case_id)?.columns;
			const needsCaseId =
				deviceCaseIdLeaves.has(row.case_id) &&
				!Object.hasOwn(row.properties, "case-id");
			const times = deviceTimes.get(row.case_id);
			const modifiedOn =
				times === undefined
					? deviceUnchangedTimes.get(row.case_id)
					: deviceTime(times.modifiedAt, submittedOn);
			const locallyOpened = locallyOpenedIds.has(row.case_id);
			if (
				owner === undefined &&
				external === undefined &&
				spellings === undefined &&
				!needsCaseId &&
				modifiedOn === undefined
			)
				return row;
			// Core uses one slot for the owner attribute and the userid child.
			// An explicit blank remains a present child before the next restore.
			const suppliesUser =
				owner &&
				(owner.storedUser !== undefined ||
					owner.value === "" ||
					Object.hasOwn(
						(opening.get(row.case_id) ?? row).properties,
						"userid",
					) ||
					Object.hasOwn(row.properties, "userid"));
			return {
				...row,
				...(times?.openedByWrite !== undefined
					? {
							opened_on:
								times.openedByWrite === null
									? null
									: new Date(times.openedByWrite),
							deviceLocalOpenedOn: undefined,
							deviceInvalidOpenedOn:
								times.openedByWrite === null ? true : undefined,
						}
					: locallyOpened && {
							opened_on:
								deviceTime(times?.openedByCreate?.at, submittedOn) ??
								row.opened_on,
							deviceLocalOpenedOn: true as const,
							deviceInvalidOpenedOn: undefined,
						}),
				...(modifiedOn !== undefined && { modified_on: modifiedOn }),
				...(times !== undefined &&
					modifiedOn !== undefined && {
						deviceLocalModifiedOn: true as const,
					}),
				...(times?.closedByBlock !== undefined && {
					closed_on:
						deviceTime(times.closedByBlock.at, submittedOn) ?? row.closed_on,
				}),
				...(external !== undefined && { external_id: external }),
				...(typeof submittedName === "string" && { case_name: submittedName }),
				...(typeof submittedType === "string" && { case_type: submittedType }),
				...((typeof savedStatus === "string" ||
					typeof savedLastModified === "string") && {
					saved_case_properties: {
						...row.saved_case_properties,
						...(typeof savedStatus === "string" && { status: savedStatus }),
						...(typeof savedLastModified === "string" && {
							last_modified: savedLastModified,
						}),
					},
				}),
				...(typeof submittedLocation === "string" && {
					location_id: submittedLocation,
				}),
				...(columns?.has("external_id") &&
					(external === undefined ? row.external_id : external) === "" && {
						deviceEmptyExternalId: true as const,
					}),
				...(columns?.has("location_id") &&
					(typeof submittedLocation === "string"
						? submittedLocation
						: row.location_id) === "" && {
						deviceEmptyLocationId: true as const,
					}),
				...(owner && {
					owner_id: owner.value,
					...(!owner.value && { modified_by: null }),
				}),
				...((needsCaseId || suppliesUser || spellings !== undefined) && {
					properties: {
						...row.properties,
						...propertySpellings,
						...(needsCaseId && { "case-id": "" }),
						...(suppliesUser && {
							userid: owner.storedUser ?? owner.value ?? "",
						}),
					},
				}),
			};
		}),
	};
}

/**
 * Strip the bound-tenant `project_id` off a raw `cases` row. It is the
 * tenant scoping key the store filters on, NOT part of the `CaseRow`
 * contract (`Omit<Selectable<CasesTable>, "project_id">`), and must
 * never reach a consumer or cross the wire. Destructured (not deleted
 * after a spread) so the result keeps a fast V8 hidden class. EVERY
 * `selectAll("c")` read path routes its rows through this — `query` and
 * `traverse`'s self arm; the explicit-projection paths (`traverse`'s
 * relation-walk arms, `compileRelationPath`'s leaf builders) already omit
 * `project_id` by listing columns.
 */
function publicCaseRow<T extends object>(
	row: T,
): Omit<
	T,
	PrivateCaseColumn | "legacy_time_tags" | "__nova_device_case_metadata"
> &
	Pick<CaseRow, "legacy_time_tags"> {
	const {
		project_id: _project,
		index_history_complete: _complete,
		cleared_index_identifiers: _clears,
		worker_profile_origin_id: _workerProfileOrigin,
		legacy_time_tags,
		__nova_device_case_metadata: device,
		...visible
	} = row as T &
		Partial<Record<PrivateCaseColumn, unknown>> &
		Pick<CaseRow, "legacy_time_tags"> & {
			readonly __nova_device_case_metadata?: DeviceCaseReadMetadata | null;
		};
	const properties = (row as { properties?: JsonObject }).properties;
	const liveClockTags = Object.entries(legacy_time_tags ?? {}).filter(
		([key, value]) => properties?.[key] === value,
	);
	return {
		...visible,
		...device,
		...(liveClockTags.length > 0 && {
			legacy_time_tags: Object.fromEntries(liveClockTags),
		}),
	};
}

/**
 * The creation-time stamps every INSERT carries unless the caller supplied
 * its own values: `opened_on` and `modified_on` both default to the insert's
 * server time. This mirrors CommCare's own case lifecycle — a device sets
 * `date_opened` AND `last_modified` the moment a case is created
 * (`commcare-core .../cases/model/Case.java` constructor), and the casedb
 * exposes both locally with no sync involved — so the standard-name projections
 * (`date_opened` → `opened_on`, `last_modified` → `modified_on`) resolve to
 * real values on a freshly registered case, exactly as they would on a
 * device. `update`/`close` keep re-stamping `modified_on` on every write.
 * `?? sql\`now()\`` (not spread-if-present) so an explicit caller value —
 * a future importer carrying device timestamps — always wins.
 */
function creationStamps(
	row: CaseInsert,
): Pick<InsertObject<Database, "cases">, "opened_on" | "modified_on"> {
	return {
		opened_on: row.opened_on ?? sql<Date>`now()`,
		modified_on: row.modified_on ?? sql<Date>`now()`,
	};
}

/**
 * Normalize a writable case-row scalar exactly as CommCare Core does before
 * any Postgres write. Java/JavaScript string length is UTF-16 code units.
 */
function normalizedCaseScalar(
	property: "case_name" | "external_id" | "location_id",
	value: string,
	blank: "allow" | "reject",
): string {
	const prepared = prepareCaseScalarTextValue(value, blank);
	if (prepared.ok) return prepared.value;
	throw new Error(
		`Case scalar "${property}" is ${prepared.reason === "blank" ? "blank after boundary U+0000..U+0020 code units are removed" : "longer than 255 UTF-16 code units"}.`,
	);
}

/**
 * Parse a JSONB write-side input into a JS object. Kysely's
 * `JSONColumnType` accepts a JSON string on insert; helpers need
 * to cope with either form. Typical callers pass a string; tests
 * and the `update` merge path pass an object — both converge here.
 */
function parseJsonbInput(value: unknown): Record<string, unknown> {
	if (value === null || value === undefined) {
		return {};
	}
	if (typeof value === "string") {
		let parsed: unknown;
		try {
			parsed = JSON.parse(value);
		} catch (err) {
			throw new Error(
				compilerBugMessage({
					where: "case-store.parseJsonbInput",
					invariant:
						"input string is not parseable JSON, but every CaseStore caller stringifies through `JSON.stringify` before passing the payload here",
					detail: `Underlying parser message: ${err instanceof Error ? err.message : String(err)}\n\nHint: trace the caller's stringify path, a serializer that produces non-JSON text (a stray sentinel, a non-stringifiable type) is the structural cause.`,
				}),
			);
		}
		if (
			parsed !== null &&
			typeof parsed === "object" &&
			!Array.isArray(parsed)
		) {
			return parsed as Record<string, unknown>;
		}
		throw new Error(
			compilerBugMessage({
				where: "case-store.parseJsonbInput",
				invariant:
					"input string parses as JSON but the parsed value is not a JSON object",
				detail: `Got: ${JSON.stringify(parsed)}\n\nThe \`cases.properties\` column stores a JSONB object; primitives, arrays, and \`null\` at the document root are not admissible. Hint: confirm the caller's stringify path produces an object literal.`,
			}),
		);
	}
	if (typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	throw new Error(
		compilerBugMessage({
			where: "case-store.parseJsonbInput",
			invariant: `unexpected JSONB input shape \`${typeof value}\`; the type contract admits only \`JsonObject | string | null | undefined\``,
			detail:
				"Hint: the `CaseInsert.properties` / `CaseUpdate.properties` slot widens to `JsonObject | string | undefined`; reaching this throw means a runtime value bypassed the type system (e.g., an array or a primitive at the JSONB document root).",
		}),
	);
}

/**
 * One property whose stored value shape must flip to match a
 * newly-derived schema. `toType` names the `tryCastValue` arm that
 * performs the TOTAL rewrite: `multi_select` reads the case text's tokens;
 * `single_select` space-joins an array (the
 * XForms convention — the same total rewrite for any unconstrained
 * string target).
 */
interface ShapeFlip {
	property: string;
	toType: "multi_select" | "single_select";
}

/**
 * One property whose stored values must CAST into a differently-typed
 * declaration (the write-time retype detection). `fromType` is the
 * stored schema's data-type reading (drives the stale-index pre-drop
 * and the park reason); `toType` drives `tryCastValue`.
 */
interface DetectedRetype {
	property: string;
	fromType: CasePropertyDataType;
	toType: CasePropertyDataType;
}

/** The two per-property migration families a schema diff can name. */
interface PropertyTransitions {
	flips: ShapeFlip[];
	retypes: DetectedRetype[];
	/**
	 * Properties whose declared type CHANGED but whose stored values all
	 * already conform (`castIsIdentityWidening`) — no row rewrite runs,
	 * yet the type change must still scope the winning sync's parked-
	 * value restore: a date→text convert-back is exactly as much a
	 * "convert the property back and the values return" transition as
	 * the int→text one that rewrites rows. Carries the transition pair
	 * (same shape as a retype) so the restore knows both source and destination.
	 */
	widenings: DetectedRetype[];
}

/**
 * Whether an occupying value carries nothing the restored original
 * doesn't already contain — equal values, or a multi-select occupant
 * that is a subset of the original's selections (the narrow-options
 * flush keeps SURVIVORS on the row, and survivors ⊆ original by
 * construction). A redundant occupant is overwritten without an
 * archive entry; anything else a put back displaces gets one.
 */
function occupantRedundant(occupant: unknown, original: unknown): boolean {
	if (JSON.stringify(occupant) === JSON.stringify(original)) return true;
	return (
		Array.isArray(occupant) &&
		Array.isArray(original) &&
		occupant.length > 0 &&
		occupant.every((element) => original.includes(element))
	);
}

/**
 * A transition every stored value ALREADY satisfies — the destination
 * schema is a superset of the source's and reads each value as the same
 * text, so rows need no rewrite and detection skips it: every
 * temporal/geopoint value is a plain string, as are text and single-choice
 * values in each other's declarations. A whole number to a decimal is no
 * such widening: the decimal declaration reads a stored `7` as `7.0`, so
 * that retype keeps each number as the text it read (`normalizeValueForType`).
 */
function castIsIdentityWidening(
	fromType: CasePropertyDataType,
	toType: CasePropertyDataType,
): boolean {
	if (toType === "text") {
		return (
			fromType === "date" ||
			fromType === "time" ||
			fromType === "datetime" ||
			fromType === "geopoint" ||
			// text ⇄ single_select differ only by the generator's annotation
			// keyword — both are UNCONSTRAINED strings, so every stored
			// value already conforms in either direction and a rewrite
			// would only churn `modified_on`.
			fromType === "single_select"
		);
	}
	if (toType === "single_select") {
		// A select's validation shape is an unconstrained string (no
		// enum), so every string-shaped source already conforms — the
		// same set the `text` target accepts.
		return (
			fromType === "text" ||
			fromType === "date" ||
			fromType === "time" ||
			fromType === "datetime" ||
			fromType === "geopoint"
		);
	}
	return false;
}

/**
 * Diff the stored schema document against the newly-derived one and
 * classify every same-name property whose validation semantics
 * changed into one of two migration families:
 *
 *   - `flips` — the TOTAL string↔array rewrites (the select
 *     single↔multi conversion as the case store sees it): a stored
 *     string is read as its choice tokens; a stored array space-joins
 *     into an UNCONSTRAINED string target (the XForms convention). No
 *     value can fail these.
 *   - `retypes` — every other semantic change (a `format` keyword
 *     appearing or changing, string→integer, array→date, …): each
 *     row's value attempts `tryCastValue` into the new type and PARKS
 *     when no faithful cast exists. An array target from a NUMERIC
 *     source lands here rather than in `flips` because it requires
 *     the typed conversion policy rather than string/array reshaping.
 *
 * Identity WIDENINGS (temporal/geopoint→text,
 * text⇄single_select) are skipped — every stored value already
 * satisfies the destination schema, so a rewrite would only churn
 * `modified_on`. `text` and `single_select` share one VALIDATION
 * shape but distinct tokens (the generator's `x-novaDataType`
 * annotation, required by the canonical decoder), so a select's park
 * records its authored type while flips between the two still
 * migrate nothing.
 *
 * The stored schema has already passed the exact canonical decoder; malformed
 * or pre-cutover shapes throw before classification. `exclude` names the
 * property a caller-intent `retype` /
 * `narrow-options` migration already owns in the same call, so its
 * rows aren't rewritten twice. Matching is same-name only: a rename
 * is indistinguishable from remove+add at this layer and never
 * reports (the rename arm owns its keys — including casting values
 * INTO its destinations — while a merge-rename destination's
 * OWN-population type change still surfaces here as a retype, which
 * runs before the rename arm and composes with its conflict rule). An absent
 * schema row alone yields no transitions because there is no prior population
 * contract to migrate.
 */
function detectPropertyTransitions(
	stored: DecodedStoredCaseSchema | undefined,
	next: CaseType,
	exclude: string | undefined,
): PropertyTransitions {
	const none: PropertyTransitions = { flips: [], retypes: [], widenings: [] };
	if (stored === undefined) return none;

	const flips: ShapeFlip[] = [];
	const retypes: DetectedRetype[] = [];
	const widenings: DetectedRetype[] = [];
	for (const nextProperty of next.properties) {
		const name = nextProperty.name;
		if (CASE_SCALAR_PROPERTY_NAMES.has(name)) continue;
		if (name === exclude) continue;
		const fromType = stored.dataTypes.get(name);
		if (fromType === undefined) continue;
		const toType = nextProperty.data_type ?? "text";
		if (fromType === toType) continue;
		if (castIsIdentityWidening(fromType, toType)) {
			widenings.push({ property: name, fromType, toType });
			continue;
		}
		const fromIsString =
			fromType !== "int" &&
			fromType !== "decimal" &&
			fromType !== "multi_select";
		if (toType === "multi_select" && fromIsString) {
			flips.push({ property: name, toType: "multi_select" });
		} else if (
			fromType === "multi_select" &&
			(toType === "text" || toType === "single_select")
		) {
			flips.push({ property: name, toType: "single_select" });
		} else {
			retypes.push({ property: name, fromType, toType });
		}
	}
	return { flips, retypes, widenings };
}

/** Cast result for a per-row migration's cast attempt. */
type CastResult = { ok: true; value: unknown } | { ok: false; reason: string };

/** One value a migration could not carry — becomes a `parked_case_values` row. */
interface ParkEntry {
	caseId: string;
	caseType: string;
	property: string;
	value: JsonValue;
	legacyTimeTag: boolean;
	reason: string;
	/**
	 * The transition the park happened under, captured here because
	 * nothing else records the FROM side once the schema has moved on.
	 * A narrow-options park carries its select type on both sides.
	 */
	fromType: CasePropertyDataType;
	toType: CasePropertyDataType;
}

interface RestoringProperties {
	readonly newProperties: JsonObject;
	readonly legacyTimeTags: Record<string, string>;
}

function restoreParkedProperty(
	next: RestoringProperties,
	entry: Pick<
		Selectable<ParkedCaseValuesTable>,
		"property" | "original_value" | "legacy_time_tag"
	>,
	value: unknown,
): RestoringProperties {
	const { property, original_value, legacy_time_tag } = entry;
	const legacyTimeTags = { ...next.legacyTimeTags };
	// The tag names the clock of the text it was parked with, so it returns
	// only with that same text.
	if (
		legacy_time_tag &&
		typeof original_value === "string" &&
		value === original_value
	) {
		legacyTimeTags[property] = original_value;
	} else {
		delete legacyTimeTags[property];
	}
	return {
		newProperties: { ...next.newProperties, [property]: value as JsonValue },
		legacyTimeTags,
	};
}

/** A shallow copy of `source` without `key` — the row-side half of a park/drop. */
function withoutKey(source: JsonObject, key: string): JsonObject {
	const { [key]: _dropped, ...rest } = source;
	return rest;
}

/** How many uncastable values `conversionImpact` returns as samples —
 *  enough for a consent surface to show what would be set aside
 *  without shipping the whole failing population. */
const CONVERSION_IMPACT_SAMPLE_CAP = 3;

/** A retype to choices uses the displayed clock for a tagged legacy time. */
function castStoredRetype(
	row: Pick<CaseRow, "legacy_time_tags">,
	property: string,
	value: JsonValue,
	toType: CasePropertyDataType,
	fromType: CasePropertyDataType | undefined,
): CastResult {
	const input =
		toType === "multi_select"
			? restoredLegacyWallClock(row, property, value)
			: value;
	return tryCastValue(input, toType, fromType);
}

/**
 * Per-data-type conformance validators for cast outputs, compiled
 * once from the SAME `schemaForDataType` shapes the row validator
 * embeds. `tryCastValue`'s contract is that an `ok` value ALWAYS
 * validates under the destination property's schema, and delegating
 * the final check to ajv makes that structural — a keyword added to
 * the schema generator tightens the casts automatically instead of
 * drifting (the pre-conformance datetime arm accepted values the
 * `format: "date-time"` keyword then rejected on the row's next
 * write).
 */
const castConformance = (() => {
	const ajv = createCasePropertyValidator();
	const cache = new Map<CasePropertyDataType, ValidateFunction<unknown>>();
	return (dataType: CasePropertyDataType): ValidateFunction<unknown> => {
		let validate = cache.get(dataType);
		if (validate === undefined) {
			validate = ajv.compile(schemaForDataType(dataType));
			cache.set(dataType, validate);
		}
		return validate;
	};
})();

/**
 * Try to cast a stored value to a new property data type during a
 * per-row migration (the write-time retype detection, the explicit
 * `retype` arm, and the rename arm's destination cast). Failure
 * `reason`s flow into `parked_case_values.reason` and the report's
 * `failureReasons`. Exhaustive over `CasePropertyDataType`.
 *
 * Two-stage: NORMALIZE into the type's canonical shape, then PROVE
 * conformance against `schemaForDataType` via ajv — `ok` therefore
 * guarantees the value survives the row's next merged-document
 * validation. The temporal truncation/extension arms lean on a
 * stored-data invariant: every write validates against the
 * then-stored schema, so a stored temporal value is schema-canonical
 * for its stored type (a datetime always looks like
 * `YYYY-MM-DDTHH:MM:SS[.sss]Z|±hh:mm`).
 */
function tryCastValue(
	value: unknown,
	toType: CasePropertyDataType,
	fromType?: CasePropertyDataType,
): CastResult {
	// Text a whole-number declaration already held (a retained or copied
	// case value) is text CommCare kept, and a decimal declaration holds it
	// as the whole-number one did: this retype never sets a value aside
	// (`casePropertyTypes.ts::castCanFail`).
	if (typeof value === "string" && fromType === "int" && toType === "decimal")
		return { ok: true, value: numberReadAs(value, toType) ?? value };
	const candidate = normalizeValueForType(value, toType, fromType);
	if (!candidate.ok) return candidate;
	// A number kept as the text the device read is held for the number it
	// spells, as a submitted or retained number leaf is
	// (`assertValidProperties`): a whole number's text for a whole number
	// within the declaration's range.
	// An explicit clear stays the empty text every declaration holds.
	const conforming =
		typeof candidate.value !== "string" || candidate.value === ""
			? candidate.value
			: toType === "decimal"
				? Number(candidate.value.trim())
				: toType === "int"
					? exactWholeDecimal(candidate.value.trim())
					: candidate.value;
	if (!castConformance(toType)(conforming)) {
		return {
			ok: false,
			reason: `value ${JSON.stringify(value)} normalized to ${JSON.stringify(candidate.value)}, which the \`${toType}\` schema still rejects`,
		};
	}
	return candidate;
}

/**
 * The number a whole-number or decimal declaration stores for `text`, when
 * the device reads that number back as exactly `text`
 * (`restoredCasePropertyText`): `30` for `30` under either declaration's
 * whole-number reading, `42` for a decimal's `42.0`. Text it would read
 * otherwise (`007`, ` 7 `, a whole number's `7.0`, a decimal's `-0.0`, which
 * the row's JSON keeps as `0`) has no such number.
 */
function numberReadAs(
	text: string,
	type: "int" | "decimal",
): number | undefined {
	const trimmed = text.trim();
	if (trimmed === "" || trimmed !== text) return undefined;
	const number = Number(trimmed);
	if (!Number.isFinite(number)) return undefined;
	if (type === "int" && !Number.isInteger(number)) return undefined;
	/* The number the row holds is the one its JSON keeps: JSON has no
	 * negative zero, so `-0.0` would come back as `0` and read `0.0`. */
	const kept = JSON.parse(JSON.stringify(number)) as number;
	return restoredCasePropertyText(kept, type) === text ? kept : undefined;
}

/**
 * The normalization half of `tryCastValue`: produce the destination
 * type's canonical shape where a faithful transformation exists, or
 * fail with the reason there is none. Deliberately does NOT prove
 * conformance — `tryCastValue` runs the ajv check over every `ok`
 * result, so garbage that merely LOOKS shaped (a `2026-13-40` date)
 * still fails, with the schema as the single authority.
 */
function normalizeValueForType(
	value: unknown,
	toType: CasePropertyDataType,
	fromType?: CasePropertyDataType,
): CastResult {
	if (value === "" || (Array.isArray(value) && value.length === 0)) {
		return { ok: true, value: toType === "multi_select" ? [] : "" };
	}
	// The text the worker's device reads for the stored value under its
	// current declaration (`restoredCasePropertyText`): a multi-select's
	// choices joined by spaces, and a number under a decimal declaration in
	// Java's double spelling (`7.0`, `1.0E7`). CommCare keeps a case property
	// as that text whatever Nova declares, so every string-target arm below
	// keeps it, and a retype never changes what a worker reads.
	const stringValue =
		typeof value === "string"
			? value
			: restoredCasePropertyText(value as JsonValue, fromType);

	if (stringValue === "")
		return { ok: true, value: toType === "multi_select" ? [] : "" };

	switch (toType) {
		case "text":
		case "single_select":
			return { ok: true, value: stringValue };
		case "geopoint":
			return { ok: true, value: stringValue.trim() };
		case "int": {
			if (exactWholeDecimal(stringValue.trim()) === undefined) {
				return {
					ok: false,
					reason: `value ${JSON.stringify(stringValue)} is not a whole number`,
				};
			}
			// The number the whole-number declaration reads as the same text
			// is stored as that number (`30` for text `30`). Any other value
			// keeps the text the worker read: a decimal's `7` read `7.0`, and a
			// text `007` read `007`. int4 range enforcement is the conformance
			// check's job — `schemaForDataType` bounds the integer schema to int4.
			return {
				ok: true,
				value: numberReadAs(stringValue, toType) ?? stringValue,
			};
		}
		case "decimal": {
			const trimmed = stringValue.trim();
			const parsed = trimmed === "" ? Number.NaN : Number(trimmed);
			if (!Number.isFinite(parsed)) {
				return {
					ok: false,
					reason: `value ${JSON.stringify(stringValue)} is not a number`,
				};
			}
			// The number the decimal declaration reads as the same text is
			// stored as that number (`42` for `42.0`). Any other value keeps its
			// spelling: a whole number's `7` stored as a JSON number would read
			// in Java's double spelling (`7.0`), not as the worker read it.
			return {
				ok: true,
				value: numberReadAs(stringValue, toType) ?? stringValue,
			};
		}
		case "date": {
			// A canonical datetime truncates to its calendar date — the
			// date part IS what a datetime→date conversion asks to keep.
			const trimmed = stringValue.trim();
			return {
				ok: true,
				value: /^\d{4}-\d{2}-\d{2}T/.test(trimmed)
					? trimmed.slice(0, 10)
					: trimmed,
			};
		}
		case "time": {
			// Keep the clock and its supplied offset when converting a datetime.
			// A bare time stays local.
			const trimmed = stringValue.trim();
			const tIndex = trimmed.indexOf("T");
			return {
				ok: true,
				value: paddedTimeOfDay(
					tIndex >= 0 ? trimmed.slice(tIndex + 1) : trimmed,
				),
			};
		}
		case "datetime": {
			// The text CommCare HQ stores for the moment, as every writer of
			// a case's date and time writes it. UTC, because a migration has
			// no viewer whose zone could stand in for the device's. The value
			// being cast is stored text with no zone of its own, so any other
			// reading would be invented, and one that varied by whoever
			// triggered the migration would make the same row convert
			// differently.
			return { ok: true, value: caseDatetimeValue(stringValue, "UTC") };
		}
		case "multi_select": {
			if (Array.isArray(value)) {
				return { ok: true, value: value.map(String) };
			}
			return { ok: true, value: caseChoiceValueTokens(stringValue) };
		}
		default: {
			const _exhaustive: never = toType;
			throw new Error(
				unhandledKindMessage({
					where: "case-store.tryCastValue",
					family: "CasePropertyDataType",
					received: _exhaustive,
					knownKinds: [
						"text",
						"int",
						"decimal",
						"date",
						"datetime",
						"time",
						"single_select",
						"multi_select",
						"geopoint",
					],
				}),
			);
		}
	}
}

/**
 * Return the first option string in `removed` that matches the
 * stored value. Multi-select arrays surface the first matching
 * element; scalars return themselves on a match. `null` means no
 * conflict.
 */
function findRemovedOptionConflict(
	value: unknown,
	removed: ReadonlySet<string>,
): string | null {
	if (Array.isArray(value)) {
		for (const element of value) {
			if (typeof element === "string" && removed.has(element)) {
				return element;
			}
		}
		return null;
	}
	if (typeof value === "string" && removed.has(value)) {
		return value;
	}
	return null;
}

// Strict stored case-schema decoding.
//
interface DecodedStoredCaseSchema {
	readonly schema: CaseTypeJsonSchema;
	readonly dataTypes: ReadonlyMap<string, CasePropertyDataType>;
}

/**
 * Decode the one canonical persisted case-schema representation. The frozen
 * identity migration owns every pre-cutover shape; steady-state readers never
 * infer, normalize, or skip malformed schema bytes.
 */
function decodeStoredCaseSchema(
	appId: string,
	caseType: string,
	stored: unknown,
): DecodedStoredCaseSchema {
	if (typeof stored !== "object" || stored === null || Array.isArray(stored)) {
		throw new Error(
			`Stored case schema for "${caseType}" in app "${appId}" is not Nova's exact canonical object schema.`,
		);
	}
	const record = stored as Record<string, unknown>;
	if (
		record.type !== "object" ||
		record.additionalProperties !== false ||
		typeof record.properties !== "object" ||
		record.properties === null ||
		Array.isArray(record.properties) ||
		!isDeepStrictEqual(Object.keys(record).sort(), [
			"additionalProperties",
			"properties",
			"type",
		])
	) {
		throw new Error(
			`Stored case schema for "${caseType}" in app "${appId}" is not Nova's exact canonical object schema.`,
		);
	}
	const dataTypes = new Map<string, CasePropertyDataType>();
	for (const [name, propertySchema] of Object.entries(record.properties)) {
		assertSafeIdentifierFragment(name);
		if (CASE_SCALAR_PROPERTY_NAMES.has(name)) {
			throw new Error(
				`Stored case schema for "${caseType}" in app "${appId}" declares reserved scalar "${name}" as a JSON property.`,
			);
		}
		dataTypes.set(
			name,
			strictStoredDataType(appId, caseType, name, propertySchema),
		);
	}
	return {
		schema: stored as CaseTypeJsonSchema,
		dataTypes,
	};
}

/** A linked property becomes blueprint-owned once explicitly declared. Until
 * then it survives ordinary synchronization and unrelated property renames. */
function retainLinkedProperties(
	appId: string,
	caseType: string,
	next: CaseTypeJsonSchema,
	prior: { schema: unknown; linked_properties: string[] } | undefined,
): string[] {
	if (!prior?.linked_properties.length) return [];
	const previous = decodeStoredCaseSchema(appId, caseType, prior.schema);
	const retained = prior.linked_properties.filter(
		(key) => !Object.hasOwn(next.properties, key),
	);
	for (const key of retained) {
		const entry = previous.schema.properties[key];
		if (!entry)
			throw new Error("The stored linked property has no declaration.");
		next.properties[key] = entry;
	}
	return retained;
}

function strictStoredDataType(
	appId: string,
	caseType: string,
	property: string,
	propertySchema: unknown,
): CasePropertyDataType {
	// Before the empty-Date migration the same logical type had a single
	// format guard. Still read that exact stored declaration as Date.
	if (isDeepStrictEqual(propertySchema, { type: "string", format: "date" }))
		return "date";
	for (const dataType of casePropertyDataTypes) {
		const canonical = schemaForDataType(dataType);
		if (
			isDeepStrictEqual(propertySchema, canonical) ||
			("anyOf" in canonical &&
				!("type" in canonical) &&
				isDeepStrictEqual(
					propertySchema,
					dataType === "time"
						? { type: "string", format: "time" }
						: canonical.anyOf[0],
				))
		) {
			return dataType;
		}
	}
	throw new Error(
		`Stored case schema for "${caseType}.${property}" in app "${appId}" has an unknown or noncanonical property declaration.`,
	);
}

/** A stored schema's property name, which the SQL compiler reads as a JSONB
 * key, holds the catalog's property grammar. Case types take a wider grammar
 * (one may start with a digit, `_` or `-`) and are not checked here. */
function assertSafeIdentifierFragment(fragment: string): void {
	if (!readCasePropertyNameSchema.safeParse(fragment).success)
		throw new Error(
			compilerBugMessage({
				where: "case-store.assertSafeIdentifierFragment",
				invariant: `stored property name \`${fragment}\` must follow the blueprint's property-name grammar`,
				detail:
					"The case store uses the blueprint name as a parameterized JSON key. A name outside the grammar would make case data and its blueprint disagree.",
			}),
		);
}

/**
 * What `cases.parent_case_id` holds for a case whose parent `parent` is
 * named under `identifier` (`parent` where omitted): the target of the case's
 * `parent` index, and nothing for an index named otherwise. Every writer
 * keeps this one meaning: `insert`, the bulk sample path, `update`, and a
 * submission's link (`submissionEnvelope.ts::applyLinkEffect`), so a case's
 * column never depends on which writer made it. It is denormalized: every
 * read of a relationship (the device casedb, relation walks, the restore
 * scope, a parent selection, the sample detach) reads `case_indices`.
 */
function parentColumn(
	parent: string | null | undefined,
	identifier: string | undefined,
): string | null {
	return parent !== null &&
		parent !== undefined &&
		(identifier ?? "parent") === "parent"
		? parent
		: null;
}

/** Rows grouped under one of their keys, for a keyed read of sealed rows. */
function groupedRows<Row>(
	rows: readonly Row[],
	key: (row: Row) => string,
): Record<string, Row[]> {
	const grouped = new Map<string, Row[]>();
	for (const row of rows) {
		const name = key(row);
		const group = grouped.get(name);
		if (group === undefined) grouped.set(name, [row]);
		else group.push(row);
	}
	return Object.fromEntries(grouped);
}
