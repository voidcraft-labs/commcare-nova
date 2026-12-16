// components/builder/shared/__tests__/editorProfileParity.test.ts
//
// The editor reads every menu axis from its slot (`editorAxes.ts`), never
// from a surface. For every record slot of one document that holds them all,
// this holds two things against the deep validator:
//
//   1. The editor's context IS the validator's: `editorAxesForSlot` builds
//      the same `ExpressionContext` the validator's `slotContext` call does.
//   2. Each axis says what that context admits: a case read, a data-table
//      column, an owner value and a pattern match are each offered exactly
//      where the slot's own verdict admits them. Which runtime a rule runs
//      on is read off the profile's targets; `runtimeMatchModes.test.ts`
//      holds what each runtime admits.
//
// A record slot added to the reference tables without a row here fails the
// totality check at the bottom.

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { buildExpressionEditorContext } from "@/lib/codemirror/expressionEditorContext";
import { parseFormExpressionForSlot } from "@/lib/doc/expressionText";
import { expressionEditVerdict } from "@/lib/doc/hooks/predicateVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	advancedSearchInputDef,
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	type CaseOperation,
	calculatedColumn,
	hiddenSearchInputDef,
	idMappingColumn,
	type LookupColumnId,
	type LookupTableId,
	lookupColumnIdSchema,
	lookupTableIdSchema,
	NEW_APP_SETTINGS,
	SEARCH_CHOICE_EXPRESSION_SLOTS,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	actingUser,
	activeRowScope,
	admitsCallAt,
	CALL_ROWS,
	type Expression,
	type ExpressionContext,
	type ExpressionSlotRef,
	eq,
	expressionContextAtPath,
	functionCallSeed,
	type LookupTypeIndex,
	literal,
	matchAll,
	matchesPattern,
	offeredCalls,
	prop,
	sessionContext,
	slotContext,
	tableColumn,
	tableLookup,
	term,
	unowned,
} from "@/lib/domain/expression";
import { androidAppInputMember } from "@/lib/domain/fields/androidApp";
import { proseText } from "@/lib/domain/prose";
import {
	FIELD_REFERENCE_SLOTS,
	FORM_REFERENCE_SLOTS,
	MODULE_REFERENCE_SLOTS,
} from "@/lib/domain/referenceSlots";
import { editorAxesForSlot, editorAxesOf } from "../editorAxes";
import { caseDataInScope } from "../editorSchemas";
import { isAuthorableExpressionKind } from "../expressionEditorSchemas";
import type { EditorLookupTableDecl } from "../lookupTablePresentation";

const TABLE: LookupTableId = lookupTableIdSchema.parse(
	"00000000-0000-7000-8000-0000000000b1",
);
const COLUMN: LookupColumnId = lookupColumnIdSchema.parse(
	"00000000-0000-7000-8000-0000000000b2",
);
const TABLES: readonly EditorLookupTableDecl[] = [
	{
		id: TABLE,
		name: "Clinics",
		columns: [
			{ id: COLUMN, wireName: "name", label: "Name", dataType: "text" },
		],
	},
];
const LOOKUP_TYPES: LookupTypeIndex = new Map([
	[TABLE, new Map([[COLUMN, "text" as const]])],
]);
const LOOKUP_OPTIONS = {
	kind: "lookup" as const,
	tableId: TABLE,
	valueColumnId: COLUMN,
	labelColumnId: COLUMN,
};

