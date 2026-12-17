import { testUuid } from "@/__tests__/helpers/uuid";
import {
	bindDeclaredWorkerReads,
	buildDoc,
	caseListConfig,
	declareWorkerProperties,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	advancedSearchInputDef,
	type BlueprintDoc,
	type CaseListConfig,
	calculatedColumn,
	hiddenSearchInputDef,
	NEW_APP_SETTINGS,
	proseText,
	simpleSearchInputDef,
	visibleSearchInputs,
} from "@/lib/domain";
import {
	ancestorPath,
	concat,
	eq,
	type FormLinkDatumName,
	input,
	literal,
	prop,
	relationStep,
	sessionUser,
	term,
	whenInput,
} from "@/lib/domain/expression";

const NAME_INPUT = testUuid("00000000-0000-4000-8000-0000000a0001");
const WEB_APPS_ONLY = { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" } as const;
const PARENT_COLUMN = testUuid("00000000-0000-4000-8000-0000000a0002");

export function inlineDoc(
	options: {
		/** The menu is its case list alone: the entry and no forms. */
		readonly bareCaseList?: boolean;
		readonly multiSelect?: boolean;
	} = {},
): BlueprintDoc {
	const config = caseListConfig([{ field: "case_name", header: "Name" }]);
	config.searchInputs = [nameInput()];
	if (options.multiSelect === true) {
		config.selection = { kind: "multiple", maximum: 100 };
		const parentName = calculatedColumn(
			PARENT_COLUMN,
			"parent name",
			term(
				prop(
					"patient",
					"first_name",
					ancestorPath(relationStep("parent", "patient")),
				),
			),
		);
		config.columns = [...config.columns, parentName];
		config.listColumnOrder = [...config.listColumnOrder, PARENT_COLUMN];
		config.detailColumnOrder = [...config.detailColumnOrder, PARENT_COLUMN];
	}
	return buildDoc({
		appName: "Inline",
		// A menu whose forms read the search runs in Web Apps alone.
		appSettings: WEB_APPS_ONLY,
		modules: [
			{
				name: "Followup",
				caseType: "patient",
				caseListConfig: config,
				caseSearchConfig: { formsReadSearch: true },
				...(options.bareCaseList === true
					? { caseListMenuItem: {} }
					: {
							forms: [
								{
									name: "Untitled Form",
									type: "followup",
									fields: [
										f({
											kind: "text",
											id: "question1",
											label: proseText("Question 1"),
										}),
									],
								},
							],
						}),
			},
		],
		caseTypes: [
			{
				name: "patient",
				parent_type: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "first_name", label: proseText("First name") },
				],
			},
		],
	});
}

const FOLLOWUP_MODULE = testUuid("00000000-0000-4000-8000-0000000a0010");
const FOLLOWUP_FORM = testUuid("00000000-0000-4000-8000-0000000a0011");

function nameInput() {
	return simpleSearchInputDef(
		NAME_INPUT,
		"first_name",
		"Name",
		"text",
		"first_name",
	);
}

function question1() {
	return f({ kind: "text", id: "question1", label: proseText("Question 1") });
}

export function registrationLinkDoc(
	options: {
		readonly searchInputs?: CaseListConfig["searchInputs"];
		readonly datums?: Array<{ name: FormLinkDatumName; xpath: string }>;
	} = {},
): BlueprintDoc {
	const config = caseListConfig([{ field: "case_name", header: "Name" }]);
	config.searchInputs = options.searchInputs ?? [nameInput()];
	// With nothing to fill in, the search runs as the menu opens.
	const workflow =
		visibleSearchInputs(config.searchInputs).length === 0
			? { workflow: "skipToResults" as const }
			: {};
	return buildDoc({
		appName: "Inline",
		// A menu whose forms read the search runs in Web Apps alone.
		appSettings: WEB_APPS_ONLY,
		modules: [
			{
				uuid: FOLLOWUP_MODULE,
				name: "Followup",
				caseType: "patient",
				caseListConfig: config,
				caseSearchConfig: { ...workflow, formsReadSearch: true },
				forms: [
					{
						uuid: FOLLOWUP_FORM,
						name: "Untitled Form",
						type: "followup",
						fields: [question1()],
					},
				],
			},
			{
				name: "Registration",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Untitled Form",
						type: "registration",
						formLinks: [
							{
								target: {
									type: "form",
									moduleUuid: FOLLOWUP_MODULE,
									formUuid: FOLLOWUP_FORM,
								},
								datums: options.datums,
							},
						],
						fields: [
							f({
								kind: "text",
								id: "question1",
								label: proseText("Question 1"),
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
						],
					},
				],
			},
		],
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "first_name", label: proseText("First name") },
				],
			},
		],
	});
}

