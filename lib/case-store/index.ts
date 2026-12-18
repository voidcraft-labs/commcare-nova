// lib/case-store/index.ts
//
// Public barrel for the case-store package. External consumers
// import from `@/lib/case-store`; the implementation
// (`PostgresCaseStore`), connection layer, sample-data generator
// surface, and testcontainers harness stay package-private (reach
// via subpath in tests).
//
// Targeted re-exports (not `export *`) so consumer-facing surface
// stays narrow. `export type` is used for type-only re-exports so
// consumers honoring `verbatimModuleSyntax` don't pull a runtime
// import for a type-only reference. `buildCaseTypeMap` is exposed
// for callers that hold a `BlueprintDoc` and need to convert it
// to the schema-map shape the case-store methods accept.

export type {
	CaseOperationTargetDescriptor,
	CaseOperationTargetRequest,
	CaseOperationTargetVerdict,
	ResolvedCaseOperationTypeSequenceVerdict,
	ResolvedCaseOperationTypeStep,
	ResolvedCaseOperationTypeTarget,
} from "./caseOperationTargets";
export {
	caseOperationTargetDescriptorSchema,
	caseOperationTargetRequestSchema,
	validateCaseOperationTargetDescriptor,
	validateResolvedCaseOperationTypeSequence,
} from "./caseOperationTargets";
export type {
	CasePropertyRenameStoragePreflight,
	CasePropertyRenameStoragePreflightByRename,
	CasePropertyRenameStoragePreflightConflict,
	CasePropertyRenameStoragePreflightEntry,
} from "./casePropertyRenamePreflight";
export { readCasePropertyRenameStoragePreflightInTransaction } from "./casePropertyRenamePreflight";

// Typed user-domain errors.
export type { CasePropertyFailure, SubmissionRejection } from "./errors";
export {
	AbsentWorkerFieldError,
	AutomationHostAmbiguityError,
	CaptureSubmissionRejectedError,
	CaseNotFoundError,
	CasePropertiesValidationError,
	CasePropertyHasSavedValuesError,
	CaseTypeNotInBlueprintError,
	CLAIM_CASE_ID_MAX_LENGTH,
	CLAIM_CASE_IDS_LIMIT,
	ClaimCasesInputError,
	ParkedValueNotFoundError,
	SchemaNotSyncedError,
	SubmissionRejectedError,
	UnrepresentableSearchResultTextError,
	ViewerTimeZoneUnreadableError,
} from "./errors";
export { withProjectContext, withSchemaContext } from "./projectContext";
export {
	isInvalidCaseLocationError,
	isInvalidDistanceCenterError,
} from "./sql/compileCaseDistance";
export type { LookupTableSchemas } from "./sql/compileLookup";
export type {
	FormFieldBindingValue,
	TermBindings,
	TermBindingValue,
} from "./sql/compileTerm";
export { isSearchAnswersNotLoadedError } from "./sql/compileTerm";
// JSONB value types — consumed by callers reading `CaseRow.properties`.
export type {
	JsonObject,
	JsonPrimitive,
	JsonValue,
} from "./sql/database";
export {
	isListReplayLimitError,
	isNegativeListWaitError,
	MAX_LIST_REPLAYS,
} from "./sql/sleepWait";
export { isUuidLengthOverLimitError } from "./sql/uuidLength";
export type {
	ApplyCasePropertyRenameArgs,
	ApplyCaseTypeSchemaRetirementArgs,
	ApplySchemaChangeArgs,
	CalculatedColumn,
	CalculatedValue,
	CaseFilterReading,
	CaseGroup,
	CaseIndexRow,
	CaseInsert,
	CasePropertyRenameEntry,
	CasePropertyRenameReport,
	CaseQueryReading,
	CaseRow,
	CaseRowWithCalculated,
	CaseStore,
	CaseUpdate,
	CaseUpdateArgs,
	ConversionImpact,
	CountArgs,
	DetailFixtureRow,
	DeviceCaseDatabase,
	GenerateSampleDataArgs,
	GroupedQueryArgs,
	GroupedQueryResult,
	MigrationReport,
	ParkedValueEntry,
	ParkedValueStanding,
	QueryArgs,
	ReadOnlyWorkerProfile,
	RelatedRead,
	ResetSampleDataArgs,
	RestoreScope,
	SchemaCaseStore,
	SchemaChangeKind,
	SearchPopulation,
	SortKey,
	TransactionalSchemaCaseStore,
} from "./store";
export {
	buildCaseTypeMap,
	CASEDB_READING,
	CasePropertyRenameStorageConflictError,
	presentSearchResultText,
	removalRetiresCaseProperty,
	SEARCH_READING,
} from "./store";
export type {
	ApplySubmissionArgs,
	CaseOperationProgram,
	CreatedChildCaseReceipt,
	EnvelopeCaseOperation,
	OpeningReadSet,
	OperationEffectRecord,
	OperationIterationBindings,
	OperationScopeIterations,
	OrdinarySubmissionAction,
	OwnCaseProgram,
	SubmissionEnvelopeResult,
	SubmissionReceiptClaim,
	SubmissionReceiptIdentity,
	SubmissionReceiptVerdict,
} from "./submission";
export {
	adjudicateSubmissionReceipt,
	parseSubmissionEnvelopeResult,
} from "./submission";
