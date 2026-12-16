/**
 * The documents admission is characterized over: one per slot family, each
 * holding an owner for every slot of the family, so `slotContext` resolves
 * each registered slot from a real document rather than a hand-built
 * context. Two case-list families differ only in whether the menu searches,
 * which decides whether CommCare HQ's case search also reads the list's
 * filter, columns and sorts (`SlotProfile.targets` gains `CS`).
 *
 * The probes (`admissionProbes.ts`) hold every subject the expression
 * vocabulary admits by slot against each site listed here.
 */
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { formCaseSelections } from "@/lib/domain/advancedEntryDatums";
import type { BlueprintDoc } from "@/lib/domain/blueprint";
import { literal, matchAll, term } from "@/lib/domain/expression/builders";
import type { LookupTypeIndex } from "@/lib/domain/expression/context";
import type { Expression, SlotContextRef } from "@/lib/domain/expression/types";
import {
	advancedSearchInputDef,
	calculatedColumn,
	hiddenSearchInputDef,
	simpleSearchInputDef,
} from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import type { Uuid } from "@/lib/domain/uuid";

/** One slot of one fixture document. */
export interface AdmissionSite {
	readonly family: string;
	readonly doc: BlueprintDoc;
	readonly ref: SlotContextRef;
	readonly lookupTypes: LookupTypeIndex;
}

export const FIXTURE_TABLE = "admission-table" as never;
export const FIXTURE_TABLE_COLUMN = "admission-column";
const LOOKUP_TYPES: LookupTypeIndex = new Map([
	[FIXTURE_TABLE, new Map([[FIXTURE_TABLE_COLUMN, "text" as const]])],
]);

const id = (label: string): Uuid => testUuid(`admission-${label}`);
const placeholder: Expression = term(literal("a"));

const CASE_TYPES = [
	{
		name: "patient",
		properties: [
			{ name: "case_name", label: proseText("Name") },
			{ name: "p", label: proseText("P") },
			{ name: "n", label: proseText("N"), data_type: "int" as const },
		],
	},
	{
		name: "visit",
		parent_type: "patient",
		properties: [{ name: "case_name", label: proseText("Name") }],
	},
];

/** Every field slot: the form rule set, a queried choice list, a lookup
 *  filter, a repeat's count and query, Connect and an Android app. */
