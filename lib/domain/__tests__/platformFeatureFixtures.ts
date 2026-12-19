/**
 * One pair of documents for every platform feature: `with()` holds exactly
 * one use of the feature, `without()` the nearest document that holds none,
 * and `use` names the use `with()` holds, its owner and its site. Shared by
 * the detector test (`platformUses.test.ts`) and the parity test of the
 * table and the gate (`lib/commcare/validator/__tests__/platformAvailability.test.ts`).
 *
 * Typed over every `PlatformFeatureId`, so a new feature, refusable or not,
 * fails to compile until it has its pair. Every document is built with
 * `buildDoc`, which declares the platform its content runs on; a test of a
 * declaration sets `appSettings` on the result itself.
 */

import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	type CaseListConfigSpec,
	caseListConfig,
	editDoc,
	type FieldSpec,
	type FormSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	type AppSettings,
	type BlueprintDoc,
	type BlueprintDocShape,
	type Column,
	type ConnectRole,
	calculatedColumn,
	columnSort,
	type FormBehaviorRole,
	hiddenSearchInputDef,
	imageMapColumn,
	linkColumn,
	type Module,
	NEW_APP_SETTINGS,
	type PlatformFeatureId,
	type PlatformFeatureUse,
	plainColumn,
	proseText,
	type SearchInputDef,
	simpleSearchInputDef,
	tileCell,
} from "@/lib/domain";
import {
	eq,
	literal,
	prop,
	sessionContext,
	term,
} from "@/lib/domain/expression";
import { implicitFormSelectionId } from "@/lib/domain/formEntryCases";
import {
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { NAMED_TILE_SLOTS, namedTileSlotsSchema } from "../modules";

export interface PlatformFeatureFixture {
	/** A document holding exactly one use of the feature. */
	readonly with: () => BlueprintDoc;
	/** The nearest document holding none. */
	readonly without: () => BlueprintDoc;
	/** The use `with()` holds. */
	readonly use:
		| PlatformFeatureUse
		| ((doc: BlueprintDoc) => PlatformFeatureUse);
}

export const FIXTURE_MODULE = testUuid("platform-fixture-module");
export const FIXTURE_FORM = testUuid("platform-fixture-form");
export const FIXTURE_FIELD = testUuid("platform-fixture-field");
export const FIXTURE_COLUMN = testUuid("platform-fixture-column");
export const FIXTURE_INPUT = testUuid("platform-fixture-input");
const FIXTURE_MAP_LOCATION = testUuid("platform-fixture-map-location");
const REGISTER_FORM = testUuid("platform-fixture-register");
const DATE_FIELD = testUuid("platform-fixture-date");
const ASSET = testMediaAssetId("platform-fixture-asset");

const MODULE_OWNER = { kind: "module", moduleUuid: FIXTURE_MODULE } as const;
const FIXTURE_OPEN = testUuid("platform-fixture-open");
const FORM_OWNER = {
	kind: "form",
	moduleUuid: FIXTURE_MODULE,
	formUuid: FIXTURE_FORM,
} as const;
const FIELD_OWNER = {
	kind: "field",
	moduleUuid: FIXTURE_MODULE,
	formUuid: FIXTURE_FORM,
	fieldUuid: FIXTURE_FIELD,
} as const;
const COLUMN_OWNER = {
	kind: "column",
	moduleUuid: FIXTURE_MODULE,
	columnUuid: FIXTURE_COLUMN,
} as const;
const INPUT_OWNER = {
	kind: "search-input",
	moduleUuid: FIXTURE_MODULE,
	inputUuid: FIXTURE_INPUT,
} as const;

/** A survey app whose one form holds `fields`. */
function survey(
	fields: FieldSpec[],
	options: {
		readonly role?: ConnectRole;
		readonly appSettings?: AppSettings;
		readonly configure?: (doc: BlueprintDocShape) => void;
		readonly postSubmit?: "firstMenu";
		readonly formLinks?: NonNullable<FormSpec["formLinks"]>;
	} = {},
): BlueprintDoc {
	return buildDoc(
		{
			appName: "Platforms",
			...(options.role === undefined ? {} : { connectRoles: [options.role] }),
			...(options.appSettings === undefined
				? {}
				: { appSettings: options.appSettings }),
			modules: [
				{
					uuid: FIXTURE_MODULE,
					name: "Survey",
					forms: [
						{
							uuid: FIXTURE_FORM,
							name: "Intake",
							type: "survey",
							...(options.postSubmit === undefined
								? {}
								: { postSubmit: options.postSubmit }),
							...(options.formLinks === undefined
								? {}
								: { formLinks: options.formLinks }),
							fields,
						},
					],
				},
			],
		},
		options.configure,
	);
}

/** A survey whose one field is `spec`, under the fixture field's uuid. */
/** A survey whose one repeat holds a note and the hidden value `slots` sets. */
function inARepeat(slots: Record<string, string>): BlueprintDoc {
	return survey([
		f({
			kind: "repeat",
			id: "rows",
			label: proseText("Rows"),
			repeat_mode: "user_controlled",
			children: [
				f({ kind: "text", id: "note", label: proseText("Note") }),
				f({ kind: "hidden", id: "value", uuid: FIXTURE_FIELD, ...slots }),
			],
		}),
	]);
}

function oneField(spec: FieldSpec): BlueprintDoc {
	return survey([f({ ...spec, uuid: FIXTURE_FIELD })]);
}

/** A survey whose one hidden value is calculated by `calculate`, beside a
 * date question `d` and a text question `t` it may read. */
function calculated(calculate: string): BlueprintDoc {
	return survey([
		f({ kind: "date", id: "d", uuid: DATE_FIELD, label: proseText("Day") }),
		f({ kind: "text", id: "t", label: proseText("Note") }),
		f({ kind: "hidden", id: "value", uuid: FIXTURE_FIELD, calculate }),
	]);
}

/** The use of a hidden value's calculate, at the root of its expression. */
function calculateUse(
	feature: PlatformFeatureId,
	path: readonly (string | number)[] = [],
): PlatformFeatureUse {
	return {
		feature,
		owner: FIELD_OWNER,
		site: {
			kind: "expression",
			ref: { entity: "field", uuid: FIXTURE_FIELD, slot: "calculate" },
			path,
		},
	};
}

/** A case app: a module on `patient` with a Name column and a follow-up
 * form, or, when `formless`, no form, beside a second module that registers
 * the cases. */
function caseApp(
	options: {
		readonly columns?: Column[];
		readonly list?: (config: CaseListConfigSpec) => void;
		readonly module?: Partial<
			Pick<
				Module,
				"caseSearchConfig" | "caseListMenuItem" | "caseListRegistrationForm"
			>
		>;
		/** The module holds no form: a bare case list beside a registering
		 *  module. */
		readonly formless?: true;
		/** The registering module stands beside the module, which keeps its
		 *  follow-up form. */
		readonly registrationMenu?: true;
		readonly searchInputs?: SearchInputDef[];
		/** The follow-up form's fields, in place of its one text question. */
		readonly fields?: FieldSpec[];
	} = {},
): BlueprintDoc {
	const config: CaseListConfigSpec = caseListConfig([
		{ field: "case_name", header: "Name" },
	]);
	if (options.columns !== undefined) {
		config.columns = [...config.columns, ...options.columns];
		config.listColumnOrder = config.columns.map((column) => column.uuid);
		config.detailColumnOrder = config.columns.map((column) => column.uuid);
	}
	if (options.searchInputs !== undefined)
		config.searchInputs = options.searchInputs;
	options.list?.(config);
	const listOnly = options.formless === true;
	const doc = buildDoc({
		appName: "Platforms",
		modules: [
			{
				uuid: FIXTURE_MODULE,
				name: "Patients",
				caseType: "patient",
				caseListConfig: config,
				...(options.module?.caseSearchConfig === undefined
					? {}
					: { caseSearchConfig: options.module.caseSearchConfig }),
				...(options.module?.caseListMenuItem === undefined
					? {}
					: { caseListMenuItem: options.module.caseListMenuItem }),
				forms: listOnly
					? []
					: [
							{
								uuid: FIXTURE_FORM,
								name: "Visit",
								type: "followup",
								fields: options.fields ?? [
									f({ kind: "text", id: "note", label: proseText("Note") }),
								],
							},
						],
			},
			...(listOnly || options.registrationMenu === true
				? [
						{
							name: "Registration",
							caseType: "patient",
							caseListConfig: caseListConfig([
								{ field: "case_name", header: "Name" },
							]),
							forms: [
								{
									uuid: REGISTER_FORM,
									name: "Register",
									type: "registration" as const,
									fields: [
										f({
											kind: "text",
											id: "name",
											label: proseText("Name"),
											caseWrite: { caseType: "patient", property: "case_name" },
										}),
									],
								},
							],
						},
					]
				: []),
		],
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "status", label: proseText("Status") },
					{ name: "dob", label: proseText("Date of birth"), data_type: "date" },
					{ name: "website", label: proseText("Website") },
				],
			},
		],
	});
	// The slot names its form by its stored identity, which `buildDoc`'s
	// spec would map again, so it is set on the built document.
	const registration = options.module?.caseListRegistrationForm;
	if (registration === undefined) return doc;
	return editDoc(doc, (doc) => {
		doc.modules[FIXTURE_MODULE].caseListRegistrationForm = registration;
	});
}