const CASE_FIRST = testUuid("parity-case-first");
const MIXED = testUuid("parity-mixed");
const FOLLOWUP = testUuid("parity-followup");
const REGISTER = testUuid("parity-register");
const CASE_PICK = testUuid("parity-case-pick");
const QUERY_PICK = testUuid("parity-query-pick");
const TABLE_PICK = testUuid("parity-table-pick");
const VISIT_NOTE = testUuid("parity-visit-note");
const ANDROID_APP = testUuid("parity-android-app");
const ANDROID_APP_VALUE = term({ kind: "field", uuid: VISIT_NOTE });
const ANDROID_APP_VALUES = [{ name: "note", value: ANDROID_APP_VALUE }];
const COLUMN_UUID = testUuid("parity-column");
const SORT_UUID = testUuid("parity-sort");
const MAPPING_UUID = testUuid("parity-mapping");
const CHILD_COLUMN = testUuid("parity-child-column");
const ROWS_COLUMN = testUuid("parity-rows-column");
const OWN_TAB = testUuid("parity-own-tab");
const CHILD_TAB = testUuid("parity-child-tab");
const ROWS_TAB = testUuid("parity-rows-tab");
const MAPPING_ROW = testUuid("parity-mapping-row");
const TEXT_INPUT = testUuid("parity-text-input");
const ADVANCED_INPUT = testUuid("parity-advanced-input");
const HIDDEN_INPUT = testUuid("parity-hidden-input");
const SELECT_INPUT = testUuid("parity-select-input");
const SEARCH_FILTER = testUuid("parity-search-filter");
const PROJECT_SEARCH_MENU = testUuid("parity-project-search-menu");
const PROJECT_SEARCH = testUuid("parity-project-search");
const PROJECT_SEARCH_PARAMETER = testUuid("parity-project-search-parameter");
const UPDATE = testUuid("parity-update");
const RUNTIME = testUuid("parity-runtime");
const CREATE = testUuid("parity-create");
const LOOKUP_EXTRA = testUuid("parity-lookup-extra");
const CHOICE_INPUT = testUuid("parity-choice-input");

function updateOperation(uuid: typeof UPDATE): CaseOperation {
	return {
		uuid,
		id: "update_patient",
		action: "update",
		caseType: "patient",
		target: { kind: "session" },
		writes: [{ property: "visit_note", value: term(literal("seen")) }],
		owner: term(literal("owner-id")),
		ownerCondition: matchAll(),
		closeAfter: true,
		closeCondition: matchAll(),
		links: [
			{
				identifier: "household",
				targetType: "household",
				target: { kind: "expression", expr: term(literal("case-id")) },
				relationship: "child",
			},
		],
	};
}

/** One module whose every form opens a case (so a form's display
 * condition reads the chosen case), and one that also registers (so it reads
 * none). A separate menu holds a connected project search. */