export function parentSelectDoc(): BlueprintDoc {
	const config = caseListConfig([{ field: "case_name", header: "Name" }]);
	config.searchInputs = [nameInput()];
	const doc = buildDoc({
		appName: "Inline",
		// A menu whose forms read the search runs in Web Apps alone.
		appSettings: WEB_APPS_ONLY,
		modules: [
			{
				name: "Followup",
				caseType: "patient",
				caseListConfig: config,
				caseSearchConfig: { formsReadSearch: true },
				forms: [
					{ name: "Untitled Form", type: "followup", fields: [question1()] },
				],
			},
			{
				name: "Followup2",
				caseType: "parent_case",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{ name: "Untitled Form", type: "followup", fields: [question1()] },
				],
			},
		],
		caseTypes: [
			{
				name: "parent_case",
				properties: [{ name: "case_name", label: proseText("Name") }],
			},
			{
				name: "patient",
				parent_type: "parent_case",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "first_name", label: proseText("First name") },
				],
			},
		],
	});
	return editDoc(doc, (doc) => {
		doc.modules[doc.moduleOrder[0]].parentCaseModuleUuid = doc.moduleOrder[1];
	});
}

/** Each selection loads a differently named search. The two prompts share a name
 * on purpose, so using the last query for both changes the form's answer. */
export function namedParentSearchDoc() {
	const built = parentSelectDoc();
	const [child, parent] = built.moduleOrder;
	const parentInput = simpleSearchInputDef(
		testUuid("00000000-0000-4000-8000-0000000a0011"),
		"first_name",
		"Name",
		"text",
		"case_name",
	);
	return editDoc(built, (doc) => {
		doc.modules[child].searchResultsName = "MemberLookup";
		doc.modules[parent].searchResultsName = "FamilyLookup";
		doc.modules[parent].caseSearchConfig = { formsReadSearch: true };
		const parentList = doc.modules[parent].caseListConfig;
		if (!parentList) throw new Error("The family search needs a case list.");
		parentList.searchInputs = [parentInput];
		const field = doc.fields[doc.fieldOrder[doc.formOrder[child][0]][0]];
		if (field.kind !== "text")
			throw new Error("The child form needs a text question");
		field.default_value = concat(
			term({ ...input(parentInput.uuid), supplier: parent }),
			term(literal("/")),
			term(input(NAME_INPUT)),
		);
	});
}

/** The search returns referrals to its form and offers only patients and households for selection. */
function mixedRecordSearchDoc() {
	const config = caseListConfig([{ field: "case_name", header: "Name" }]);
	config.additionalCaseTypes = ["household"];
	config.searchFilters = [
		{
			uuid: testUuid("mixed-record-type"),
			kind: "request-record-type",
			caseType: "referral",
		},
		{
			uuid: testUuid("mixed-include-related"),
			target: { kind: "include-related-records" },
			value: term(literal("false")),
		},
	];
	config.searchInputs = [nameInput()];
	return buildDoc({
		appName: "Outreach",
		appSettings: WEB_APPS_ONLY,
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "first_name", label: proseText("First name") },
					{ name: "care_record", label: proseText("Care record") },
				],
			},
			{ name: "household", properties: [] },
			{ name: "referral", properties: [] },
		],
		modules: [
			{
				name: "Outreach visits",
				caseType: "patient",
				caseListConfig: config,
				caseSearchConfig: {
					formsReadSearch: true,
					relatedRecordIdProperty: "care_record",
				},
				forms: [{ name: "Visit", type: "followup", fields: [question1()] }],
			},
			{
				name: "Households",
				caseType: "household",
				caseListMenuItem: {},
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
			},
		],
	});
}