function input(
	type: "text" | "date" | "barcode",
	slots: Parameters<typeof simpleSearchInputDef>[5] = {},
): SearchInputDef {
	return simpleSearchInputDef(
		FIXTURE_INPUT,
		"dob",
		"Date of birth",
		type,
		type === "date" ? "dob" : "case_name",
		slots,
	);
}

function earlierSearchCheck(start?: string) {
	const parent = testUuid("platform-households");
	const cohort = testUuid("platform-cohort");
	return buildDoc(
		{
			caseTypes: [
				{ name: "household", properties: [] },
				{ name: "patient", parent_type: "household", properties: [] },
			],
			modules: [
				{
					uuid: parent,
					name: "Households",
					caseType: "household",
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Household" }]),
						searchInputs: [
							simpleSearchInputDef(
								cohort,
								"cohort",
								"Cohort",
								"text",
								"case_name",
							),
						],
					},
					forms: [{ name: "Household", type: "followup" }],
				},
				{
					uuid: FIXTURE_MODULE,
					name: "Patients",
					caseType: "patient",
					parentCaseModuleUuid: parent,
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Patient" }]),
						searchInputs: [
							input("text", {
								...(start !== undefined && { default: term(literal(start)) }),
								validation: {
									rule: eq(
										{
											kind: "input",
											searchInputUuid: cohort,
											supplier: parent,
										},
										literal("Pilot"),
									),
									message: "Choose a pilot household.",
								},
							}),
						],
					},
					forms: [{ uuid: FIXTURE_FORM, name: "Patient", type: "followup" }],
				},
			],
		},
		(doc) => {
			doc.modules[parent].searchResultsName = "households";
		},
	);
}

function slotUse(
	feature: PlatformFeatureId,
	owner: PlatformFeatureUse["owner"],
	slot: string,
): PlatformFeatureUse {
	return { feature, owner, site: { kind: "slot", slot } };
}

function fieldKindPair(
	feature: PlatformFeatureId,
	kind: FieldSpec["kind"],
	extra: Record<string, unknown> = {},
): PlatformFeatureFixture {
	return {
		with: () =>
			oneField({ kind, id: "answer", label: proseText("Answer"), ...extra }),
		without: () =>
			oneField({ kind: "text", id: "answer", label: proseText("Answer") }),
		use: slotUse(feature, FIELD_OWNER, "kind"),
	};
}

function questionSettingPair(
	feature: PlatformFeatureId,
	kind: FieldSpec["kind"],
	slot: string,
	value: unknown,
): PlatformFeatureFixture {
	const field: FieldSpec = { kind, id: "visit", label: "Visit" };
	if (kind === "single_select" || kind === "multi_select")
		field.options = [
			{ value: "east", label: "East" },
			{ value: "west", label: "West" },
		];
	if (kind === "group")
		field.children = [f({ kind: "text", id: "note", label: "Note" })];
	return {
		with: () => oneField({ ...field, [slot]: value }),
		without: () => oneField(field),
		use: slotUse(feature, FIELD_OWNER, slot),
	};
}

function calculatePair(
	feature: PlatformFeatureId,
	withCalculate: string,
	withoutCalculate = "1",
): PlatformFeatureFixture {
	return {
		with: () => calculated(withCalculate),
		without: () => calculated(withoutCalculate),
		use: calculateUse(feature),
	};
}

/** A follow-up form, opened after the module's one case list, whose hidden
 * value is calculated by `calculate`. */
function followupCalculated(calculate: string): BlueprintDoc {
	return caseApp({
		fields: [
			f({ kind: "text", id: "note", label: proseText("Note") }),
			f({ kind: "hidden", id: "value", uuid: FIXTURE_FIELD, calculate }),
		],
	});
}

/** The use of a calculated column's expression, at its root. */
const COLUMN_USE = (feature: PlatformFeatureId): PlatformFeatureUse => ({
	feature,
	owner: COLUMN_OWNER,
	site: {
		kind: "expression",
		ref: {
			entity: "module",
			uuid: FIXTURE_MODULE,
			slot: "case_list_column_expression",
			member: { columnUuid: FIXTURE_COLUMN },
		},
		path: [],
	},
});

const CONNECT: PlatformFeatureFixture = {
	with: () =>
		survey([f({ kind: "text", id: "answer", label: proseText("Answer") })], {
			role: "learn",
		}),
	without: () =>
		survey([f({ kind: "text", id: "answer", label: proseText("Answer") })]),
	use: slotUse("connect-app", { kind: "app" }, "connectRoles"),
};

const tiled =
	(cell: Parameters<typeof tileCell>[4]) => (config: CaseListConfigSpec) => {
		config.columns = config.columns.map((column, index) =>
			index === 0
				? { ...column, uuid: FIXTURE_COLUMN, tile: tileCell(0, 0, 4, 1, cell) }
				: column,
		);
		config.listColumnOrder = config.columns.map((column) => column.uuid);
		config.detailColumnOrder = config.columns.map((column) => column.uuid);
		config.tile = {};
	};

const SKIP_FILTER = eq(prop("patient", "status"), literal("open"));

/** The case app with its form's first question label holding `role`. */
function formBehaviorFixture(role?: FormBehaviorRole): BlueprintDoc {
	const doc = caseApp({});
	if (role === undefined) return doc;
	const field = doc.fieldOrder[FIXTURE_FORM][0];
	return editDoc(doc, (doc) => {
		doc.forms[FIXTURE_FORM][role] = { carrier: { field, role: "field-label" } };
	});
}

function advancedConnectionProducer(identifier: string): BlueprintDoc {
	return survey([], {
		configure(doc) {
			doc.forms[FIXTURE_FORM].caseOperations = [
				{
					uuid: FIXTURE_OPEN,
					id: "open_member",
					action: "create",
					caseType: "member",
					name: term(literal("Member")),
					target: { kind: "new" },
					links: [
						{
							identifier,
							relationship: "child",
							targetType: "household",
							target: { kind: "session" },
						},
					],
				},
			];
		},
	});
}

function advancedPropertyProducer(property: string): BlueprintDoc {
	return survey([], {
		configure(doc) {
			doc.forms[FIXTURE_FORM].caseOperations = [
				{
					uuid: FIXTURE_OPEN,
					id: "open_member",
					action: "create",
					caseType: "member",
					name: term(literal("Member")),
					target: { kind: "new" },
					writes: [{ property, value: term(literal("Reviewed")) }],
				},
			];
		},
	});
}

