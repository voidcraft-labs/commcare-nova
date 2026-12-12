// lib/case-store/sql/index.ts
//
// Public barrel for the case-store SQL package. The compiler stack
// lowers `Expression` / `RelationPath` AST nodes
// into Kysely typed-builder calls Postgres executes natively. Four
// entry points compose through one shared dispatch shape:
// `compilePredicate` recurses back into itself via `compileExpression`'s
// thunk-wired `compilePredicate` callback (the cycle break that lets
// `if.cond` / `count.where` reach the predicate compiler without
// producing an import cycle); `compileTerm` and `compileRelationPath`
// are leaves the higher-order compilers call into.
//
// Tenant-scope contract: callers emit the outer-query
// `(app_id = $1 AND project_id = $2)` filter; the compiler stack only
// emits its filter on every JOIN-ed `cases` row inside
// `compileRelationPath`'s subquery body. `owner_id` is NOT a tenant
// fence and never appears in either — it is the CommCare case-owner,
// a separate axis a query filters on only when an authored expression
// asks it to.
//
// `compileLiteral` and the type-erased `Dynamic*` views stay
// package-private — callers route through the public entry points.
// `POSTGRES_CAST_FOR_DATA_TYPE` IS re-exported because external
// compile sites composing against externally-supplied expressions
// thread the cast token through their own call sites.
// `expressionContextFor` is exposed because the case store's
// sort-expression compile site reuses the thunk-wired lift.
//
// `export type` for type-only re-exports so consumers honoring
// `verbatimModuleSyntax` don't pull a runtime import.

export type {
	CompilePredicateThunk,
	ExpressionCompileContext,
} from "./compileExpression";
export {
	compileCaseDatumNodeTest,
	compileDeferredWaitFilterValue,
	compileDeviceTextExpression,
	compileExpression,
	compileRecordColumnValue,
	compileSubmissionValue,
} from "./compileExpression";
export type { IntervalTextKey } from "./compileIntervalText";
export { compileIntervalText } from "./compileIntervalText";
export type {
	LookupRowScope,
	LookupTableSchemas,
} from "./compileLookup";
export type { PredicateCompileContext } from "./compilePredicate";
export {
	compileListFilter,
	compilePredicate,
	expressionContextFor,
} from "./compilePredicate";
export type {
	CompiledRelationPath,
	RelationPathCompileContext,
	RelationPathLeafRow,
} from "./compileRelationPath";
export {
	compileRelationPath,
	leafAliasForDepth,
	RELATION_PATH_LEAF_ALIAS,
} from "./compileRelationPath";
export type {
	RestoreScopeArgs,
	RestoreScopeQuery,
} from "./compileRestoreScope";
export {
	buildRestoreScope,
	searchRelatedLiveScope,
} from "./compileRestoreScope";
export type {
	FormFieldBindingValue,
	TermBindings,
	TermBindingValue,
	TermCompileContext,
} from "./compileTerm";
export { compileTerm } from "./compileTerm";
export type {
	CaseIndexRelationship,
	CaseIndicesTable,
	CasesTable,
	CaseTypeSchemasTable,
	Database,
	JsonObject,
	JsonPrimitive,
	JsonValue,
	ParkedCaseValuesTable,
} from "./database";
export { POSTGRES_CAST_FOR_DATA_TYPE } from "./dataTypeTokens";
export type { SubqueryDb } from "./statementDb";
export { subqueriesOf } from "./statementDb";