function formFamily(): AdmissionSite[] {
	const form = id("form-form");
	const text = id("form-text");
	const stamp = id("form-stamp");
	const hidden = id("form-hidden");
	const select = id("form-select");
	const option = id("form-option");
	const queried = id("form-queried");
	const lookup = id("form-lookup");
	const counted = id("form-counted");
	const queriedRepeat = id("form-queried-repeat");
	const assessment = id("form-assessment");
	const delivery = id("form-delivery");
	const app = id("form-app");
	const casesRows: Expression = {
		kind: "cases",
		source: "casedb",
		where: [
			{
				kind: "eq",
				left: { kind: "term", term: { kind: "case-row-type" } },
				right: {
					kind: "term",
					term: { kind: "case-type", caseType: "patient" },
				},
			},
		],
	};
	const doc = buildDoc(
		{
			connectRoles: ["learn", "deliver"],
			caseTypes: CASE_TYPES,
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: form,
							name: "Visit",
							type: "followup",
							fields: [
								f({ kind: "text", uuid: text, id: "t", label: "T" }),
								f({
									kind: "datetime",
									uuid: stamp,
									id: "stamp",
									label: "When",
								}),
								f({ kind: "hidden", uuid: hidden, id: "h", calculate: "1" }),
								f({
									kind: "single_select",
									uuid: select,
									id: "s",
									label: "S",
									options: [{ uuid: option, value: "a", label: "A" }],
								}),
								f({
									kind: "single_select",
									uuid: lookup,
									id: "l",
									label: "L",
									optionsSource: {
										kind: "cases",
										caseType: "patient",
										labelProperty: "case_name",
									},
								}),
								f({
									kind: "repeat",
									uuid: counted,
									id: "counted",
									label: "Counted",
									repeat_mode: "count_bound",
									repeat_count: "1",
									children: [f({ kind: "text", id: "ct", label: "CT" })],
								}),
								f({
									kind: "connect_activity",
									uuid: assessment,
									id: "assess",
									activity: { kind: "assessment", name: "Quiz" },
								}),
								f({
									kind: "connect_activity",
									uuid: delivery,
									id: "deliver",
									activity: { kind: "delivery", name: "Visit" },
								}),
								f({
									kind: "text",
									uuid: app,
									id: "app",
									label: "App",
									androidApp: {
										kind: "open-app",
										action: "org.example.READ",
										send: [{ name: "x", value: placeholder }],
										receive: [],
									},
								}),
							],
						},
					],
				},
			],
		},
		(built) => {
			const queriedField = {
				kind: "single_select",
				uuid: queried,
				id: "q",
				label: proseText("Q"),
				optionsSource: {
					kind: "query",
					rows: casesRows,
					rowLabel: {
						kind: "term",
						term: { kind: "prop", caseType: "patient", property: "case_name" },
					},
					rowValue: {
						kind: "term",
						term: { kind: "prop", caseType: "patient", property: "p" },
					},
				},
			};
			const queriedRepeatField = {
				kind: "repeat",
				uuid: queriedRepeat,
				id: "qr",
				label: proseText("QR"),
				repeat_mode: "query_bound",
				data_source: { ids_query: casesRows },
			};
			built.fields[queried] = queriedField as never;
			built.fields[queriedRepeat] = queriedRepeatField as never;
			built.fieldOrder[form] = [
				...(built.fieldOrder[form] ?? []),
				queried,
				queriedRepeat,
			];
			built.fieldOrder[queriedRepeat] = [];
		},
	);
	const field = (uuid: Uuid, slot: string, member?: object): SlotContextRef =>
		({
			entity: "field",
			uuid,
			slot,
			...(member === undefined ? {} : { member }),
		}) as SlotContextRef;
	const refs: SlotContextRef[] = [
		field(text, "relevant"),
		field(text, "validate"),
		field(text, "required"),
		field(text, "default_value"),
		field(stamp, "default_value"),
		field(hidden, "calculate"),
		field(counted, "repeat_count"),
		field(queriedRepeat, "ids_query"),
		field(queried, "choice_rows"),
		field(queried, "choice_row_label"),
		field(queried, "choice_row_value"),
		field(queried, "choice_row_sort"),
		field(lookup, "lookup_options_source"),
		field(assessment, "assessment_user_score"),
		field(delivery, "deliver_entity_id"),
		field(delivery, "deliver_entity_name"),
		field(delivery, "deliver_work_area_id"),
		field(app, "android_app_input", { name: "x", occurrence: 0 }),
		field(text, "label"),
		field(text, "hint"),
		field(text, "help"),
		field(text, "validate_msg"),
		field(text, "extended_text"),
		field(text, "extended_hint"),
		field(text, "extended_help"),
		field(text, "extended_validate_msg"),
		field(text, "qr_code"),
		field(text, "spoken_text"),
		field(counted, "addFirstLabel"),
		field(counted, "addLabel"),
		field(select, "option_label", { optionUuid: option }),
		field(select, "option_extended_text", { optionUuid: option }),
	];
	return refs.map((ref) => ({
		family: "form",
		doc,
		ref,
		lookupTypes: LOOKUP_TYPES,
	}));
}

/** Every form slot: display, badge, entry values, links, the own case's
 *  conditions and every member of a case change. */
