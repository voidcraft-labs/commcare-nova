/**
 * Running-app fixtures for browser journeys over real case rows:
 *
 * - **form-refused**: a follow-up form whose date question preloads a case
 *   property. One record holds text that no date cast accepts, the shape an
 *   import leaves behind, so CommCare refuses to open the form for it; the
 *   other holds a real date and opens normally. Results show only the name,
 *   so neither the list nor its sort reads the refused value.
 * - **here-column**: a case list whose calculated column is a raw `here()`,
 *   which fills from the browser's position and re-reads on Android's rule.
 * - **mixed-column**: Android shows an appointment only on the list.
 *   After Search the same column can return a day, text, a blank or the
 *   result of a comparison. A separate list shows a calculated booking
 *   label only on Details, from the list and when opening a form. A third
 *   menu exercises the editor's distance and Search answer restrictions.
 * - **pinned-search**: a second page of inline Search results. A form
 *   keeps the chosen case's tile and expands its Search calculation.
 * - **search-claim**: a menu whose forms read the search and whose one
 *   matching record is owned by a persona other than the one searching, so
 *   opening its form depends on the search's claim bringing the case onto
 *   the device.
 * - **search-results**: a menu whose form reads what the search found, so it
 *   opens only after a completed search; reached from a reloaded record
 *   link, which keeps no search, it offers the way back to Search instead.
 * - **search-choice**: a menu whose forms read the search and whose Radius
 *   field narrows sites to those near a point. The journey authors "Depends
 *   on a condition" and a distance read from the Radius answer in that
 *   field's condition, then watches Preview's results change with the Area
 *   and Radius answers. Three sites sit about 1, 6 and 56 kilometers from
 *   the point.
 * - **search-value-list**: a menu whose Region field matches one fixed
 *   region and whose Age field orders ages. The journey turns the Region
 *   value into a list of values, edits the list, and searches it in
 *   Preview; it offers the list beside Age's ordering only disabled, with
 *   the gate's reason. Four clients live in four regions.
 *
 * - **search-start-refused**: a menu whose forms read the search, whose one
 *   Search field starts on the worker's primary place, and whose visit form
 *   has a deep link. Opened through that link with no search behind it, the
 *   form reads the field's starting value as a phone builds the search it
 *   reads, and for a worker assigned nowhere a phone stops there.
 *
 * - **android-deep-link-visit**: an app that runs only on Android whose
 *   follow-up returns to the previous screen and has a deep link. A visit
 *   the link opens ends with that form, submitted or left, on the phone's
 *   home screen.
 *
 * - **preview-android-media**: an app that runs only on Android whose one
 *   question's label carries an AMR recording, which only Android plays, so
 *   Preview, which plays media in the browser, shows its line in the player's
 *   place, read from the asset's real row.
 *
 * Each journey reads its own rows, so every Playwright attempt gets its own
 * app through its native profile.
 */

import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import {
	advancedSearchInputDef,
	type BlueprintDoc,
	calculatedColumn,
	fuzzyMode,
	NEW_APP_SETTINGS,
	plainColumn,
	simpleSearchInputDef,
	startsWithMode,
	tileCell,
} from "@/lib/domain";
import {
	concat,
	count,
	dateCoerce,
	eq,
	gt,
	ifExpr,
	input,
	literal,
	matchAll,
	neq,
	prop,
	sessionUser,
	switchCase,
	switchExpr,
	term,
	whenInput,
	within,
} from "@/lib/domain/expression";
import type { MediaAssetId } from "@/lib/domain/multimedia";
import { proseText } from "@/lib/domain/prose";
import { buildUrl } from "@/lib/routing/location";

export const FORM_REFUSED_SEED = {
	appName: "Smoke — Refused preload",
	moduleUuid: testUuid("form-refused-module"),
	formUuid: testUuid("form-refused-form"),
	moduleName: "Patients",
	formName: "Check due date",
	caseType: "patient",
	property: "due_date",
	propertyLabel: "Due date",
	columnUuid: testUuid("form-refused-name-column"),
	/** The imported record: its due date is text no date cast accepts. */
	refused: { caseName: "Ada Okafor", value: "next week" },
	/** The record that opens the form. */
	opens: { caseName: "Bea Lund", value: "2026-11-02" },
} as const;