function fixture(): BlueprintDoc {
	const built = buildDoc({
		appSettings: {
			...NEW_APP_SETTINGS,
			projectSearches: { [PROJECT_SEARCH]: { name: "Patients" } },
		},
		caseTypes: [
			{
				name: "patient",
				properties: [
					{
						name: "visit_note",
						label: proseText("Visit note"),
						data_type: "text",
					},
				],
			},
			{
				name: "household",
				properties: [
					{
						name: "visit_note",
						label: proseText("Visit note"),
						data_type: "text",
					},
				],
			},
		],
		modules: [
			{
				uuid: CASE_FIRST,
				name: "Patients",
				caseType: "patient",
				caseSearchConfig: {},
				caseListConfig: {
					columns: [
						calculatedColumn(COLUMN_UUID, "Value", term(literal(""))),
						{
							...idMappingColumn(MAPPING_UUID, "status", "Status", [
								{
									uuid: MAPPING_ROW,
									when: eq(term(prop("patient", "status")), term(literal("x"))),
									label: "Seen",
								},
							]),
							behavior: "first-match" as const,
						},
						calculatedColumn(
							CHILD_COLUMN,
							"Household note",
							term(prop("household", "visit_note")),
							{ notOnList: true, visibleInList: false },
						),
						calculatedColumn(
							ROWS_COLUMN,
							"Any household note",
							term(prop("household", "visit_note")),
							{ notOnList: true, visibleInList: false },
						),
					],
					listColumnOrder: [
						COLUMN_UUID,
						MAPPING_UUID,
						CHILD_COLUMN,
						ROWS_COLUMN,
					],
					detailColumnOrder: [
						COLUMN_UUID,
						MAPPING_UUID,
						CHILD_COLUMN,
						ROWS_COLUMN,
					],
					// A tab of the selected case under a condition, a tab of its
					// child households under a filter, and a tab of every household.
					detailTabs: [
						{
							uuid: OWN_TAB,
							title: "Patient",
							startColumnUuid: COLUMN_UUID,
							displayCondition: eq(
								term(prop("patient", "status")),
								term(literal("x")),
							),
						},
						{
							uuid: CHILD_TAB,
							title: "Households",
							startColumnUuid: CHILD_COLUMN,
							rowSource: {
								kind: "children",
								caseType: "household",
								condition: eq(
									term(prop("household", "visit_note")),
									term(literal("x")),
								),
							},
						},
						{
							uuid: ROWS_TAB,
							title: "All households",
							startColumnUuid: ROWS_COLUMN,
							rowSource: {
								kind: "records",
								rows: {
									kind: "cases",
									source: "casedb",
									where: [
										eq(
											{ kind: "case-row-type" },
											{ kind: "case-type", caseType: "household" },
										),
									],
								},
							},
						},
					],
					contextAboveForm: {
						kind: "line",
						expression: term(prop("patient", "status")),
					},
					calculatedSorts: [
						{
							uuid: SORT_UUID,
							expression: term(literal("a")),
							direction: "asc",
							priority: 0,
						},
					],
					searchInputs: [
						simpleSearchInputDef(
							TEXT_INPUT,
							"name",
							"Name",
							"text",
							"visit_note",
						),
						advancedSearchInputDef(
							ADVANCED_INPUT,
							"status_rule",
							"Status",
							"text",
							matchAll(),
						),
						hiddenSearchInputDef(
							HIDDEN_INPUT,
							"site",
							"Site",
							term(literal("site")),
						),
						simpleSearchInputDef(
							SELECT_INPUT,
							"clinic",
							"Clinic",
							"select",
							"visit_note",
							{ options: LOOKUP_OPTIONS },
						),
						simpleSearchInputDef(
							CHOICE_INPUT,
							"service",
							"Service",
							"select",
							"visit_note",
							{
								options: {
									kind: "query",
									tableId: TABLE,
									rows: { kind: "table-rows", tableId: TABLE, where: [] },
									rowLabel: term(tableColumn(TABLE, COLUMN)),
									rowValue: term(tableColumn(TABLE, COLUMN)),
									rowSort: term(tableColumn(TABLE, COLUMN)),
								},
							},
						),
					],
					deviceLookup: {
						action: "org.example.LOOKUP",
						label: "Look up",
						resultHeading: "Match",
						resultFormula: term(literal("key")),
						extras: [
							{
								name: "visit",
								uuid: LOOKUP_EXTRA,
								formula: term(literal("x")),
							},
						],
						responses: ["result"],
					},
					searchFilters: [
						{
							uuid: SEARCH_FILTER,
							target: { kind: "property", property: "visit_note" },
							value: term(literal("seen")),
						},
					],
				},
				forms: [
					{
						uuid: FOLLOWUP,
						name: "Visit",
						type: "followup",
						fields: [
							f({
								uuid: CASE_PICK,
								id: "household",
								kind: "single_select",
								optionsSource: {
									kind: "cases",
									caseType: "household",
									labelProperty: "visit_note",
								},
							}),
							f({
								uuid: TABLE_PICK,
								id: "clinic",
								kind: "single_select",
								optionsSource: LOOKUP_OPTIONS,
							}),
							f({
								uuid: QUERY_PICK,
								id: "offered_service",
								kind: "multi_select",
								optionsSource: {
									kind: "query",
									rows: { kind: "cases", source: "casedb", where: [] },
									rowLabel: {
										kind: "term",
										term: { kind: "prop", property: "case_name" },
									},
									rowValue: {
										kind: "term",
										term: { kind: "prop", property: "case_id" },
									},
								},
							}),
							f({ uuid: VISIT_NOTE, id: "note", kind: "text" }),
							f({
								uuid: ANDROID_APP,
								id: "app_result",
								kind: "text",
								androidApp: {
									kind: "open-app",
									action: "org.example.VISIT",
									send: ANDROID_APP_VALUES,
									receive: [{ name: "result", question: ANDROID_APP }],
								},
							}),
						],
					},
				],
			},
			{
				uuid: MIXED,
				name: "Households",
				caseType: "household",
				forms: [{ uuid: REGISTER, name: "Register", type: "registration" }],
			},
			{
				uuid: PROJECT_SEARCH_MENU,
				name: "Connected search",
				caseType: "patient",
				caseSearchConfig: {
					projectSearch: {
						searchUuid: PROJECT_SEARCH,
						defaults: [
							{
								uuid: PROJECT_SEARCH_PARAMETER,
								name: "site",
								value: term(literal("north")),
							},
						],
					},
				},
				forms: [],
			},
		],
	});
	return editDoc(built, (doc) => {
		doc.forms[FOLLOWUP].caseOperations = [
			updateOperation(UPDATE),
			{
				uuid: RUNTIME,
				id: "update_other",
				action: "update",
				caseType: "patient",
				target: { kind: "expression", expr: term(literal("case-id")) },
			},
		];
		doc.forms[REGISTER].caseOperations = [
			{
				uuid: CREATE,
				id: "create_household",
				action: "create",
				caseType: "household",
				target: { kind: "new" },
				name: term(literal("Household")),
				typeChoice: { condition: matchAll(), otherwise: "patient" },
				writes: [{ property: "visit_note", value: term(literal("new")) }],
				owner: term(literal("owner-id")),
				ownerAfterCreate: {
					value: term(literal("later-owner-id")),
					condition: matchAll(),
				},
			},
		];
	});
}