function formEntityFamily(): AdmissionSite[] {
	const menu = id("entity-menu");
	const followup = id("entity-followup");
	const registration = id("entity-registration");
	const link = id("entity-link");
	const operation = id("entity-operation");
	const created = id("entity-created");
	const computed = id("entity-computed");
	const doc = buildDoc(
		{
			caseTypes: CASE_TYPES,
			modules: [
				{
					uuid: menu,
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: followup,
							name: "Visit",
							type: "followup",
							formLinks: [
								{
									uuid: link,
									condition: "true()",
									target: { type: "module", moduleUuid: menu },
									datums: [
										{
											name: { kind: "selected-case", module: menu },
											xpath: placeholder,
										},
									],
								},
							],
							fields: [f({ kind: "text", id: "t", label: "T" })],
						},
						{
							uuid: registration,
							name: "Register",
							type: "registration",
							fields: [f({ kind: "text", id: "name", label: "Name" })],
						},
					],
				},
			],
		},
		(built) => {
			const form = built.forms[followup];
			if (form === undefined) throw new Error("The follow-up is missing.");
			form.caseOperations = [
				...(form.caseOperations ?? []),
				{
					uuid: created,
					id: "made",
					action: "create",
					caseType: "visit",
					target: { kind: "new" },
					writes: [{ property: "case_name", value: placeholder }],
				} as never,
				{
					uuid: operation,
					id: "changed",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [{ property: "p", value: placeholder }],
					links: [
						{
							identifier: "parent",
							relationship: "child",
							target: { kind: "op", opUuid: created },
						},
					],
				} as never,
			];
			form.computedDatums = [
				{ uuid: computed, key: "computed_value", value: placeholder },
			] as never;
			const visit = built.forms[followup];
			if (visit) visit.badge = { expression: placeholder } as never;
		},
	);
	const selection = formCaseSelections(doc, followup)[0]?.uuid ?? id("none");
	const form = (uuid: Uuid, slot: string, member?: object): SlotContextRef =>
		({
			entity: "form",
			uuid,
			slot,
			...(member === undefined ? {} : { member }),
		}) as SlotContextRef;
	const op = (slot: string, extra: object = {}) =>
		form(followup, slot, { operationUuid: operation, ...extra });
	const refs: SlotContextRef[] = [
		form(followup, "form_display_condition"),
		form(followup, "form_badge"),
		form(followup, "form_selection_source", { supplyUuid: selection }),
		form(followup, "form_entry_value", { supplyUuid: computed }),
		form(registration, "form_open_condition"),
		form(registration, "form_close_condition"),
		form(followup, "form_link_condition", { linkUuid: link }),
		form(followup, "form_link_datum_xpath", {
			linkUuid: link,
			datum: { kind: "selected-case", module: menu },
		}),
		op("case_operation_target_expression"),
		op("case_operation_condition"),
		op("case_operation_close_condition"),
		op("case_operation_name"),
		op("case_operation_owner"),
		op("case_operation_type_condition"),
		op("case_operation_type_expression"),
		op("case_operation_retype_expression"),
		op("case_operation_retype_condition"),
		op("case_operation_owner_condition"),
		op("case_operation_later_owner"),
		op("case_operation_later_owner_condition"),
		op("case_operation_rename"),
		op("case_operation_rename_condition"),
		op("case_operation_modified_at"),
		op("case_operation_modified_by"),
		op("case_operation_write_value", { property: "p" }),
		op("case_operation_write_condition", { property: "p" }),
		op("case_operation_guard_type_expression", { guard: "retype" }),
		op("case_operation_link_target_expression", { identifier: "parent" }),
	];
	return refs.map((ref) => ({
		family: "form-entity",
		doc,
		ref,
		lookupTypes: LOOKUP_TYPES,
	}));
}

/** Every module slot, on a menu that searches or one that does not. A menu
 *  whose Search keeps its own condition (`searchConditions.ts`) holds that
 *  condition in `case_search_filter`, so CommCare HQ's case search no longer
 *  reads its list filter; that family lists only the two slots it moves. */