export function buildFormRefusedBlueprint(appId: string): BlueprintDoc {
	const seed = FORM_REFUSED_SEED;
	return buildDoc({
		appId,
		appName: seed.appName,
		caseTypes: [
			{
				name: seed.caseType,
				properties: [
					{
						name: seed.property,
						label: proseText(seed.propertyLabel),
						data_type: "date",
					},
				],
			},
		],
		modules: [
			{
				uuid: seed.moduleUuid,
				name: seed.moduleName,
				caseType: seed.caseType,
				// Results show and sort on the name only: the refused value is
				// read by the form's preload and nothing else.
				caseListConfig: {
					columns: [plainColumn(seed.columnUuid, "case_name", "Patient")],
					searchInputs: [],
				},
				forms: [
					{
						uuid: seed.formUuid,
						name: seed.formName,
						type: "followup",
						fields: [
							f({
								kind: "date",
								id: seed.property,
								label: proseText(seed.propertyLabel),
								caseWrite: {
									caseType: seed.caseType,
									property: seed.property,
								},
							}),
						],
					},
				],
			},
		],
	});
}

export const HERE_COLUMN_SEED = {
	appName: "Smoke — Location column",
	moduleUuid: testUuid("here-column-module"),
	moduleName: "Patients",
	caseType: "patient",
	caseName: "Ada Okafor",
	columns: {
		name: testUuid("here-column-name"),
		position: testUuid("here-column-position"),
	},
} as const;

export function buildHereColumnBlueprint(appId: string): BlueprintDoc {
	const seed = HERE_COLUMN_SEED;
	return buildDoc({
		appId,
		appName: seed.appName,
		caseTypes: [
			{
				name: seed.caseType,
				properties: [
					{ name: "note", label: proseText("Note"), data_type: "text" },
				],
			},
		],
		modules: [
			{
				uuid: seed.moduleUuid,
				name: seed.moduleName,
				caseType: seed.caseType,
				caseListConfig: {
					columns: [
						plainColumn(seed.columns.name, "case_name", "Patient"),
						calculatedColumn(seed.columns.position, "Your position", {
							kind: "here",
						}),
					],
					searchInputs: [],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
				],
			},
		],
	});
}

export function hereColumnRoute(appId: string): string {
	return buildUrl(`/build/${appId}`, {
		kind: "module",
		moduleUuid: HERE_COLUMN_SEED.moduleUuid,
	});
}

export const MIXED_COLUMN_SEED = {
	appName: "Smoke — Appointment list",
	moduleUuid: testUuid("appointment-list"),
	columnUuid: testUuid("appointment-column"),
	reviewModule: testUuid("booking-review"),
	reviewForm: testUuid("booking-visit"),
	reviewColumn: testUuid("booking-label"),
	editorModule: testUuid("booking-search"),
	distanceColumn: testUuid("booking-distance"),
	statusColumn: testUuid("booking-status"),
	caseType: "patient",
	patients: [
		{ name: "Ada", booking: "scheduled" },
		{ name: "Amina", booking: "requested" },
		{ name: "Ana", booking: "cancelled" },
		{ name: "Asha", booking: "confirmed" },
		{ name: "Ben", booking: "scheduled", anotherWorker: true },
	],
} as const;