function operationSlots(
	form: typeof FOLLOWUP,
	operationUuid: typeof UPDATE,
): ExpressionSlotRef[] {
	const member = { operationUuid };
	return [
		{ entity: "form", uuid: form, slot: "case_operation_condition", member },
		{ entity: "form", uuid: form, slot: "case_operation_name", member },
		{ entity: "form", uuid: form, slot: "case_operation_rename", member },
		{
			entity: "form",
			uuid: form,
			slot: "case_operation_rename_condition",
			member,
		},
		{
			entity: "form",
			uuid: form,
			slot: "case_operation_retype_expression",
			member,
		},
		{
			entity: "form",
			uuid: form,
			slot: "case_operation_retype_condition",
			member,
		},

		{ entity: "form", uuid: form, slot: "case_operation_owner", member },
		{ entity: "form", uuid: form, slot: "case_operation_modified_at", member },
		{ entity: "form", uuid: form, slot: "case_operation_modified_by", member },
		{
			entity: "form",
			uuid: form,
			slot: "case_operation_guard_type_expression",
			member: { operationUuid, guard: "type" },
		},
		{
			entity: "form",
			uuid: form,
			slot: "case_operation_write_value",
			member: { operationUuid, property: "visit_note" },
		},
		{
			entity: "form",
			uuid: form,
			slot: "case_operation_write_condition",
			member: { operationUuid, property: "visit_note" },
		},
	];
}