function caseListFamily(
	searchable: boolean,
	searchCondition = false,
): AdmissionSite[] {
	const family = searchCondition
		? "case-list-search-condition"
		: searchable
			? "case-list-searchable"
			: "case-list";
	const menu = id(`${family}-menu`);
	const column = id(`${family}-column`);
	const mapped = id(`${family}-mapped`);
	const mappingRow = id(`${family}-mapping-row`);
	const sort = id(`${family}-sort`);
	const recordsTab = id(`${family}-records-tab`);
	const childrenTab = id(`${family}-children-tab`);
	const simple = id(`${family}-simple`);
	const advanced = id(`${family}-advanced`);
	const hiddenInput = id(`${family}-hidden`);
	const choice = id(`${family}-choice`);
	const tableChoice = id(`${family}-table-choice`);
	const filter = id(`${family}-filter`);
	const parameter = id(`${family}-parameter`);
	const extra = id(`${family}-extra`);
	const registration = id(`${family}-registration`);
	const base = buildDoc(
		{
			caseTypes: CASE_TYPES,
			modules: [
				{
					uuid: menu,
					name: "Patients",
					caseType: "patient",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						searchInputs: [],
					},
					...(searchable && { caseSearchConfig: {} }),
					forms: [
						{
							uuid: registration,
							name: "Register",
							type: "registration",
							fields: [f({ kind: "text", id: "name", label: "Name" })],
						},
						{
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "t", label: "T" })],
						},
					],
				},
			],
		},
		(built) => {
			const module = built.modules[menu];
			const config = module?.caseListConfig;
			if (module === undefined || config === undefined)
				throw new Error("The case list is missing.");
			const nameColumn = config.columns[0];
			if (nameColumn === undefined) throw new Error("The column is missing.");
			const calculated = calculatedColumn(column, "Shown", placeholder);
			const mapping = {
				uuid: mapped,
				kind: "id-mapping",
				field: "p",
				header: "Mapped",
				mapping: [
					{ uuid: mappingRow, value: "a", label: "A", when: matchAll() },
				],
			};
			config.columns = [nameColumn, calculated, mapping as never];
			config.listColumnOrder = config.columns.map((entry) => entry.uuid);
			config.detailColumnOrder = [...config.listColumnOrder];
			config.calculatedSorts = [
				{
					uuid: sort,
					expression: placeholder,
					direction: "ascending",
					priority: 1,
				} as never,
			];
			config.detailTabs = [
				{
					uuid: recordsTab,
					title: "Rows",
					startColumnUuid: nameColumn.uuid,
					displayCondition: matchAll(),
					rowSource: { kind: "records", rows: placeholder },
				},
				{
					uuid: childrenTab,
					title: "Visits",
					startColumnUuid: column,
					rowSource: {
						kind: "children",
						caseType: "visit",
						condition: matchAll(),
					},
				},
			] as never;
			config.contextAboveForm = {
				kind: "menu-tile",
				moduleUuid: menu,
				expression: placeholder,
			} as never;
			config.filter = matchAll() as never;
			if (searchCondition) config.searchCondition = matchAll() as never;
			config.deviceLookup = {
				action: "org.example.LOOKUP",
				label: "Look up",
				resultFormula: placeholder,
				extras: [{ name: "x", uuid: extra, formula: placeholder }],
				responses: ["result"],
			} as never;
			// A menu without Search inputs or filters does not search
			// (`effectiveCaseSearchConfig`): its search slots have no owner.
			if (searchable)
				config.searchInputs = [
					simpleSearchInputDef(simple, "simple", "Simple", "text", "p", {
						default: placeholder,
						required: { when: matchAll() },
						validation: { rule: matchAll(), message: "Check" },
					} as never),
					advancedSearchInputDef(
						advanced,
						"advanced",
						"Advanced",
						"text",
						matchAll(),
					),
					hiddenSearchInputDef(hiddenInput, "hidden", "Hidden", placeholder),
					{
						...simpleSearchInputDef(choice, "choice", "Choice", "text", "p"),
						type: "select",
						options: {
							kind: "query",
							rows: placeholder,
							rowLabel: placeholder,
							rowValue: placeholder,
						},
					} as never,
					{
						...simpleSearchInputDef(
							tableChoice,
							"table_choice",
							"Table",
							"text",
							"p",
						),
						type: "select",
						options: {
							kind: "lookup",
							tableId: FIXTURE_TABLE,
							valueColumn: FIXTURE_TABLE_COLUMN,
							labelColumn: FIXTURE_TABLE_COLUMN,
							filter: matchAll(),
						},
					} as never,
				];
			if (searchable)
				config.searchFilters = [
					{
						uuid: filter,
						target: { kind: "property", property: "p" },
						value: placeholder,
					},
				] as never;
			if (searchable)
				module.caseSearchConfig = {
					excludedOwnerIds: placeholder,
					searchButtonDisplayCondition: matchAll(),
				} as never;
			module.badge = { expression: placeholder } as never;
			module.displayCondition = matchAll() as never;
			module.caseListRegistrationForm = {
				kind: "after-empty-search",
				formUuid: registration,
				showWhen: { condition: matchAll() },
			} as never;
		},
	);
	// A project search names another search the app uses; the slot reads
	// only its own parameter, so the fixture skips the topology that names.
	const doc = editDoc(base, (doc) => {
		const searchConfig = doc.modules[menu]?.caseSearchConfig as
			| Record<string, unknown>
			| undefined;
		if (searchConfig !== undefined)
			searchConfig.projectSearch = {
				searchUuid: id("project-search"),
				defaults: [{ uuid: parameter, name: "x", value: placeholder }],
			};
	});
	const mod = (slot: string, member?: object): SlotContextRef =>
		({
			entity: "module",
			uuid: menu,
			slot,
			...(member === undefined ? {} : { member }),
		}) as SlotContextRef;
	const input = (slot: string, uuid: Uuid) =>
		mod(slot, { searchInputUuid: uuid });
	const refs: SlotContextRef[] = searchCondition
		? [mod("case_search_filter"), mod("case_list_filter")]
		: [
				mod("module_display_condition"),
				mod("module_badge"),
				mod("case_list_filter"),
				mod("case_list_action_condition"),
				mod("device_lookup_result_key"),
				mod("device_lookup_extra_value", { extraUuid: extra }),
				mod("case_form_context_line"),
				mod("search_button_display_condition"),
				mod("excluded_owner_ids"),
				mod("case_detail_tab_condition", { tabUuid: recordsTab }),
				mod("case_detail_tab_rows", { tabUuid: recordsTab }),
				mod("case_detail_tab_filter", { tabUuid: childrenTab }),
				mod("search_filter_value", { filterUuid: filter }),
				mod("case_list_column_expression", { columnUuid: column }),
				mod("case_list_column_expression", {
					columnUuid: column,
					branch: "search-result",
				}),
				mod("case_list_mapping_condition", {
					columnUuid: mapped,
					rowUuid: mappingRow,
				}),
				mod("case_list_sort_expression", { sortUuid: sort }),
				mod("project_search_parameter", { parameterUuid: parameter }),
				input("search_input_predicate", advanced),
				input("search_input_default", simple),
				input("search_input_required_when", simple),
				input("search_input_validation_rule", simple),
				input("search_input_hidden_value", hiddenInput),
				input("search_input_options", tableChoice),
				input("search_choice_rows", choice),
				input("search_choice_label", choice),
				input("search_choice_value", choice),
				input("search_choice_sort", choice),
			];
	return refs.map((ref) => ({
		family,
		doc,
		ref,
		lookupTypes: LOOKUP_TYPES,
	}));
}

/** Every site of every family. */
export function admissionSites(): readonly AdmissionSite[] {
	return [
		...formFamily(),
		...formEntityFamily(),
		...caseListFamily(false),
		...caseListFamily(true),
		...caseListFamily(true, true),
	];
}

/** A site's stable name in the baseline. */
export function siteKey(site: AdmissionSite): string {
	const ref = site.ref;
	const member =
		"member" in ref && ref.member !== undefined && "branch" in ref.member
			? `:${ref.member.branch}`
			: "";
	const field =
		ref.entity === "field"
			? `:${(site.doc.fields[ref.uuid] as { id?: string } | undefined)?.id ?? "?"}`
			: "";
	return `${site.family}/${ref.slot}${member}${field}`;
}