export function buildMixedColumnBlueprint(appId: string): BlueprintDoc {
	const { appName, moduleUuid, columnUuid, caseType } = MIXED_COLUMN_SEED;
	const { reviewModule, reviewForm, reviewColumn } = MIXED_COLUMN_SEED;
	const { editorModule, distanceColumn, statusColumn } = MIXED_COLUMN_SEED;
	const query = simpleSearchInputDef(
		testUuid("booking-query"),
		"query",
		"Patient name",
		"text",
		"case_name",
	);
	const answer = term(input(query.uuid));
	// January 1 is the saved alternative. The roster test chooses
	// January 2 for a scheduled appointment on either kind of list.
	const savedDay = dateCoerce(term(literal(20_454)));
	const scheduledDay = dateCoerce(term(literal(20_455)));
	const booking = term(prop(caseType, "booking"));
	const doc = buildDoc({
		appId,
		appName,
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
		caseTypes: [
			{
				name: caseType,
				properties: [
					{ name: "point", label: proseText("Home"), data_type: "geopoint" },
					{ name: "booking", label: proseText("Booking"), data_type: "text" },
				],
			},
		],
		modules: [
			{
				uuid: moduleUuid,
				name: "Patients",
				caseType,
				caseListConfig: {
					columns: [
						plainColumn(testUuid("patient-name"), "case_name", "Patient"),
						{
							...calculatedColumn(columnUuid, "Appointment", savedDay, {
								visibleInDetail: false,
							}),
							searchResultCalculation: {
								expression: switchExpr(
									booking,
									[
										switchCase(literal("scheduled"), scheduledDay),
										switchCase(literal("requested"), term(literal("pending"))),
										switchCase(literal("cancelled"), term(literal(""))),
									],
									neq(booking, literal("confirmed")),
								),
							},
						},
					],
					searchInputs: [
						simpleSearchInputDef(
							testUuid("appointment-name"),
							"patient_name",
							"Patient name",
							"text",
							"case_name",
							{ mode: startsWithMode() },
						),
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
				],
			},
			// Keep the first list's Search free of any Details calculation.
			// That journey must still run without retaining a Search page.
			{
				uuid: reviewModule,
				name: "Review bookings",
				caseType,
				caseListConfig: {
					columns: [
						plainColumn(testUuid("booking-name"), "case_name", "Patient"),
						{
							...calculatedColumn(
								reviewColumn,
								"Booking",
								term(literal("Unassigned")),
								{ notOnList: true, visibleInList: false },
							),
							searchResultCalculation: {
								expression: concat(
									term(literal("Booking for ")),
									term(prop(caseType, "case_name")),
								),
							},
						},
					],
					searchInputs: [
						simpleSearchInputDef(
							testUuid("review-name"),
							"review_name",
							"Patient name",
							"text",
							"case_name",
						),
					],
				},
				forms: [
					{
						uuid: reviewForm,
						name: "Record visit",
						type: "followup",
						fields: [
							f({ kind: "text", id: "visit_note", label: "Visit note" }),
						],
					},
					{
						name: "General note",
						type: "survey",
						fields: [f({ kind: "text", id: "general_note" })],
					},
				],
			},
			{
				uuid: editorModule,
				name: "Find appointments",
				caseType,
				caseSearchConfig: { formsReadSearch: true },
				caseListConfig: {
					searchInputs: [query],
					columns: [
						calculatedColumn(
							distanceColumn,
							"Visit location",
							// The label is safe only while the coordinates come from Home.
							ifExpr(
								eq(literal(1), literal(2)),
								term(literal("pending")),
								term(prop(caseType, "point")),
							),
							{
								sort: { direction: "asc", priority: 0, comparator: "distance" },
							},
						),
						{
							...calculatedColumn(
								statusColumn,
								"Visit status",
								term(prop(caseType, "case_name")),
							),
							searchResultCalculation: {
								expression: switchExpr(
									term(literal("Ada")),
									[
										switchCase(literal("Ada"), term(literal(2))),
										switchCase(literal("Bea"), answer),
									],
									answer,
								),
							},
						},
					],
				},
				forms: [
					{
						name: "Check in",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
				],
			},
		],
	});
	return editDoc(doc, (doc) => {
		doc.forms[reviewForm].caseSelections = [
			{
				uuid: testUuid("booking-patient"),
				name: "Choose a patient",
				tag: "patient",
				caseType,
				source: { kind: "choose", module: reviewModule },
			},
		];
	});
}

export const PINNED_SEARCH_SEED = {
	appName: "Smoke appointment details",
	caseType: "patient",
	name: testUuid("pinned-search-name"),
	appointment: testUuid("pinned-search-appointment"),
} as const;

export function buildPinnedSearchBlueprint(appId: string): BlueprintDoc {
	const { appName, caseType, name, appointment } = PINNED_SEARCH_SEED;
	return buildDoc({
		appId,
		appName,
		appSettings: NEW_APP_SETTINGS,
		caseTypes: [{ name: caseType, properties: [] }],
		modules: [
			{
				name: "Patients",
				caseType,
				caseSearchConfig: { formsReadSearch: true },
				caseListConfig: {
					tile: { persistOnForms: true },
					contextAboveForm: { kind: "own-tile", expandDetails: true },
					columns: [
						plainColumn(name, "case_name", "Name", {
							tile: tileCell(0, 0, 12, 1),
						}),
						{
							...calculatedColumn(
								appointment,
								"Appointment",
								dateCoerce(term(literal(0))),
								{ notOnList: true, visibleInList: false },
							),
							searchResultCalculation: {
								expression: ifExpr(
									eq(
										count({
											kind: "cases",
											source: "search-results",
											where: [],
										}),
										literal(51),
									),
									dateCoerce(term(literal(1))),
									term(literal("pending")),
								),
							},
						},
					],
					searchInputs: [
						simpleSearchInputDef(
							testUuid("pinned-search-prompt"),
							"patient_name",
							"Name",
							"text",
							"case_name",
						),
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Visit note" })],
					},
				],
			},
		],
	});
}

export function formRefusedRoute(appId: string): string {
	return buildUrl(`/build/${appId}`, {
		kind: "module",
		moduleUuid: FORM_REFUSED_SEED.moduleUuid,
	});
}

export const SEARCH_CLAIM_SEED = {
	appName: "Smoke — Search claim",
	moduleUuid: testUuid("search-claim-module"),
	moduleName: "Patients",
	formName: "Visit",
	caseType: "patient",
	columnUuid: testUuid("search-claim-name-column"),
	searchInputUuid: testUuid("search-claim-name-input"),
	prompt: { name: "patient_name", label: "Patient name" },
	noteLabel: "Last note",
	/** The persona who searches. */
	searcher: { uuid: testUuid("search-claim-asha"), name: "Asha" },
	/** The persona who owns the matching record. */
	owner: { uuid: testUuid("search-claim-ben"), name: "Ben" },
	match: { caseName: "Kofi Mensah", lastNote: "Seen at the clinic" },
} as const;

export function buildSearchClaimBlueprint(appId: string): BlueprintDoc {
	const seed = SEARCH_CLAIM_SEED;
	const doc = buildDoc({
		appId,
		appName: seed.appName,
		caseTypes: [
			{
				name: seed.caseType,
				properties: [
					{
						name: "last_note",
						label: proseText(seed.noteLabel),
						data_type: "text",
					},
				],
			},
		],
		modules: [
			{
				uuid: seed.moduleUuid,
				name: seed.moduleName,
				caseType: seed.caseType,
				caseListConfig: {
					columns: [plainColumn(seed.columnUuid, "case_name", "Patient")],
					searchInputs: [
						simpleSearchInputDef(
							seed.searchInputUuid,
							seed.prompt.name,
							seed.prompt.label,
							"text",
							"case_name",
							{ mode: fuzzyMode() },
						),
					],
				},
				caseSearchConfig: { formsReadSearch: true },
				forms: [
					{
						name: seed.formName,
						type: "followup",
						fields: [
							f({
								kind: "text",
								id: "last_note",
								label: proseText(seed.noteLabel),
								caseWrite: { caseType: seed.caseType, property: "last_note" },
							}),
						],
					},
				],
			},
		],
	});
	return editDoc(doc, (doc) => {
		doc.personas = {
			[seed.searcher.uuid]: {
				uuid: seed.searcher.uuid,
				name: seed.searcher.name,
			},
			[seed.owner.uuid]: { uuid: seed.owner.uuid, name: seed.owner.name },
		};
		doc.personaOrder = [seed.searcher.uuid, seed.owner.uuid];
	});
}

export const SEARCH_RESULTS_SEED = {
	appName: "Smoke — Search results",
	moduleUuid: testUuid("search-results-module"),
	moduleName: "Patients",
	formName: "Check in",
	caseType: "patient",
	columnUuid: testUuid("search-results-name-column"),
	resultColumnUuid: testUuid("search-results-note-column"),
	searchInputUuid: testUuid("search-results-name-input"),
	prompt: { name: "patient_name", label: "Patient name" },
	noteLabel: "Note",
	match: { caseName: "Kofi Mensah", note: "North village" },
	missing: { caseName: "Mina Okafor" },
} as const;

export function buildSearchResultsBlueprint(appId: string): BlueprintDoc {
	const seed = SEARCH_RESULTS_SEED;
	return buildDoc({
		appId,
		appName: seed.appName,
		caseTypes: [
			{
				name: seed.caseType,
				properties: [
					{ name: "note", label: proseText(seed.noteLabel), data_type: "text" },
				],
			},
		],
		modules: [
			{
				uuid: seed.moduleUuid,
				name: seed.moduleName,
				caseType: seed.caseType,
				caseListConfig: {
					columns: [
						plainColumn(seed.columnUuid, "case_name", "Patient"),
						{
							...calculatedColumn(
								seed.resultColumnUuid,
								"Found in",
								term(prop(seed.caseType, "note")),
							),
							inlineResultProperty: true,
							visibleInDetail: false,
						},
					],
					searchInputs: [
						simpleSearchInputDef(
							seed.searchInputUuid,
							seed.prompt.name,
							seed.prompt.label,
							"text",
							"case_name",
							{ mode: fuzzyMode() },
						),
					],
				},
				caseSearchConfig: { formsReadSearch: true },
				forms: [
					{
						name: seed.formName,
						type: "followup",
						fields: [
							// How many patients the search found.
							f({
								kind: "hidden",
								id: "found",
								calculate: count({
									kind: "cases",
									source: "search-results",
									where: [],
								}),
							}),
							f({
								kind: "text",
								id: "note",
								label: proseText(seed.noteLabel),
								caseWrite: { caseType: seed.caseType, property: "note" },
							}),
						],
					},
				],
			},
		],
	});
}

export const SEARCH_CHOICE_SEED = {
	appName: "Smoke — Search choice",
	moduleUuid: testUuid("search-choice-module"),
	moduleName: "Sites",
	caseType: "site",
	columnUuid: testUuid("search-choice-name-column"),
	radius: {
		uuid: testUuid("search-choice-radius-input"),
		name: "radius",
		label: "Radius in km",
	},
	area: {
		uuid: testUuid("search-choice-area-input"),
		name: "area",
		label: "Area",
	},
	/** The fixed radius both branches start with, in kilometers. */
	startRadiusKm: 2,
	/** About 1.1, 5.6 and 55.6 km east of 0 0 along the equator, each in
	 * the stored geopoint shape: latitude, longitude, altitude, accuracy. */
	sites: [
		{ caseName: "Clinic yard", home: "0 0.01 0 0" },
		{ caseName: "Market", home: "0 0.05 0 0" },
		{ caseName: "Hill farm", home: "0 0.5 0 0" },
	],
} as const;

/** The Radius field applies, once answered, "home is within 2 km of 0 0";
 * the Area field narrows nothing on its own. The journey makes the Radius
 * condition depend on whether Area is answered. */
export function buildSearchChoiceBlueprint(appId: string): BlueprintDoc {
	const seed = SEARCH_CHOICE_SEED;
	return buildDoc({
		appId,
		appName: seed.appName,
		caseTypes: [
			{
				name: seed.caseType,
				properties: [
					{ name: "home", label: proseText("Home"), data_type: "geopoint" },
					{ name: "note", label: proseText("Note"), data_type: "text" },
				],
			},
		],
		modules: [
			{
				uuid: seed.moduleUuid,
				name: seed.moduleName,
				caseType: seed.caseType,
				caseListConfig: {
					columns: [plainColumn(seed.columnUuid, "case_name", "Site")],
					searchInputs: [
						advancedSearchInputDef(
							seed.radius.uuid,
							seed.radius.name,
							seed.radius.label,
							"text",
							whenInput(
								input(seed.radius.uuid),
								within(
									prop(seed.caseType, "home"),
									term(literal("0 0")),
									seed.startRadiusKm,
									"kilometers",
								),
							),
						),
						advancedSearchInputDef(
							seed.area.uuid,
							seed.area.name,
							seed.area.label,
							"text",
							matchAll(),
						),
					],
				},
				caseSearchConfig: { formsReadSearch: true },
				forms: [
					{
						name: "Visit site",
						type: "followup",
						fields: [
							f({
								kind: "text",
								id: "note",
								label: proseText("Note"),
								caseWrite: { caseType: seed.caseType, property: "note" },
							}),
						],
					},
				],
			},
		],
	});
}

export function searchChoiceRoute(appId: string): string {
	return buildUrl(`/build/${appId}`, {
		kind: "search-config",
		moduleUuid: SEARCH_CHOICE_SEED.moduleUuid,
	});
}

export const SEARCH_VALUE_LIST_SEED = {
	appName: "Smoke — Search value list",
	moduleUuid: testUuid("search-value-list-module"),
	moduleName: "Clients",
	caseType: "client",
	columnUuid: testUuid("search-value-list-name-column"),
	region: {
		uuid: testUuid("search-value-list-region-input"),
		name: "region",
		label: "Region",
	},
	age: {
		uuid: testUuid("search-value-list-age-input"),
		name: "age",
		label: "Age",
	},
	/** The region the Region field matches before the journey edits it. */
	startRegion: "north",
	clients: [
		{ caseName: "Ada", region: "north", age: 30 },
		{ caseName: "Bo", region: "south", age: 40 },
		{ caseName: "Cy", region: "east", age: 50 },
		{ caseName: "Di", region: "west", age: 60 },
	],
} as const;

/** The Region field applies, once answered, "region is north"; the Age
 * field, once answered, "age is more than 35". */
export function buildSearchValueListBlueprint(appId: string): BlueprintDoc {
	const seed = SEARCH_VALUE_LIST_SEED;
	return buildDoc({
		appId,
		appName: seed.appName,
		caseTypes: [
			{
				name: seed.caseType,
				properties: [
					{ name: "region", label: proseText("Region"), data_type: "text" },
					{ name: "age", label: proseText("Age"), data_type: "int" },
					{ name: "note", label: proseText("Note"), data_type: "text" },
				],
			},
		],
		modules: [
			{
				uuid: seed.moduleUuid,
				name: seed.moduleName,
				caseType: seed.caseType,
				caseListConfig: {
					columns: [plainColumn(seed.columnUuid, "case_name", "Client")],
					searchInputs: [
						advancedSearchInputDef(
							seed.region.uuid,
							seed.region.name,
							seed.region.label,
							"text",
							whenInput(
								input(seed.region.uuid),
								eq(
									prop(seed.caseType, "region"),
									term(literal(seed.startRegion)),
								),
							),
						),
						advancedSearchInputDef(
							seed.age.uuid,
							seed.age.name,
							seed.age.label,
							"text",
							whenInput(
								input(seed.age.uuid),
								gt(prop(seed.caseType, "age"), term(literal(35))),
							),
						),
					],
				},
				forms: [
					{
						name: "Visit client",
						type: "followup",
						fields: [
							f({
								kind: "text",
								id: "note",
								label: proseText("Note"),
								caseWrite: { caseType: seed.caseType, property: "note" },
							}),
						],
					},
				],
			},
		],
	});
}

export function searchValueListRoute(appId: string): string {
	return buildUrl(`/build/${appId}`, {
		kind: "search-config",
		moduleUuid: SEARCH_VALUE_LIST_SEED.moduleUuid,
	});
}

export const PREVIEW_ANDROID_MEDIA_SEED = {
	appName: "Smoke — Android audio",
	moduleUuid: testUuid("preview-android-media-module"),
	formUuid: testUuid("preview-android-media-form"),
	moduleName: "Visits",
	formName: "Record visit",
	questionLabel: "Listen to the greeting",
	filename: "greeting.amr",
	standIn:
		"This audio plays on Android devices. Your browser can't play it here.",
} as const;

/** An Android-only app whose one survey question's label plays `assetId`, an AMR recording. */
export function buildPreviewAndroidMediaBlueprint(
	appId: string,
	assetId: MediaAssetId,
): BlueprintDoc {
	const seed = PREVIEW_ANDROID_MEDIA_SEED;
	return buildDoc({
		appId,
		appName: seed.appName,
		appSettings: {
			showSavedForms: false,
			showIncompleteForms: false,
			runsOnlyOn: "android",
		},
		modules: [
			{
				uuid: seed.moduleUuid,
				name: seed.moduleName,
				forms: [
					{
						uuid: seed.formUuid,
						name: seed.formName,
						type: "survey",
						fields: [
							f({
								kind: "text",
								id: "greeting",
								label: proseText(seed.questionLabel),
								label_media: { audio: assetId },
							}),
						],
					},
				],
			},
		],
	});
}

export function previewAndroidMediaRoute(appId: string): string {
	return buildUrl(`/build/${appId}`, {
		kind: "form",
		moduleUuid: PREVIEW_ANDROID_MEDIA_SEED.moduleUuid,
		formUuid: PREVIEW_ANDROID_MEDIA_SEED.formUuid,
	});
}

export const REGISTER_FROM_LIST_SEED = {
	appName: "Smoke — Register from list",
	hostUuid: testUuid("register-from-list-host"),
	hostName: "Patients",
	registrationUuid: testUuid("register-from-list-registration"),
	registrationName: "Registration",
	formUuid: testUuid("register-from-list-form"),
	formName: "Register patient",
	caseType: "patient",
	columnUuid: testUuid("register-from-list-name-column"),
	/** The patient already on the device, so the list shows a row. */
	existing: "Ada",
	/** The patient the journey registers from the list. */
	registered: "Kofi",
} as const;

/** `Patients` lists patients for a follow-up and offers no registration yet;
 *  `Registration` holds the one registration form of patients, which the
 *  journey offers on the list. */
export function buildRegisterFromListBlueprint(appId: string): BlueprintDoc {
	const seed = REGISTER_FROM_LIST_SEED;
	const column = () => [plainColumn(seed.columnUuid, "case_name", "Name")];
	return buildDoc({
		appId,
		appName: seed.appName,
		caseTypes: [{ name: seed.caseType, properties: [] }],
		modules: [
			{
				uuid: seed.hostUuid,
				name: seed.hostName,
				caseType: seed.caseType,
				caseListConfig: { columns: column(), searchInputs: [] },
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: proseText("Note") })],
					},
				],
			},
			{
				uuid: seed.registrationUuid,
				name: seed.registrationName,
				caseType: seed.caseType,
				caseListConfig: {
					columns: [
						plainColumn(
							testUuid("register-from-list-registration-name"),
							"case_name",
							"Name",
						),
					],
					searchInputs: [],
				},
				forms: [
					{
						uuid: seed.formUuid,
						name: seed.formName,
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "case_name",
								label: proseText("Name"),
								caseWrite: { caseType: seed.caseType, property: "case_name" },
							}),
						],
					},
				],
			},
		],
	});
}