/** Every record slot of the fixture, by its owner's identity. */
const SLOTS: readonly ExpressionSlotRef[] = [
	{ entity: "field", uuid: CASE_PICK, slot: "lookup_options_source" },
	{ entity: "field", uuid: TABLE_PICK, slot: "lookup_options_source" },
	{ entity: "form", uuid: FOLLOWUP, slot: "form_display_condition" },
	{ entity: "form", uuid: REGISTER, slot: "form_display_condition" },
	{ entity: "form", uuid: FOLLOWUP, slot: "form_badge" },
	{ entity: "form", uuid: REGISTER, slot: "form_badge" },
	...operationSlots(FOLLOWUP, UPDATE),
	...operationSlots(REGISTER, CREATE),
	{
		entity: "form",
		uuid: FOLLOWUP,
		slot: "case_operation_close_condition",
		member: { operationUuid: UPDATE },
	},
	{
		entity: "form",
		uuid: FOLLOWUP,
		slot: "case_operation_owner_condition",
		member: { operationUuid: UPDATE },
	},
	{
		entity: "form",
		uuid: REGISTER,
		slot: "case_operation_later_owner",
		member: { operationUuid: CREATE },
	},
	{
		entity: "form",
		uuid: REGISTER,
		slot: "case_operation_later_owner_condition",
		member: { operationUuid: CREATE },
	},
	{
		entity: "form",
		uuid: REGISTER,
		slot: "case_operation_type_condition",
		member: { operationUuid: CREATE },
	},
	{
		entity: "form",
		uuid: REGISTER,
		slot: "case_operation_type_expression",
		member: { operationUuid: CREATE },
	},
	{
		entity: "module",
		uuid: PROJECT_SEARCH_MENU,
		slot: "project_search_parameter",
		member: { parameterUuid: PROJECT_SEARCH_PARAMETER },
	},
	{
		entity: "form",
		uuid: FOLLOWUP,
		slot: "case_operation_target_expression",
		member: { operationUuid: RUNTIME },
	},
	{
		entity: "form",
		uuid: FOLLOWUP,
		slot: "case_operation_link_target_expression",
		member: { operationUuid: UPDATE, identifier: "household" },
	},
	{ entity: "module", uuid: CASE_FIRST, slot: "module_display_condition" },
	{ entity: "module", uuid: CASE_FIRST, slot: "module_badge" },
	{ entity: "module", uuid: CASE_FIRST, slot: "case_list_filter" },
	{ entity: "module", uuid: MIXED, slot: "case_list_filter" },
	{
		entity: "module",
		uuid: CASE_FIRST,
		slot: "case_list_column_expression",
		member: { columnUuid: COLUMN_UUID },
	},
	{
		entity: "module",
		uuid: CASE_FIRST,
		slot: "case_list_sort_expression",
		member: { sortUuid: SORT_UUID },
	},
	{
		entity: "module",
		uuid: CASE_FIRST,
		slot: "case_list_mapping_condition",
		member: { columnUuid: MAPPING_UUID, rowUuid: MAPPING_ROW },
	},
	{
		entity: "module",
		uuid: CASE_FIRST,
		slot: "case_detail_tab_condition",
		member: { tabUuid: OWN_TAB },
	},
	{
		entity: "module",
		uuid: CASE_FIRST,
		slot: "case_detail_tab_filter",
		member: { tabUuid: CHILD_TAB },
	},
	{
		entity: "module",
		uuid: CASE_FIRST,
		slot: "case_detail_tab_rows",
		member: { tabUuid: ROWS_TAB },
	},
	{ entity: "module", uuid: CASE_FIRST, slot: "case_form_context_line" },
	{
		entity: "module",
		uuid: CASE_FIRST,
		slot: "search_button_display_condition",
	},
	{ entity: "module", uuid: CASE_FIRST, slot: "excluded_owner_ids" },
	{ entity: "module", uuid: CASE_FIRST, slot: "case_list_action_condition" },
	{ entity: "module", uuid: CASE_FIRST, slot: "case_search_filter" },
	{
		entity: "module",
		uuid: CASE_FIRST,
		slot: "search_filter_value",
		member: { filterUuid: SEARCH_FILTER },
	},
	...(
		[
			["search_input_default", TEXT_INPUT],
			["search_input_required_when", TEXT_INPUT],
			["search_input_validation_rule", TEXT_INPUT],
			["search_input_predicate", ADVANCED_INPUT],
			["search_input_hidden_value", HIDDEN_INPUT],
			["search_input_options", SELECT_INPUT],
		] as const
	).map(
		([slot, searchInputUuid]): ExpressionSlotRef => ({
			entity: "module",
			uuid: CASE_FIRST,
			slot,
			member: { searchInputUuid },
		}),
	),
];

function label(ref: ExpressionSlotRef): string {
	return `${ref.slot} of ${ref.uuid}`;
}

/** A probe in the shape the slot expects: a condition is compared, a value is
 * the read itself. */