export const PLATFORM_FEATURE_FIXTURES = {
	"menu-layout": {
		with: () =>
			survey([], {
				appSettings: { ...NEW_APP_SETTINGS, firstMenuLayout: "grid" },
			}),
		without: () => survey([]),
		use: slotUse("menu-layout", { kind: "app" }, "appSettings.firstMenuLayout"),
	},
	"web-apps-form-behavior": {
		with: () => formBehaviorFixture("automaticSubmissionText"),
		without: () => formBehaviorFixture(),
		use: slotUse(
			"web-apps-form-behavior",
			FORM_OWNER,
			"automaticSubmissionText",
		),
	},
	"case-list-android-lookup": {
		with: () =>
			caseApp({
				list: (config) => {
					config.deviceLookup = {
						action: "org.nova.proof.CASE_LOOKUP",
						label: "Find a visit",
						extras: [{ name: "mode", value: "lookup" }],
						responses: ["visit"],
					};
				},
			}),
		without: () => caseApp(),
		use: slotUse(
			"case-list-android-lookup",
			MODULE_OWNER,
			"caseListConfig.deviceLookup",
		),
	},
	"case-list-icon-actions": {
		with: () =>
			caseApp({
				columns: [
					imageMapColumn(FIXTURE_COLUMN, "case_name", "Action", [], {
						entryPointUuid: testUuid("platform-list-action-endpoint"),
					}),
				],
			}),
		without: () =>
			caseApp({
				columns: [imageMapColumn(FIXTURE_COLUMN, "case_name", "Image", [])],
			}),
		use: slotUse(
			"case-list-icon-actions",
			COLUMN_OWNER,
			"caseListConfig.columns[1].entryPointUuid",
		),
	},
	"saved-form-descriptor": {
		with: () => formBehaviorFixture("savedFormDescriptorText"),
		without: () => formBehaviorFixture(),
		use: slotUse(
			"saved-form-descriptor",
			FORM_OWNER,
			"savedFormDescriptorText",
		),
	},
	"datetime-question": fieldKindPair("datetime-question", "datetime"),
	"worker-distance": {
		with: () =>
			caseApp({
				columns: [
					{
						kind: "worker-distance",
						uuid: FIXTURE_COLUMN,
						field: "coordinates",
						header: "Distance",
					},
				],
				fields: [
					f({
						kind: "geopoint",
						id: "coordinates",
						caseWrite: { caseType: "patient", property: "coordinates" },
					}),
				],
			}),
		without: () =>
			caseApp({
				columns: [plainColumn(FIXTURE_COLUMN, "coordinates", "Coordinates")],
				fields: [
					f({
						kind: "geopoint",
						id: "coordinates",
						caseWrite: { caseType: "patient", property: "coordinates" },
					}),
				],
			}),
		use: slotUse(
			"worker-distance",
			COLUMN_OWNER,
			"caseListConfig.columns[1].kind",
		),
	},
	"sort-by-distance": {
		with: () =>
			caseApp({
				columns: [
					plainColumn(FIXTURE_COLUMN, "coordinates", "Coordinates", {
						sort: columnSort("asc", 0, undefined, undefined, "distance"),
					}),
				],
				fields: [
					f({
						kind: "geopoint",
						id: "coordinates",
						caseWrite: { caseType: "patient", property: "coordinates" },
					}),
				],
			}),
		without: () =>
			caseApp({
				columns: [
					plainColumn(FIXTURE_COLUMN, "coordinates", "Coordinates", {
						sort: columnSort("asc", 0),
					}),
				],
				fields: [
					f({
						kind: "geopoint",
						id: "coordinates",
						caseWrite: { caseType: "patient", property: "coordinates" },
					}),
				],
			}),
		use: slotUse(
			"sort-by-distance",
			COLUMN_OWNER,
			"caseListConfig.columns[1].sort.comparator",
		),
	},
	"case-list-here": {
		with: () =>
			caseApp({
				columns: [
					calculatedColumn(FIXTURE_COLUMN, "Distance", { kind: "here" }),
				],
			}),
		without: () =>
			caseApp({
				columns: [
					calculatedColumn(FIXTURE_COLUMN, "Distance", { kind: "today" }),
				],
			}),
		use: {
			feature: "case-list-here",
			owner: COLUMN_OWNER,
			site: {
				kind: "expression",
				ref: {
					entity: "module",
					uuid: FIXTURE_MODULE,
					slot: "case_list_column_expression",
					member: { columnUuid: FIXTURE_COLUMN },
				},
				path: [],
			},
		},
	},
	"forms-read-search": {
		with: () =>
			caseApp({
				searchInputs: [input("text")],
				module: { caseSearchConfig: { formsReadSearch: true } },
			}),
		without: () =>
			caseApp({
				searchInputs: [input("text")],
				module: { caseSearchConfig: {} },
			}),
		use: slotUse(
			"forms-read-search",
			MODULE_OWNER,
			"caseSearchConfig.formsReadSearch",
		),
	},
	"register-after-empty-search": {
		with: () =>
			caseApp({
				searchInputs: [input("text")],
				module: {
					caseSearchConfig: { formsReadSearch: true },
					caseListRegistrationForm: {
						kind: "after-empty-search",
						formUuid: REGISTER_FORM,
					},
				},
				registrationMenu: true,
			}),
		without: () =>
			caseApp({
				searchInputs: [input("text")],
				module: { caseSearchConfig: { formsReadSearch: true } },
			}),
		use: slotUse(
			"register-after-empty-search",
			MODULE_OWNER,
			"caseListRegistrationForm",
		),
	},
	"search-on-clear": {
		with: () =>
			caseApp({
				searchInputs: [input("text")],
				module: { caseSearchConfig: { searchOnClear: true } },
			}),
		without: () =>
			caseApp({
				searchInputs: [input("text")],
				module: { caseSearchConfig: {} },
			}),
		use: slotUse(
			"search-on-clear",
			MODULE_OWNER,
			"caseSearchConfig.searchOnClear",
		),
	},
	"list-first": {
		with: () =>
			caseApp({
				searchInputs: [input("text")],
				module: { caseSearchConfig: { workflow: "listFirst" } },
			}),
		without: () =>
			caseApp({
				searchInputs: [input("text")],
				module: { caseSearchConfig: {} },
			}),
		use: slotUse("list-first", MODULE_OWNER, "caseSearchConfig.workflow"),
	},
	"form-submit-wording": {
		with: () =>
			editDoc(caseApp(), (doc) => {
				doc.forms[FIXTURE_FORM].submitLabel = { text: "Finish visit" };
			}),
		without: () => caseApp(),
		use: slotUse("form-submit-wording", FORM_OWNER, "submitLabel"),
	},
	"form-submission-confirmation": {
		with: () =>
			editDoc(caseApp(), (doc) => {
				doc.forms[FIXTURE_FORM].submissionConfirmation = {
					text: "Visit recorded.",
				};
			}),
		without: () => caseApp(),
		use: slotUse(
			"form-submission-confirmation",
			FORM_OWNER,
			"submissionConfirmation",
		),
	},
	"auto-select-confirm": {
		with: () =>
			editDoc(caseApp(), (doc) => {
				doc.modules[FIXTURE_MODULE].autoSelectSingle = true;
			}),
		without: () =>
			editDoc(
				caseApp({
					list: (config) => {
						for (const column of config.columns) column.visibleInDetail = false;
					},
				}),
				(doc) => {
					doc.modules[FIXTURE_MODULE].autoSelectSingle = true;
				},
			),
		use: slotUse(
			"auto-select-confirm",
			FORM_OWNER,
			`caseSelections[${implicitFormSelectionId(FIXTURE_FORM, FIXTURE_MODULE)}]`,
		),
	},
	"several-cases": {
		with: () =>
			caseApp({
				list: (config) => {
					config.selection = { kind: "multiple", maximum: 10 };
				},
			}),
		without: () => caseApp(),
		use: slotUse("several-cases", MODULE_OWNER, "caseListConfig.selection"),
	},
	"search-field-single-date": {
		with: () => caseApp({ searchInputs: [input("date")] }),
		without: () => caseApp({ searchInputs: [input("text")] }),
		use: slotUse(
			"search-field-single-date",
			INPUT_OWNER,
			"caseListConfig.searchInputs[0].type",
		),
	},
	"search-field-multiple-choice": {
		with: () =>
			caseApp({
				searchInputs: [
					simpleSearchInputDef(
						FIXTURE_INPUT,
						"regions",
						"Regions",
						"multi-select",
						"status",
						{
							options: {
								kind: "lookup",
								tableId: lookupTableIdSchema.parse(
									"018f0000-0000-7000-8000-0000000000a1",
								),
								valueColumnId: lookupColumnIdSchema.parse(
									"018f0000-0000-7000-8000-0000000000a2",
								),
								labelColumnId: lookupColumnIdSchema.parse(
									"018f0000-0000-7000-8000-0000000000a3",
								),
							},
						},
					),
				],
			}),
		without: () => caseApp({ searchInputs: [input("text")] }),
		use: slotUse(
			"search-field-multiple-choice",
			INPUT_OWNER,
			"caseListConfig.searchInputs[0].type",
		),
	},
	"connect-app": CONNECT,
	"case-list-lookup-count": {
		with: () =>
			caseApp({
				list: (config) => {
					config.deviceLookup = {
						action: "org.nova.proof.CASE_LOOKUP",
						label: "Find a visit",
						extras: [{ name: "mode", value: "visit" }],
						responses: ["key"],
					};
				},
				fields: [
					f({ kind: "text", id: "note", label: proseText("Note") }),
					f({
						kind: "hidden",
						id: "value",
						uuid: FIXTURE_FIELD,
						calculate: {
							kind: "case-list-lookup-count",
							module: FIXTURE_MODULE,
						},
					}),
				],
			}),
		without: () => followupCalculated("0"),
		use: calculateUse("case-list-lookup-count"),
	},
	"case-list-lookup-optional-counts": {
		with: () =>
			caseApp({
				fields: [
					f({
						kind: "hidden",
						id: "value",
						uuid: FIXTURE_FIELD,
						calculate: {
							kind: "count",
							via: { kind: "case-list-lookup-counts" },
						},
					}),
				],
			}),
		without: () => followupCalculated("0"),
		use: calculateUse("case-list-lookup-optional-counts"),
	},
	"case-list-lookup-values": {
		with: () =>
			caseApp({
				fields: [
					f({
						kind: "hidden",
						id: "value",
						uuid: FIXTURE_FIELD,
						calculate: {
							kind: "count",
							via: {
								kind: "case-list-lookup-counts",
								includesOpeningValue: true,
							},
						},
					}),
				],
			}),
		without: () => followupCalculated("0"),
		use: calculateUse("case-list-lookup-values", ["count", "via"]),
	},
	"case-list-search-text": {
		with: () =>
			followupCalculated(
				"instance('commcaresession')/session/data/stringquery",
			),
		without: () =>
			followupCalculated("instance('commcaresession')/session/context/userid"),
		use: calculateUse("case-list-search-text"),
	},
	"window-width": {
		with: () =>
			caseApp({
				columns: [
					calculatedColumn(
						FIXTURE_COLUMN,
						"Width",
						term(sessionContext("window_width")),
					),
				],
			}),
		without: () =>
			caseApp({
				columns: [
					calculatedColumn(
						FIXTURE_COLUMN,
						"Width",
						term(sessionContext("userid")),
					),
				],
			}),
		use: COLUMN_USE("window-width"),
	},
	"location-question": fieldKindPair("location-question", "geopoint"),
	"barcode-question": fieldKindPair("barcode-question", "barcode"),
	"image-question": fieldKindPair("image-question", "image"),
	"image-size": {
		with: () =>
			oneField({
				kind: "image",
				id: "photo",
				label: proseText("Photo"),
				maxDimension: 731,
			}),
		without: () =>
			oneField({ kind: "image", id: "photo", label: proseText("Photo") }),
		use: slotUse("image-size", FIELD_OWNER, "maxDimension"),
	},
	"audio-question": fieldKindPair("audio-question", "audio"),
	"video-question": fieldKindPair("video-question", "video"),
	"question-pages": {
		with: () =>
			survey([
				f({
					kind: "group",
					id: "page",
					uuid: FIXTURE_FIELD,
					label: proseText("Page"),
					fieldList: true,
					children: [
						f({ kind: "text", id: "answer", label: proseText("Answer") }),
					],
				}),
			]),
		without: () =>
			survey([
				f({
					kind: "group",
					id: "page",
					uuid: FIXTURE_FIELD,
					label: proseText("Page"),
					children: [
						f({ kind: "text", id: "answer", label: proseText("Answer") }),
					],
				}),
			]),
		use: slotUse("question-pages", FIELD_OWNER, "kind"),
	},
	"choice-grid": questionSettingPair(
		"choice-grid",
		"single_select",
		"choiceLayout",
		{ kind: "grid" },
	),
	"choice-advance": questionSettingPair(
		"choice-advance",
		"single_select",
		"choiceLayout",
		{ kind: "advance-on-choice" },
	),
	"choice-multiword": questionSettingPair(
		"choice-multiword",
		"single_select",
		"choiceLayout",
		{ kind: "search", matchWords: "multiword" },
	),
	"choice-fuzzy": questionSettingPair(
		"choice-fuzzy",
		"single_select",
		"choiceLayout",
		{ kind: "search", matchWords: "fuzzy" },
	),
	"choice-row": questionSettingPair(
		"choice-row",
		"multi_select",
		"choiceLayout",
		{ kind: "row" },
	),
	"choice-cycle": questionSettingPair(
		"choice-cycle",
		"single_select",
		"choiceLayout",
		{ kind: "buttons" },
	),
	"question-receiver": questionSettingPair(
		"question-receiver",
		"text",
		"receiveFrom",
		{ channel: "visit", field: "city" },
	),
	"secret-keypad": questionSettingPair(
		"secret-keypad",
		"secret",
		"keypad",
		"numbers",
	),
	"android-keypad": questionSettingPair(
		"android-keypad",
		"text",
		"keypad",
		"android-numbers",
	),
	"short-input": questionSettingPair(
		"short-input",
		"text",
		"inputWidth",
		"short",
	),
	"medium-input": questionSettingPair(
		"medium-input",
		"int",
		"inputWidth",
		"medium",
	),
	"address-lookup": questionSettingPair(
		"address-lookup",
		"text",
		"addressLookup",
		true,
	),
	"question-sender": questionSettingPair(
		"question-sender",
		"image",
		"sendTopics",
		["visit"],
	),
	"barcode-text-options": questionSettingPair(
		"barcode-text-options",
		"barcode",
		"keypad",
		"numbers",
	),
	"placeholder-hint": questionSettingPair(
		"placeholder-hint",
		"text",
		"hintPlacement",
		"placeholder",
	),
	"hide-web-hint": questionSettingPair(
		"hide-web-hint",
		"date",
		"hintPlacement",
		"hidden-on-web",
	),
	"auto-scan": questionSettingPair("auto-scan", "barcode", "scanOnOpen", true),
	"android-calendar": questionSettingPair(
		"android-calendar",
		"date",
		"calendar",
		"nepali",
	),
	"twelve-hour-clock": questionSettingPair(
		"twelve-hour-clock",
		"time",
		"clock",
		"twelve-hour",
	),
	"android-map": questionSettingPair(
		"android-map",
		"geopoint",
		"locationPicker",
		"map",
	),
	"edit-scan": questionSettingPair("edit-scan", "barcode", "canEditScan", true),
	"camera-only": questionSettingPair(
		"camera-only",
		"image",
		"captureSource",
		"camera",
	),
	"face-camera": questionSettingPair(
		"face-camera",
		"image",
		"captureSource",
		"face-camera",
	),
	"photo-overlay": questionSettingPair(
		"photo-overlay",
		"image",
		"overlaySize",
		"small",
	),
	"classic-recorder": questionSettingPair(
		"classic-recorder",
		"audio",
		"recorder",
		"legacy",
	),
	"record-or-choose": questionSettingPair(
		"record-or-choose",
		"audio",
		"captureSource",
		"record-or-choose",
	),
	"long-recording": questionSettingPair(
		"long-recording",
		"audio",
		"pauseRecording",
		true,
	),
	"select-label-text": questionSettingPair(
		"select-label-text",
		"label",
		"selectableText",
		true,
	),
	"question-banner": questionSettingPair(
		"question-banner",
		"text",
		"banner",
		"caution",
	),
	"hidden-label": questionSettingPair(
		"hidden-label",
		"label",
		"banner",
		"hidden",
	),
	"compact-group": questionSettingPair(
		"compact-group",
		"group",
		"compact",
		true,
	),
	"collapse-group": questionSettingPair(
		"collapse-group",
		"group",
		"collapse",
		"open",
	),
	"group-border": questionSettingPair("group-border", "group", "border", true),
	"questions-across": questionSettingPair(
		"questions-across",
		"text",
		"itemsPerRow",
		"2",
	),
	"repeats-across": questionSettingPair(
		"repeats-across",
		"group",
		"repeatsPerRow",
		"3",
	),
	"question-alignment": questionSettingPair(
		"question-alignment",
		"text",
		"textAlignment",
		"center",
	),
	"combined-question-display": questionSettingPair(
		"combined-question-display",
		"single_select",
		"choiceLayout",
		{ kind: "platforms", web: { kind: "dropdown" }, android: { kind: "grid" } },
	),
	"answer-name-requires-android": {
		with: () =>
			oneField({
				kind: "text",
				id: "registration",
				label: proseText("Registration reference"),
			}),
		without: () =>
			oneField({
				kind: "text",
				id: "record_ref",
				label: proseText("Registration reference"),
			}),
		use: slotUse("answer-name-requires-android", FIELD_OWNER, "id"),
	},
	"answer-root-name-requires-android": {
		with: () =>
			survey([], {
				configure(doc) {
					doc.forms[FIXTURE_FORM].dataRootName = "survéy";
				},
			}),
		without: () =>
			survey([], {
				configure(doc) {
					doc.forms[FIXTURE_FORM].dataRootName = "survey";
				},
			}),
		use: slotUse(
			"answer-root-name-requires-android",
			FORM_OWNER,
			"dataRootName",
		),
	},
	"web-case-property-read": {
		with: () =>
			editDoc(followupCalculated("#patient/website"), (doc) => {
				const field = doc.fields[FIXTURE_FIELD];
				if (field.kind !== "hidden") throw new Error("Expected a hidden value");
				doc.caseTypes?.[0].properties.push({
					name: "Ა",
					label: proseText("Region"),
				});
				field.calculate = {
					kind: "term",
					term: { kind: "form-case", caseType: "patient", property: "Ა" },
				};
			}),
		without: () => followupCalculated("#patient/website"),
		use: calculateUse("web-case-property-read"),
	},
	"web-case-preload": {
		with: () => {
			const doc = caseApp({
				fields: [
					f({ kind: "text", id: "note", uuid: FIXTURE_FIELD, label: "Note" }),
				],
			});
			return editDoc(doc, (draft) => {
				draft.caseTypes?.[0].properties.push({
					name: "nᲐ",
					label: proseText("Region"),
				});
				draft.forms[FIXTURE_FORM].openingAssignments = [
					{
						uuid: FIXTURE_OPEN,
						field: FIXTURE_FIELD,
						source: { kind: "own" },
						property: "nᲐ",
					},
				];
			});
		},
		without: () => caseApp(),
		use: slotUse(
			"web-case-preload",
			FORM_OWNER,
			`openingAssignments[${FIXTURE_OPEN}]`,
		),
	},
	"advanced-case-property-name-requires-android": {
		with: () => advancedPropertyProducer("aЖ١"),
		without: () => advancedPropertyProducer("aZ1"),
		use: slotUse(
			"advanced-case-property-name-requires-android",
			FORM_OWNER,
			`caseOperations[${FIXTURE_OPEN}].writes[0]`,
		),
	},
	"advanced-index-name-requires-android": {
		with: () => advancedConnectionProducer("Ωprobe"),
		without: () => advancedConnectionProducer("my.parent"),
		use: slotUse(
			"advanced-index-name-requires-android",
			FORM_OWNER,
			`caseOperations[${FIXTURE_OPEN}].links[0]`,
		),
	},
	"android-app-question": {
		with: () =>
			oneField({
				kind: "text",
				id: "answer",
				label: proseText("Answer"),
				androidApp: {
					kind: "open-app",
					action: "org.example.READING",
					send: [],
					receive: [],
				},
			}),
		without: () =>
			oneField({ kind: "text", id: "answer", label: proseText("Answer") }),
		use: slotUse("android-app-question", FIELD_OWNER, "androidApp"),
	},
	"android-app-answer": {
		with: () =>
			survey([
				f({
					uuid: testUuid("read-meter-app"),
					kind: "text",
					id: "reading",
					label: proseText("Read meter"),
					androidApp: {
						kind: "open-app",
						action: "org.example.READING",
						send: [],
						receive: [],
					},
				}),
				f({
					uuid: FIXTURE_FIELD,
					kind: "int",
					id: "answer",
					label: proseText("Answer"),
					androidApp: {
						kind: "use-question",
						question: testUuid("read-meter-app"),
					},
				}),
			]),
		without: () =>
			oneField({ kind: "int", id: "answer", label: proseText("Answer") }),
		use: slotUse("android-app-answer", FIELD_OWNER, "androidApp"),
	},
	"number-keypad": {
		with: () =>
			oneField({
				kind: "text",
				id: "phone",
				label: proseText("Phone"),
				keypad: "numbers",
			}),
		without: () =>
			oneField({ kind: "text", id: "phone", label: proseText("Phone") }),
		use: slotUse("number-keypad", FIELD_OWNER, "keypad"),
	},
	"plain-text": {
		with: () =>
			oneField({
				kind: "text",
				id: "answer",
				label: proseText("Answer"),
				plainLabel: true,
			}),
		without: () =>
			oneField({ kind: "text", id: "answer", label: proseText("Answer") }),
		use: slotUse("plain-text", FIELD_OWNER, "plainLabel"),
	},
	"choice-media": {
		with: () =>
			oneField({
				kind: "single_select",
				id: "answer",
				label: proseText("Answer"),
				options: [
					{
						value: "a",
						label: "A",
						uuid: "platform-fixture-option",
						media: { image: ASSET },
					},
					{ value: "b", label: "B" },
				],
			}),
		without: () =>
			oneField({
				kind: "single_select",
				id: "answer",
				label: proseText("Answer"),
				options: [
					{ value: "a", label: "A", uuid: "platform-fixture-option" },
					{ value: "b", label: "B" },
				],
			}),
		use: slotUse(
			"choice-media",
			{
				...FIELD_OWNER,
				kind: "option",
				optionUuid: testUuid("platform-fixture-option"),
			},
			"media",
		),
	},
	"confirm-message": {
		with: () =>
			oneField({
				kind: "label",
				id: "notice",
				label: proseText("Notice"),
				askForConfirmation: true,
			}),
		without: () =>
			oneField({ kind: "label", id: "notice", label: proseText("Notice") }),
		use: slotUse("confirm-message", FIELD_OWNER, "askForConfirmation"),
	},
	"help-media": {
		with: () =>
			oneField({
				kind: "text",
				id: "answer",
				label: proseText("Answer"),
				help: "Ask twice",
				help_media: { image: ASSET },
			}),
		without: () =>
			oneField({
				kind: "text",
				id: "answer",
				label: proseText("Answer"),
				help: "Ask twice",
			}),
		use: slotUse("help-media", FIELD_OWNER, "help_media"),
	},
	"label-inline-video": {
		with: () =>
			oneField({
				kind: "label",
				id: "card",
				label: proseText("Watch how to fold it"),
				label_media: { image: ASSET, videoInline: ASSET },
			}),
		without: () =>
			oneField({
				kind: "label",
				id: "card",
				label: proseText("Watch how to fold it"),
				label_media: { image: ASSET, video: ASSET },
			}),
		use: slotUse("label-inline-video", FIELD_OWNER, "label_media"),
	},
	"label-qr-code": {
		with: () =>
			oneField({
				kind: "label",
				id: "card",
				label: proseText("Show this card"),
				qr_code: "PATIENT-17",
			}),
		without: () =>
			oneField({
				kind: "label",
				id: "card",
				label: proseText("Show this card"),
			}),
		use: slotUse("label-qr-code", FIELD_OWNER, "qr_code"),
	},
	"label-spoken-text": {
		with: () =>
			oneField({
				kind: "text",
				id: "answer",
				label: proseText("Answer"),
				spoken_text: "Say the answer",
			}),
		without: () =>
			oneField({
				kind: "text",
				id: "answer",
				label: proseText("Answer"),
			}),
		use: slotUse("label-spoken-text", FIELD_OWNER, "spoken_text"),
	},
	"row-starting-value": {
		with: () => inARepeat({ default_value: "'D'", calculate: "../note" }),
		// The same pair outside every repeat: every platform runs it alike.
		without: () =>
			survey([
				f({ kind: "text", id: "note", label: proseText("Note") }),
				f({
					kind: "hidden",
					id: "value",
					uuid: FIXTURE_FIELD,
					default_value: "'D'",
					calculate: "#form/note",
				}),
			]),
		use: slotUse("row-starting-value", FIELD_OWNER, "default_value"),
	},
	now: calculatePair("now", "now()"),
	today: calculatePair("today", "today()"),
	"random-and-unique-id": calculatePair("random-and-unique-id", "random()"),
	pause: calculatePair("pause", "sleep(1, /data/t)", "/data/t"),
	"date-as-number": calculatePair(
		"date-as-number",
		"int(/data/d)",
		"int(/data/t)",
	),
	"json-property": calculatePair(
		"json-property",
		"json-property(/data/t, 'name')",
		"/data/t",
	),
	"case-conversion": calculatePair(
		"case-conversion",
		"upper-case(/data/t)",
		"/data/t",
	),
	"text-pattern": calculatePair(
		"text-pattern",
		"replace(/data/t, 'a', 'b')",
		"/data/t",
	),
	"device-id": calculatePair(
		"device-id",
		"instance('commcaresession')/session/context/deviceid",
		"instance('commcaresession')/session/context/userid",
	),
	"app-version": calculatePair(
		"app-version",
		"instance('commcaresession')/session/context/appversion",
		"instance('commcaresession')/session/context/userid",
	),
	"clock-drift": calculatePair(
		"clock-drift",
		"instance('commcaresession')/session/context/drift",
		"instance('commcaresession')/session/context/userid",
	),
	"app-language": calculatePair(
		"app-language",
		"instance('commcaresession')/session/context/applanguage",
		"instance('commcaresession')/session/context/userid",
	),
	"entry-points": {
		with: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })], {
				configure: (doc) => {
					const form = doc.forms[FIXTURE_FORM];
					if (form !== undefined)
						form.entryPoint = {
							uuid: testUuid("platform-fixture-entry"),
							id: "intake",
						};
				},
			}),
		without: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })]),
		use: slotUse(
			"entry-points",
			{
				kind: "entry-point",
				target: {
					kind: "form",
					moduleUuid: FIXTURE_MODULE,
					formUuid: FIXTURE_FORM,
				},
			},
			"entryPoint",
		),
	},
	"case-list-menu-item": {
		with: () => caseApp({ module: { caseListMenuItem: {} }, formless: true }),
		without: () => caseApp(),
		use: slotUse("case-list-menu-item", MODULE_OWNER, "caseListMenuItem"),
	},
	"case-list-registration-media": {
		with: () =>
			caseApp({
				module: {
					caseListRegistrationForm: {
						kind: "always",
						formUuid: REGISTER_FORM,
						icon: ASSET,
						afterSubmit: "case-list",
					},
				},
				registrationMenu: true,
			}),
		without: () =>
			caseApp({
				module: {
					caseListRegistrationForm: {
						kind: "always",
						formUuid: REGISTER_FORM,
						afterSubmit: "case-list",
					},
				},
				registrationMenu: true,
			}),
		use: slotUse(
			"case-list-registration-media",
			MODULE_OWNER,
			"caseListRegistrationForm.icon",
		),
	},
	"menu-badge": {
		with: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })], {
				configure: (doc) => {
					const form = doc.forms[FIXTURE_FORM];
					if (form !== undefined) form.badge = { kind: "text", text: "New" };
				},
			}),
		without: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })]),
		use: slotUse("menu-badge", FORM_OWNER, "badge"),
	},
	"named-case-tile": {
		with: () =>
			caseApp({
				list: (config) => {
					const columns = NAMED_TILE_SLOTS.map((slot) => ({
						...config.columns[0],
						uuid: testUuid(slot),
					}));
					config.columns = columns;
					config.listColumnOrder = columns.map((column) => column.uuid);
					config.detailColumnOrder = [...config.listColumnOrder];
					config.tile = {
						namedSlots: namedTileSlotsSchema.parse(
							Object.fromEntries(
								NAMED_TILE_SLOTS.map((slot, i) => [slot, columns[i].uuid]),
							),
						),
					};
				},
			}),
		without: () => caseApp(),
		use: slotUse(
			"named-case-tile",
			MODULE_OWNER,
			"caseListConfig.tile.namedSlots",
		),
	},
	"details-tile": {
		with: () =>
			caseApp({
				list: (config) => {
					config.detailTile = {
						cells: Object.fromEntries(
							config.columns
								.filter((c) => c.visibleInDetail !== false)
								.map((c, i) => [c.uuid, tileCell(0, i, 12, 1)]),
						),
					};
				},
			}),
		without: () => caseApp(),
		use: slotUse("details-tile", MODULE_OWNER, "caseListConfig.detailTile"),
	},
	"search-result-detail-text": {
		with: () => {
			const input = simpleSearchInputDef(
				testUuid("result-text"),
				"result_text",
				"Search text",
				"text",
				"case_name",
			);
			return caseApp({
				columns: [
					{
						...calculatedColumn(
							testUuid("platform-result-detail"),
							"Submitted answer",
							term(literal("")),
							{ notOnList: true, visibleInList: false },
						),
						searchResultDetail: {
							inputUuid: input.uuid,
							prefix: "",
							suffix: "",
						},
					},
				],
				searchInputs: [input],
			});
		},
		without: () =>
			caseApp({
				searchInputs: [
					simpleSearchInputDef(
						testUuid("result-text"),
						"result_text",
						"Search text",
						"text",
						"case_name",
					),
				],
			}),
		use: slotUse(
			"search-result-detail-text",
			{
				kind: "column",
				moduleUuid: FIXTURE_MODULE,
				columnUuid: testUuid("platform-result-detail"),
			},
			"caseListConfig.columns[1].searchResultDetail",
		),
	},
	"raw-custom-tile-field": {
		with: () => caseApp({ list: tiled({ androidOnly: true }) }),
		without: () => caseApp({ list: tiled({}) }),
		use: slotUse(
			"raw-custom-tile-field",
			COLUMN_OWNER,
			"caseListConfig.columns[0].tile.androidOnly",
		),
	},
	"raw-grouped-tile-body-field": {
		with: () =>
			caseApp({
				columns: [
					plainColumn(testUuid("platform-tile-heading"), "status", "Status", {
						tile: tileCell(0, 0, 12, 1),
					}),
				],
				list: (config) => {
					tiled({ androidOnly: true })(config);
					config.tile = { grouping: { identifier: "parent", headerRows: 1 } };
					config.columns[0].tile = tileCell(0, 1, 12, 1, { androidOnly: true });
				},
			}),
		without: () => caseApp({ list: tiled({ androidOnly: true }) }),
		use: slotUse(
			"raw-grouped-tile-body-field",
			COLUMN_OWNER,
			"caseListConfig.columns[0].tile.androidOnly",
		),
	},
	"tile-grouping": {
		with: () =>
			caseApp({
				list: (config) => {
					tiled({ verticalAlign: "middle" })(config);
					config.tile = { grouping: { identifier: "parent", headerRows: 1 } };
				},
			}),
		without: () => caseApp({ list: tiled({ verticalAlign: "middle" }) }),
		use: slotUse("tile-grouping", MODULE_OWNER, "caseListConfig.tile.grouping"),
	},
	"web-tile-connection-name": {
		with: () =>
			caseApp({
				list: (config) => {
					tiled({ verticalAlign: "middle" })(config);
					config.tile = { grouping: { identifier: "ʰ", headerRows: 1 } };
				},
			}),
		without: () =>
			caseApp({
				list: (config) => {
					tiled({ verticalAlign: "middle" })(config);
					config.tile = { grouping: { identifier: "parent", headerRows: 1 } };
				},
			}),
		use: slotUse(
			"web-tile-connection-name",
			MODULE_OWNER,
			"caseListConfig.tile.grouping.identifier",
		),
	},
	"case-list-faster-loading": {
		with: () =>
			caseApp({
				list: (config) => {
					config.optimizations = true;
				},
			}),
		without: () => caseApp({}),
		use: slotUse(
			"case-list-faster-loading",
			MODULE_OWNER,
			"caseListConfig.optimizations",
		),
	},
	"case-list-empty-text": {
		with: () =>
			caseApp({
				list: (config) => {
					config.emptyText = "No patients yet";
				},
			}),
		without: () => caseApp({}),
		use: slotUse(
			"case-list-empty-text",
			MODULE_OWNER,
			"caseListConfig.emptyText",
		),
	},
	"case-list-continue-label": {
		with: () =>
			caseApp({
				list: (config) => {
					config.selectButtonText = "Visit these patients";
				},
			}),
		without: () => caseApp({}),
		use: slotUse(
			"case-list-continue-label",
			MODULE_OWNER,
			"caseListConfig.selectButtonText",
		),
	},
	"tile-alignment": {
		with: () => caseApp({ list: tiled({ verticalAlign: "top" }) }),
		without: () => caseApp({ list: tiled({ verticalAlign: "middle" }) }),
		use: slotUse(
			"tile-alignment",
			COLUMN_OWNER,
			"caseListConfig.columns[0].tile.verticalAlign",
		),
	},
	"tile-border-and-shading": {
		with: () =>
			caseApp({ list: tiled({ verticalAlign: "middle", showBorder: true }) }),
		without: () => caseApp({ list: tiled({ verticalAlign: "middle" }) }),
		use: slotUse(
			"tile-border-and-shading",
			COLUMN_OWNER,
			"caseListConfig.columns[0].tile.showBorder",
		),
	},
	"column-hidden-from-results": {
		with: () =>
			caseApp({
				columns: [
					plainColumn(FIXTURE_COLUMN, "status", "Status", {
						visibleInList: false,
					}),
				],
			}),
		without: () =>
			caseApp({
				columns: [
					plainColumn(FIXTURE_COLUMN, "status", "Status", {
						visibleInList: false,
					}),
				],
				list: (config) => {
					tiled({ verticalAlign: "middle" })(config);
					config.columns = config.columns.map((column, index) =>
						index === 0
							? { ...column, uuid: testUuid("platform-fixture-name") }
							: column,
					);
					config.listColumnOrder = config.columns.map((column) => column.uuid);
					config.detailColumnOrder = config.columns.map(
						(column) => column.uuid,
					);
				},
			}),
		use: slotUse(
			"column-hidden-from-results",
			COLUMN_OWNER,
			"caseListConfig.columns[1].visibleInList",
		),
	},
	"case-list-sort-label": {
		with: () =>
			caseApp({
				columns: [
					plainColumn(FIXTURE_COLUMN, "status", "Status", {
						visibleInList: false,
						sort: columnSort("asc", 0, undefined, "Status"),
					}),
				],
			}),
		without: () =>
			caseApp({
				columns: [
					plainColumn(FIXTURE_COLUMN, "status", "Status", {
						visibleInList: false,
						sort: columnSort("asc", 0),
					}),
				],
			}),
		use: slotUse(
			"case-list-sort-label",
			COLUMN_OWNER,
			"caseListConfig.columns[1].sort.label",
		),
	},
	"link-column": {
		with: () =>
			caseApp({
				columns: [linkColumn(FIXTURE_COLUMN, "website", "Website", "Open")],
			}),
		without: () =>
			caseApp({ columns: [plainColumn(FIXTURE_COLUMN, "website", "Website")] }),
		use: slotUse("link-column", COLUMN_OWNER, "caseListConfig.columns[1].kind"),
	},
	"case-map-location": {
		with: () =>
			caseApp({
				columns: [
					{
						kind: "map-location",
						uuid: FIXTURE_COLUMN,
						field: "coordinates",
						header: "Location",
					},
				],
				fields: [
					f({
						kind: "geopoint",
						id: "coordinates",
						caseWrite: { caseType: "patient", property: "coordinates" },
					}),
				],
			}),
		without: () =>
			caseApp({
				columns: [plainColumn(FIXTURE_COLUMN, "coordinates", "Location")],
				fields: [
					f({
						kind: "geopoint",
						id: "coordinates",
						caseWrite: { caseType: "patient", property: "coordinates" },
					}),
				],
			}),
		use: slotUse(
			"case-map-location",
			COLUMN_OWNER,
			"caseListConfig.columns[1].kind",
		),
	},
	"case-image-descriptions": {
		with: () =>
			caseApp({
				columns: [
					imageMapColumn(FIXTURE_COLUMN, "priority", "Priority", [
						{ value: "urgent", assetId: ASSET, altText: "Urgent case" },
					]),
				],
			}),
		without: () =>
			caseApp({
				columns: [
					imageMapColumn(FIXTURE_COLUMN, "priority", "Priority", [
						{ value: "urgent", assetId: ASSET },
					]),
				],
			}),
		use: slotUse(
			"case-image-descriptions",
			COLUMN_OWNER,
			"caseListConfig.columns[1].mapping[0].altText",
		),
	},
	"case-map-fallback-locations": {
		with: () => {
			const doc = caseApp({
				columns: [
					{
						kind: "map-location",
						uuid: FIXTURE_MAP_LOCATION,
						field: "coordinates",
						header: "Home",
					},
					{
						kind: "map-location",
						uuid: FIXTURE_COLUMN,
						field: "coordinates",
						header: "Clinic",
					},
				],
				fields: [
					f({
						kind: "geopoint",
						id: "coordinates",
						caseWrite: { caseType: "patient", property: "coordinates" },
					}),
				],
			});
			return editDoc(doc, (doc) => {
				const module = doc.modules[FIXTURE_MODULE];
				if (module) module.heldKind = "advanced";
			});
		},
		without: () =>
			caseApp({
				columns: [
					{
						kind: "map-location",
						uuid: FIXTURE_MAP_LOCATION,
						field: "coordinates",
						header: "Home",
					},
				],
				fields: [
					f({
						kind: "geopoint",
						id: "coordinates",
						caseWrite: { caseType: "patient", property: "coordinates" },
					}),
				],
			}),
		use: slotUse(
			"case-map-fallback-locations",
			COLUMN_OWNER,
			"caseListConfig.columns[2].kind",
		),
	},
	"case-map-layers": {
		with: () =>
			caseApp({
				columns: [
					{
						kind: "map-layer",
						uuid: FIXTURE_COLUMN,
						field: "coordinates",
						header: "Points",
						layer: "points",
						visibleInDetail: false,
					},
					{
						kind: "map-location",
						uuid: FIXTURE_MAP_LOCATION,
						field: "coordinates",
						header: "Location",
					},
				],
				fields: [
					f({
						kind: "geopoint",
						id: "coordinates",
						caseWrite: { caseType: "patient", property: "coordinates" },
					}),
				],
			}),
		without: () =>
			caseApp({
				columns: [
					{
						kind: "map-location",
						uuid: FIXTURE_MAP_LOCATION,
						field: "coordinates",
						header: "Location",
					},
				],
				fields: [
					f({
						kind: "geopoint",
						id: "coordinates",
						caseWrite: { caseType: "patient", property: "coordinates" },
					}),
				],
			}),
		use: slotUse(
			"case-map-layers",
			COLUMN_OWNER,
			"caseListConfig.columns[1].layer",
		),
	},
	"formatted-case-text": {
		with: () =>
			caseApp({
				columns: [
					{
						kind: "formatted-text",
						uuid: FIXTURE_COLUMN,
						field: "notes",
						header: "Notes",
					},
				],
			}),
		without: () =>
			caseApp({ columns: [plainColumn(FIXTURE_COLUMN, "notes", "Notes")] }),
		use: slotUse(
			"formatted-case-text",
			COLUMN_OWNER,
			"caseListConfig.columns[1].kind",
		),
	},
	"search-address-picker": {
		with: () =>
			caseApp({
				searchInputs: [
					{
						kind: "address",
						type: "address",
						uuid: FIXTURE_INPUT,
						name: "address",
						label: "Find an address",
					},
				],
			}),
		without: () => caseApp({ searchInputs: [input("text")] }),
		use: slotUse(
			"search-address-picker",
			INPUT_OWNER,
			"caseListConfig.searchInputs[0].kind",
		),
	},
	"search-choice-translation-label": {
		with: () => {
			const tableId = lookupTableIdSchema.parse(
				"018f0000-0000-7000-8000-0000000000a1",
			);
			return caseApp({
				searchInputs: [
					simpleSearchInputDef(
						FIXTURE_INPUT,
						"region",
						"Region",
						"select",
						"status",
						{
							options: {
								kind: "query",
								tableId,
								rows: { kind: "table-rows", tableId, where: [] },
								rowLabel: term({ kind: "choice-row-node" }),
								rowValue: term({ kind: "choice-row-node" }),
								labelAsTranslationId: true,
							},
						},
					),
				],
			});
		},
		without: () => caseApp({ searchInputs: [input("text")] }),
		use: slotUse(
			"search-choice-translation-label",
			INPUT_OWNER,
			"caseListConfig.searchInputs[0].options",
		),
	},
	"search-screen-text": {
		with: () =>
			caseApp({
				searchInputs: [input("text")],
				module: { caseSearchConfig: { searchScreenTitle: "Find a patient" } },
			}),
		without: () =>
			caseApp({
				searchInputs: [input("text")],
				module: { caseSearchConfig: {} },
			}),
		use: slotUse(
			"search-screen-text",
			MODULE_OWNER,
			"caseSearchConfig.searchScreenTitle",
		),
	},
	"search-field-checks": {
		with: () => caseApp({ searchInputs: [input("text", { required: {} })] }),
		without: () => caseApp({ searchInputs: [input("text")] }),
		use: slotUse(
			"search-field-checks",
			INPUT_OWNER,
			"caseListConfig.searchInputs[0].required",
		),
	},
	"search-original-validation-context": {
		with: () =>
			caseApp({
				searchInputs: [
					input("text", {
						validation: {
							rule: eq(
								{
									kind: "input",
									searchInputUuid: FIXTURE_INPUT,
									originalSearchContext: true,
								},
								literal("Ready"),
							),
						},
					}),
				],
			}),
		without: () => caseApp({ searchInputs: [input("text")] }),
		use: {
			feature: "search-original-validation-context",
			owner: INPUT_OWNER,
			site: {
				kind: "expression",
				ref: {
					entity: "module",
					uuid: FIXTURE_MODULE,
					slot: "search_input_validation_rule",
					member: { searchInputUuid: FIXTURE_INPUT },
				},
				path: ["left"],
			},
		},
	},
	"earlier-search-answers": {
		with: () => earlierSearchCheck("Initial"),
		without: () => earlierSearchCheck(),
		use: {
			feature: "earlier-search-answers",
			owner: INPUT_OWNER,
			site: {
				kind: "expression",
				ref: {
					entity: "module",
					uuid: FIXTURE_MODULE,
					slot: "search_input_validation_rule",
					member: { searchInputUuid: FIXTURE_INPUT },
				},
				path: [],
			},
		},
	},
	"search-starting-dates": {
		with: () =>
			caseApp({
				searchInputs: [
					simpleSearchInputDef(
						FIXTURE_INPUT,
						"dob",
						"Review dates",
						"date-range",
						"dob",
						{ default: term(literal("2024-03-10 to 2024-03-11")) },
					),
				],
			}),
		without: () =>
			caseApp({
				searchInputs: [
					simpleSearchInputDef(
						FIXTURE_INPUT,
						"dob",
						"Review dates",
						"date-range",
						"dob",
					),
				],
			}),
		use: slotUse(
			"search-starting-dates",
			INPUT_OWNER,
			"caseListConfig.searchInputs[0].default",
		),
	},
	"barcode-search-field": {
		with: () => caseApp({ searchInputs: [input("barcode")] }),
		without: () => caseApp({ searchInputs: [input("text")] }),
		use: slotUse(
			"barcode-search-field",
			INPUT_OWNER,
			"caseListConfig.searchInputs[0].type",
		),
	},
	"search-field-groups": {
		with: () => {
			const group = testUuid("platform-fixture-search-group");
			return caseApp({
				searchInputs: [{ ...input("text"), group }],
				list: (config) => {
					config.searchInputGroups = [
						{ uuid: group, label: "Personal details" },
					];
				},
			});
		},
		without: () => caseApp({ searchInputs: [input("text")] }),
		use: slotUse(
			"search-field-groups",
			MODULE_OWNER,
			"caseListConfig.searchInputGroups",
		),
	},
	"search-unmatched-heading": {
		with: () =>
			caseApp({
				module: { caseSearchConfig: {} },
				searchInputs: [{ ...input("text"), savedGroupKey: "ungrouped" }],
				list: (config) => {
					config.searchInputGroups = [
						{ uuid: testUuid("unmatched-heading"), label: "Personal details" },
					];
				},
			}),
		without: () =>
			caseApp({
				module: { caseSearchConfig: {} },
				searchInputs: [{ ...input("text"), savedGroupKey: "ungrouped" }],
			}),
		use: slotUse(
			"search-unmatched-heading",
			MODULE_OWNER,
			"caseListConfig.searchInputGroups",
		),
	},
	"search-missing-heading-wording": {
		with: () => {
			const group = testUuid("heading-without-wording");
			return caseApp({
				module: { caseSearchConfig: {} },
				searchInputs: [{ ...input("text"), group }],
				list: (config) => {
					config.searchInputGroups = [
						{
							uuid: group,
							label: "Personal details",
							savedGroupKey: "heading_association",
							savedLabelKey: "heading_caption",
						},
					];
				},
			});
		},
		without: () => {
			const group = testUuid("heading-with-wording");
			return caseApp({
				module: { caseSearchConfig: {} },
				searchInputs: [{ ...input("text"), group }],
				list: (config) => {
					config.searchInputGroups = [
						{
							uuid: group,
							label: "Personal details",
							savedGroupKey: "heading_association",
						},
					];
				},
			});
		},
		use: slotUse(
			"search-missing-heading-wording",
			MODULE_OWNER,
			"caseListConfig.searchInputGroups",
		),
	},
	"search-for-blank": {
		with: () =>
			caseApp({
				searchInputs: [
					simpleSearchInputDef(
						FIXTURE_INPUT,
						"dob",
						"Date of birth",
						"date-range",
						"dob",
						{ allowBlank: true },
					),
				],
			}),
		without: () =>
			caseApp({
				searchInputs: [
					simpleSearchInputDef(
						FIXTURE_INPUT,
						"dob",
						"Date of birth",
						"date-range",
						"dob",
					),
				],
			}),
		use: slotUse(
			"search-for-blank",
			INPUT_OWNER,
			"caseListConfig.searchInputs[0].allowBlank",
		),
	},
	"hidden-search-field": {
		with: () =>
			caseApp({
				searchInputs: [
					hiddenSearchInputDef(
						FIXTURE_INPUT,
						"region",
						"Region",
						term(literal("North")),
					),
				],
			}),
		without: () => caseApp({ searchInputs: [input("text")] }),
		use: slotUse(
			"hidden-search-field",
			INPUT_OWNER,
			"caseListConfig.searchInputs[0].kind",
		),
	},
	"search-first": {
		with: () =>
			caseApp({
				searchInputs: [input("text")],
				module: { caseSearchConfig: {} },
			}),
		without: () =>
			caseApp({
				searchInputs: [input("text")],
				module: { caseSearchConfig: { workflow: "skipToResults" } },
			}),
		use: slotUse("search-first", MODULE_OWNER, "caseSearchConfig.workflow"),
	},
	search: {
		with: () => caseApp({ searchInputs: [input("text")] }),
		without: () => caseApp(),
		use: slotUse("search", MODULE_OWNER, "caseSearchConfig"),
	},
	"skip-to-results": {
		with: () =>
			caseApp({
				module: { caseSearchConfig: { workflow: "skipToResults" } },
				list: (config) => {
					config.filter = SKIP_FILTER;
				},
			}),
		without: () =>
			caseApp({
				module: { caseSearchConfig: {} },
				list: (config) => {
					config.filter = SKIP_FILTER;
				},
			}),
		use: slotUse("skip-to-results", MODULE_OWNER, "caseSearchConfig.workflow"),
	},
	"after-submit-home": {
		with: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })]),
		without: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })], {
				postSubmit: "firstMenu",
			}),
		use: slotUse("after-submit-home", FORM_OWNER, "postSubmit"),
	},
	"first-menu-previous": {
		with: () =>
			editDoc(caseApp(), (doc) => {
				doc.modules[FIXTURE_MODULE].formsInMenuAbove = true;
				doc.forms[FIXTURE_FORM].postSubmit = "previous";
			}),
		without: () =>
			editDoc(caseApp(), (doc) => {
				doc.modules[FIXTURE_MODULE].formsInMenuAbove = true;
			}),
		use: slotUse("first-menu-previous", FORM_OWNER, "postSubmit"),
	},
	"after-submit-several-destinations": {
		with: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })], {
				formLinks: [
					{
						condition: "#form/answer = 'again'",
						target: { type: "this-form" },
					},
					{ target: { type: "this-form" } },
				],
			}),
		without: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })], {
				formLinks: [{ target: { type: "this-form" } }],
			}),
		use: slotUse("after-submit-several-destinations", FORM_OWNER, "formLinks"),
	},
	"app-logo": {
		with: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })], {
				configure: (doc) => {
					doc.logo = ASSET;
				},
			}),
		without: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })]),
		use: slotUse("app-logo", { kind: "app" }, "logo"),
	},
	"required-android-apps": {
		with: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })], {
				appSettings: {
					...NEW_APP_SETTINGS,
					requiredAndroidApps: ["commcare-toolkit"],
				},
			}),
		without: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })], {
				appSettings: { ...NEW_APP_SETTINGS },
			}),
		use: slotUse(
			"required-android-apps",
			{ kind: "app" },
			"appSettings.requiredAndroidApps",
		),
	},
	"saved-forms": {
		with: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })], {
				appSettings: { ...NEW_APP_SETTINGS, showSavedForms: true },
			}),
		without: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })], {
				appSettings: { ...NEW_APP_SETTINGS },
			}),
		use: slotUse("saved-forms", { kind: "app" }, "appSettings.showSavedForms"),
	},
	"incomplete-forms": {
		with: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })], {
				appSettings: { ...NEW_APP_SETTINGS, showIncompleteForms: true },
			}),
		without: () =>
			survey([f({ kind: "text", id: "answer", label: proseText("Answer") })], {
				appSettings: { ...NEW_APP_SETTINGS },
			}),
		use: slotUse(
			"incomplete-forms",
			{ kind: "app" },
			"appSettings.showIncompleteForms",
		),
	},
	"connect-location-capture": {
		...CONNECT,
		use: slotUse("connect-location-capture", { kind: "app" }, "connectRoles"),
	},
} as const satisfies Readonly<
	Record<PlatformFeatureId, PlatformFeatureFixture>
>;

/** The use a fixture names, over its own `with()` document. */
export function plantedUse(
	fixture: PlatformFeatureFixture,
	doc: BlueprintDoc,
): PlatformFeatureUse {
	return typeof fixture.use === "function" ? fixture.use(doc) : fixture.use;
}