/** The host's Results canvas, where the setting lives. */
export function registerFromListRoute(appId: string): string {
	return buildUrl(`/build/${appId}`, {
		kind: "cases",
		moduleUuid: REGISTER_FROM_LIST_SEED.hostUuid,
	});
}

export const SEARCH_START_REFUSED_SEED = {
	appName: "Smoke — Search start refused",
	moduleUuid: testUuid("search-start-refused-module"),
	moduleName: "Patients",
	formUuid: testUuid("search-start-refused-form"),
	formName: "Visit",
	caseType: "patient",
	columnUuid: testUuid("search-start-refused-name-column"),
	searchInputUuid: testUuid("search-start-refused-place-input"),
	prompt: { name: "place", label: "Place" },
	noteLabel: "Visit note",
	entryPoint: {
		uuid: testUuid("search-start-refused-entry-point"),
		id: "visit_patient",
	},
	patient: { caseName: "Kofi Mensah" },
} as const;

export function buildSearchStartRefusedBlueprint(appId: string): BlueprintDoc {
	const seed = SEARCH_START_REFUSED_SEED;
	const doc = buildDoc({
		appId,
		appName: seed.appName,
		caseTypes: [
			{
				name: seed.caseType,
				properties: [
					{ name: "note", label: proseText(seed.noteLabel), data_type: "text" },
				],
			},
		],
		modules: [
			{
				uuid: seed.moduleUuid,
				name: seed.moduleName,
				caseType: seed.caseType,
				caseListConfig: {
					columns: [plainColumn(seed.columnUuid, "case_name", "Patient")],
					searchInputs: [
						simpleSearchInputDef(
							seed.searchInputUuid,
							seed.prompt.name,
							seed.prompt.label,
							"text",
							"case_name",
							// The worker's primary place, which a worker assigned
							// nowhere holds no key for.
							{ default: term(sessionUser("commcare_location_id")) },
						),
					],
				},
				caseSearchConfig: { formsReadSearch: true },
				forms: [
					{
						uuid: seed.formUuid,
						name: seed.formName,
						type: "followup",
						fields: [
							f({
								kind: "text",
								id: "note",
								label: proseText(seed.noteLabel),
								caseWrite: { caseType: seed.caseType, property: "note" },
							}),
						],
					},
				],
			},
		],
	});
	return editDoc(doc, (doc) => {
		const form = doc.forms[seed.formUuid];
		if (form === undefined) throw new Error("The visit form is missing.");
		form.entryPoint = { uuid: seed.entryPoint.uuid, id: seed.entryPoint.id };
	});
}