function probe(context: ExpressionContext, read: Expression): Expression {
	if (context.profile.expectation.kind === "condition")
		return eq(read, term(literal("x")));
	// A slot that lists records reads a case inside the collection's filter.
	if ("many" in context.profile.expectation && context.profile.expectation.many)
		return {
			kind: "cases",
			source: "casedb",
			where: [
				eq(
					{ kind: "case-row-type" },
					{ kind: "case-type", caseType: "household" },
				),
				// Each row is a household, whatever case the probe reads outside.
				eq(term(prop("household", "visit_note")), term(literal("x"))),
			],
		};
	return read;
}

function admits(context: ExpressionContext, candidate: Expression): boolean {
	return expressionEditVerdict(candidate, context).ok;
}

describe("the editor's axes are the slot's profile", () => {
	const doc = fixture();

	it.each(SLOTS.map((ref) => [label(ref), ref] as const))(
		"%s",
		(_name, ref) => {
			const built = editorAxesForSlot(doc, ref, LOOKUP_TYPES, TABLES);
			expect(built, "the fixture owns this slot").toBeDefined();
			if (built === undefined) return;
			const { context, axes } = built;
			expect(context.ruleSet).toBe("record");

			// 1. The validator's own context for the slot.
			expect(context).toEqual(slotContext(doc, ref, LOOKUP_TYPES));

			const condition = context.profile.expectation.kind === "condition";
			const row = activeRowScope(context);

			// A case read: offered exactly where admitted. A case change's case
			// reads follow whether this exact form opens with a case, which the
			// operation rule decides; the checker alone admits them in every
			// operation slot.
			if (context.profile.scope === "submission") {
				const form = doc.forms[ref.uuid];
				const module = Object.values(doc.modules).find((candidate) =>
					doc.formOrder[candidate.uuid]?.includes(ref.uuid),
				);
				const opensWithCase =
					form !== undefined &&
					module?.caseType !== undefined &&
					CASE_LOADING_FORM_TYPES.has(form.type);
				expect(axes.caseDataScope).toBe(opensWithCase ? "per-case" : "global");
			} else {
				const caseType =
					row?.kind === "case" ? (row.caseType ?? "patient") : "patient";
				expect(
					admits(context, probe(context, term(prop(caseType, "visit_note")))),
					"a case read",
				).toBe(caseDataInScope(axes));
			}

			// A data-table column: only in a data-table row's rule, and the
			// editor knows that table's columns.
			expect(axes.caseDataScope === "table-row").toBe(row?.kind === "table");
			expect(axes.tableScope !== undefined).toBe(row?.kind === "table");
			if (axes.tableScope !== undefined)
				expect(
					admits(context, probe(context, term(tableColumn(TABLE, COLUMN)))),
				).toBe(true);

			// The owner values: only a case change's owner. The submitting
			// worker: its owner and the worker it records.
			if (!condition) {
				expect(admits(context, actingUser()), "the submitting worker").toBe(
					axes.actingUser,
				);
				expect(admits(context, unowned()), "an owner value").toBe(
					axes.ownerValues,
				);
			} else {
				expect(axes.ownerValues).toBe(false);
				expect(axes.actingUser).toBe(false);
			}

			if (condition) {
				// A pattern match: only where the device's Pattern engine runs it.
				expect(
					admits(context, matchesPattern(sessionContext("username"), "^a")),
					"a pattern match",
				).toBe(axes.patternMatching === true);
			}
		},
	);

	// A function: the card's menu offers a stored call exactly where the
	// gate admits its seed, and the kind menu offers the function card
	// exactly where it offers one.
	it.each(SLOTS.map((ref) => [label(ref), ref] as const))(
		"offers each function of %s exactly where the gate admits it",
		(_name, ref) => {
			const built = editorAxesForSlot(doc, ref, LOOKUP_TYPES, TABLES);
			if (built === undefined) throw new Error("the fixture owns this slot");
			const { context } = built;
			const admits = admitsCallAt(context);
			const offered = new Set(
				offeredCalls(context, admits).map((offer) => offer.name),
			);
			for (const [name] of CALL_ROWS)
				expect(offered.has(name), `${name}`).toBe(
					admits(functionCallSeed(name)),
				);
			expect(
				isAuthorableExpressionKind("call", { expressionContext: context }),
			).toBe(offered.size > 0);
		},
	);

	// A data-table lookup nested in a per-case slot: its condition reads the
	// table's row, so the menus at that path offer the table's columns, which
	// the gate admits there. (A table-rows query is form logic, never a
	// record rule.)
	const columnSlot: ExpressionSlotRef = {
		entity: "module",
		uuid: CASE_FIRST,
		slot: "case_list_column_expression",
		member: { columnUuid: COLUMN_UUID },
	};
	const columnRead = eq(term(tableColumn(TABLE, COLUMN)), term(literal("x")));
	it("reads a table lookup's condition's axes at its own path", () => {
		const wrap = (where: Expression): Expression =>
			tableLookup(TABLE, COLUMN, where);
		const built = editorAxesForSlot(doc, columnSlot, LOOKUP_TYPES, TABLES);
		if (built === undefined) throw new Error("the fixture owns this slot");
		expect(built.axes.caseDataScope).toBe("per-case");
		const nested = expressionContextAtPath(wrap(columnRead), built.context, [
			"table-lookup",
			"where",
		]);
		const axes = editorAxesOf(nested, TABLES);
		expect(axes.caseDataScope).toBe("table-row");
		expect(axes.tableScope?.tableId).toBe(TABLE);
		expect(admits(built.context, wrap(columnRead)), "a column read").toBe(true);
	});

	it("reads the chosen case only where the form's menu picks it first", () => {
		const scope = (ref: ExpressionSlotRef) =>
			editorAxesForSlot(doc, ref, LOOKUP_TYPES)?.axes.caseDataScope;
		expect(SLOTS.map(scope)).not.toContain(undefined);
		expect(
			scope({ entity: "form", uuid: FOLLOWUP, slot: "form_display_condition" }),
		).toBe("selected-case");
		expect(
			scope({ entity: "form", uuid: REGISTER, slot: "form_display_condition" }),
		).toBe("global");
	});

	it("names a runtime for every target set", () => {
		const target = (ref: ExpressionSlotRef) =>
			editorAxesForSlot(doc, ref, LOOKUP_TYPES)?.axes.evaluationTarget;
		const module = (slot: ExpressionSlotRef["slot"], uuid = CASE_FIRST) =>
			({ entity: "module", uuid, slot }) as ExpressionSlotRef;
		expect(target(module("case_list_filter"))).toBe(
			"on-device-and-case-search",
		);
		expect(target(module("case_list_filter", MIXED))).toBe("on-device");
		expect(
			target({
				entity: "module",
				uuid: CASE_FIRST,
				slot: "search_input_predicate",
				member: { searchInputUuid: ADVANCED_INPUT },
			}),
		).toBe("case-search");
		expect(target(module("module_display_condition"))).toBe("on-device");
		expect(target(module("case_search_filter"))).toBe("case-search");
		expect(
			target({
				entity: "module",
				uuid: CASE_FIRST,
				slot: "search_filter_value",
				member: { filterUuid: SEARCH_FILTER },
			}),
		).toBe("on-device");
	});

	it("uses the question's form-logic context for values sent to an Android app", () => {
		const slot = {
			entity: "field",
			uuid: ANDROID_APP,
			slot: "android_app_input",
			member: androidAppInputMember(ANDROID_APP_VALUES, 0),
		} as const satisfies ExpressionSlotRef;
		const context = slotContext(doc, slot, LOOKUP_TYPES);
		expect(context).toMatchObject({
			ruleSet: "form",
			profile: { scope: "form", expectation: { kind: "value" } },
		});
		const editor = buildExpressionEditorContext(
			doc,
			slot,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(editor?.reference?.validPaths).toContain("/data/note");
		expect(editor?.check("#form/note")).toEqual([]);
		expect(editor?.check("#form/missing")).not.toEqual([]);
		expect(
			parseFormExpressionForSlot(doc, slot, "#form/note", "unavailable"),
		).toMatchObject({ ok: true, expression: ANDROID_APP_VALUE });
	});

	// Form-logic slots a case list edits: a device lookup's returned key and
	// extras are the card editor's over the slot's own context
	// (`case-list-config/canvas/CaseListDeviceLookupSetting.tsx`), and a
	// Search field's calculated choices are XPath fields over it
	// (`case-list-config/inspector/SearchInputEditor.tsx`), one per part the
	// domain names.
	const caseListFormLogic: readonly ExpressionSlotRef[] = [
		{ entity: "module", uuid: CASE_FIRST, slot: "device_lookup_result_key" },
		{
			entity: "module",
			uuid: CASE_FIRST,
			slot: "device_lookup_extra_value",
			member: { extraUuid: LOOKUP_EXTRA },
		},
		...Object.values(SEARCH_CHOICE_EXPRESSION_SLOTS).map(
			(slot): ExpressionSlotRef => ({
				entity: "module",
				uuid: CASE_FIRST,
				slot,
				member: { searchInputUuid: CHOICE_INPUT },
			}),
		),
	];
	it.each(caseListFormLogic.map((ref) => [label(ref), ref] as const))(
		"edits %s in form logic over the slot's own context",
		(_name, ref) => {
			const built = editorAxesForSlot(doc, ref, LOOKUP_TYPES, TABLES);
			expect(built?.context.ruleSet).toBe("form");
			expect(built?.context).toEqual(slotContext(doc, ref, LOOKUP_TYPES));
			expect(
				buildExpressionEditorContext(doc, ref, LOOKUP_CONTEXT_UNAVAILABLE),
			).toBeDefined();
		},
	);

	const choicePaths = [
		["choice_rows", "instance('casedb')/casedb/case"],
		["choice_row_label", "case_name"],
		["choice_row_value", "@case_id"],
		["choice_row_sort", "case_name"],
	] as const;
	it.each(choicePaths)(
		"binds %s in the choice editor and its validator",
		(name, path) => {
			const slot = { entity: "field", uuid: QUERY_PICK, slot: name } as const;
			expect(slotContext(doc, slot, LOOKUP_TYPES)?.ruleSet).toBe("form");
			const editor = buildExpressionEditorContext(
				doc,
				slot,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(editor?.check(path)).toEqual([]);
			expect(
				parseFormExpressionForSlot(doc, slot, path, "unavailable"),
			).toMatchObject({ ok: true });
		},
	);

	it("covers every record slot the reference tables declare", () => {
		const declared = new Set<string>(
			[
				...FIELD_REFERENCE_SLOTS,
				...FORM_REFERENCE_SLOTS,
				...MODULE_REFERENCE_SLOTS,
			]
				.filter((entry) => entry.kind === "expression")
				.map((entry) => entry.slot),
		);
		const record = new Set<string>(
			SLOTS.filter(
				(ref) =>
					editorAxesForSlot(doc, ref, LOOKUP_TYPES)?.context.ruleSet ===
					"record",
			).map((ref) => ref.slot),
		);
		// The form-logic slots. A question's are the text editor's; a form's
		// open and close conditions are the card editor's over the same
		// form-logic profile (`detail/formSettings/OwnCaseSection.tsx`), and
		// a form's opening choices and computed values are the opening-cases
		// card's formula editor over the form-logic profile read at entry
		// (`case-operations/OpeningCasesSection.tsx`).
		const formLogic = new Set<string>([
			...choicePaths.map(([slot]) => slot),
			...caseListFormLogic.map(({ slot }) => slot),
			"form_selection_source",
			"form_entry_value",
			"form_open_condition",
			"form_close_condition",
			"relevant",
			"validate",
			"calculate",
			"default_value",
			"required",
			"repeat_count",
			"ids_query",
			"android_app_input",
			"form_link_condition",
			"form_link_datum_xpath",
			"assessment_user_score",
			"deliver_entity_id",
			"deliver_entity_name",
			"deliver_work_area_id",
		]);
		const unclassified = [...declared].filter(
			(slot) => !record.has(slot) && !formLogic.has(slot),
		);
		expect(unclassified, "expression slots missing an editor profile").toEqual(
			[],
		);
	});
});