export const searchEmissionScenarios = [
	"inline",
	"browse",
	"multiple",
	"parent",
	"named-parent",
	"mixed-records",
	"grouped-prompts",
	"remote-grouped-prompts",
	"remote-address-picker",
	"registration-link",
	"hidden-link",
	"automatic",
	"hidden",
	"advanced",
	"remote",
	"remote-multiple",
	"remote-defaults",
] as const;
export type SearchEmissionScenario = (typeof searchEmissionScenarios)[number];
export function searchEmissionFixture(
	scenario: SearchEmissionScenario,
): BlueprintDoc {
	if (scenario === "parent") return parentSelectDoc();
	if (scenario === "named-parent") return namedParentSearchDoc();
	if (scenario === "mixed-records") return mixedRecordSearchDoc();
	if (scenario === "registration-link") return registrationLinkDoc();
	if (scenario === "hidden-link")
		return registrationLinkDoc({
			searchInputs: [
				hiddenSearchInputDef(
					testUuid("hidden-time"),
					"search_time",
					"Search time",
					term(literal("now")),
				),
			],
			datums: [
				{
					name: { kind: "selected-case", module: FOLLOWUP_MODULE },
					xpath:
						"instance('commcaresession')/session/data/case_id_new_patient_0",
				},
			],
		});
	const built = inlineDoc({
		bareCaseList: scenario === "browse",
		multiSelect: scenario === "multiple" || scenario === "remote-multiple",
	});
	return editDoc(built, (doc) => {
		const module = doc.modules[doc.moduleOrder[0]];
		const config = module.caseListConfig;
		if (!config) throw new Error("Fixture has a case list");
		if (
			scenario === "grouped-prompts" ||
			scenario === "remote-grouped-prompts"
		) {
			const first = testUuid("grouped-search-name");
			const second = testUuid("grouped-search-place");
			config.searchInputGroups = [
				{ uuid: first, label: "Personal details" },
				{ uuid: second, label: "Case details" },
			];
			config.searchInputs = [
				{ ...nameInput(), group: first },
				{
					...simpleSearchInputDef(
						testUuid("grouped-search-case-name"),
						"case_name",
						"Record name",
						"text",
						"case_name",
					),
					group: second,
				},
			];
		}

		if (scenario === "remote-address-picker") {
			const source = testUuid("remote-search-address");
			config.searchInputs = [
				{
					kind: "address",
					type: "address",
					uuid: source,
					name: "home",
					label: "Find an address",
					excludeFromRequest: true,
				},
				{
					...nameInput(),
					addressReceiver: { kind: "address", source, parts: ["city"] },
				},
			];
		}

		if (scenario.startsWith("remote")) {
			module.caseSearchConfig = {};
			// A search that shows the list first runs on both platforms; choosing
			// several cases runs in Web Apps alone.
			doc.appSettings =
				scenario === "remote-multiple"
					? { ...WEB_APPS_ONLY }
					: { ...NEW_APP_SETTINGS };
		}
		if (scenario === "automatic") config.searchInputs = [];
		if (scenario === "hidden")
			config.searchInputs = [
				hiddenSearchInputDef(
					testUuid("hidden-time"),
					"search_time",
					"Search time",
					term(literal("now")),
				),
			];
		// With nothing to fill in, the search runs as the menu opens.
		if (scenario === "automatic" || scenario === "hidden")
			module.caseSearchConfig = {
				workflow: "skipToResults",
				formsReadSearch: true,
			};
		if (scenario === "advanced") {
			const id = testUuid("note-input");
			config.searchInputs = [
				...config.searchInputs,
				advancedSearchInputDef(
					id,
					"note",
					"Note",
					"text",
					whenInput(input(id), eq(prop("patient", "first_name"), input(id))),
				),
			];
		}
		if (scenario === "remote-defaults") {
			declareWorkerProperties(doc, ["excluded_owners", "default_name"]);
			module.caseSearchConfig = {
				searchScreenTitle: "Search patients",
				excludedOwnerIds: term(sessionUser("excluded_owners")),
			};
			const primary = {
				...nameInput(),
				default: term(sessionUser("default_name")),
			};
			const echo = {
				...simpleSearchInputDef(
					testUuid("echo"),
					"echo",
					"Echo",
					"text",
					"first_name",
				),
				default: term(sessionUser("default_name")),
			};
			config.searchInputs = [primary, echo];
			// Each declared field is read by its identity, as the gate asks.
			bindDeclaredWorkerReads(doc);
		}
	});
}