/** The deep link's own page in App setup, where Preview launches it. */
export function searchStartRefusedRoute(appId: string): string {
	return buildUrl(`/build/${appId}`, {
		kind: "app-setup",
		section: "deep-links",
	});
}

export const ANDROID_DEEP_LINK_VISIT_SEED = {
	appName: "Smoke — Android deep link visit",
	moduleUuid: testUuid("android-deep-link-module"),
	moduleName: "Patients",
	formUuid: testUuid("android-deep-link-form"),
	formName: "Visit",
	caseType: "patient",
	columnUuid: testUuid("android-deep-link-name-column"),
	noteLabel: "Visit note",
	entryPoint: {
		uuid: testUuid("android-deep-link-entry-point"),
		id: "visit_patient",
	},
	patient: { caseName: "Ama Owusu" },
} as const;

/** An app that runs only on Android, whose follow-up returns to the previous
 *  screen after it is submitted and has a deep link of its own. */
export function buildAndroidDeepLinkVisitBlueprint(
	appId: string,
): BlueprintDoc {
	const seed = ANDROID_DEEP_LINK_VISIT_SEED;
	const doc = buildDoc({
		appId,
		appName: seed.appName,
		appSettings: {
			showSavedForms: false,
			showIncompleteForms: false,
			runsOnlyOn: "android",
		},
		caseTypes: [
			{
				name: seed.caseType,
				properties: [
					{ name: "note", label: proseText(seed.noteLabel), data_type: "text" },
				],
			},
		],
		modules: [
			{
				uuid: seed.moduleUuid,
				name: seed.moduleName,
				caseType: seed.caseType,
				caseListConfig: {
					columns: [plainColumn(seed.columnUuid, "case_name", "Patient")],
					searchInputs: [],
				},
				forms: [
					{
						uuid: seed.formUuid,
						name: seed.formName,
						type: "followup",
						postSubmit: "previous",
						fields: [
							f({
								kind: "text",
								id: "note",
								label: proseText(seed.noteLabel),
								caseWrite: { caseType: seed.caseType, property: "note" },
							}),
						],
					},
				],
			},
		],
	});
	return editDoc(doc, (doc) => {
		const form = doc.forms[seed.formUuid];
		if (form === undefined) throw new Error("The visit form is missing.");
		form.entryPoint = { uuid: seed.entryPoint.uuid, id: seed.entryPoint.id };
	});
}
