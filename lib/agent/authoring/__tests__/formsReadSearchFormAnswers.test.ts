// A form check of a form whose menu reads the search, given no answers,
// reads each Search field's starting value, as the Search screen fills its
// prompts. A starting value over data the worker's device lacks (the primary
// place of a worker assigned nowhere) stops that search on a phone, and the
// check says so in the words Preview shows, as an input error rather than an
// evaluator fault.

import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import {
	promptLookupContext,
	promptLookupRows,
	searchPromptWorkerPlaceFixture,
	WORKER_PLACE_SEARCH_MENUS,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import {
	advancedSearchInputDef,
	hiddenSearchInputDef,
	plainColumn,
	type SearchInputDef,
	simpleSearchInputDef,
	type Uuid,
} from "@/lib/domain";
import {
	type Expression,
	eq,
	ifExpr,
	input,
	literal,
	matchAll,
	matchesPattern,
	prop,
	sessionContext,
	sessionUser,
	term,
	whenInput,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { readFormSearchAnswers } from "@/lib/preview/caseListRegistration";
import {
	androidDevice,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { WORKER_INFORMATION_REFUSAL } from "@/lib/preview/engine/dataRefusal";
import { FormEvaluationInputError } from "@/lib/preview/engine/evaluateForm";
import {
	previewAsMe,
	previewSessionValues,
} from "@/lib/preview/engine/identity";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import {
	formSearchContext,
	formsReadSearchFormAnswers,
} from "../evaluationContext";

const MODULE = testUuid("forms-read-search-answers-module");
const FORM = testUuid("forms-read-search-answers-form");

function searchStartingOn(key: "commcare_first_name" | "commcare_location_id") {
	return searchApp([
		simpleSearchInputDef(
			testUuid("forms-read-search-answers-input"),
			"patient_name",
			"Patient name",
			"text",
			"case_name",
			{ default: term(sessionUser(key)) },
		),
	]);
}

function searchApp(
	searchInputs: SearchInputDef[],
	answer?: { uuid: Uuid; condition?: Expression },
) {
	return buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "period", label: proseText("Period"), data_type: "date" },
				],
			},
		],
		modules: [
			{
				uuid: MODULE,
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					columns: [
						plainColumn(
							testUuid("forms-read-search-answers-name"),
							"case_name",
							"Name",
						),
					],
					searchInputs,
					...(answer?.condition && { searchCondition: answer.condition }),
				},
				caseSearchConfig: { formsReadSearch: true },
				forms: [
					{
						uuid: FORM,
						name: "Check in",
						type: "followup",
						fields: [
							answer
								? f({
										id: "searched_name",
										kind: "hidden",
										calculate: term(input(answer.uuid)),
									})
								: f({ kind: "text", id: "note", label: "Note" }),
						],
					},
				],
			},
		],
	});
}

function workerOf(doc: ReturnType<typeof searchStartingOn>) {
	const identity = previewAsMe({ id: "worker", name: "Amina Diallo" }, doc);
	if (identity === null) throw new Error("The fixture has no worker.");
	return identity;
}

function answers(
	doc: ReturnType<typeof searchStartingOn>,
	searchAnswers?: { name: string; value: string }[],
	device = webAppsDevice(),
) {
	const identity = workerOf(doc);
	return formsReadSearchFormAnswers(
		doc,
		{
			formUuid: FORM,
			...(searchAnswers === undefined ? {} : { searchAnswers }),
		},
		{
			identity,
			device,
			cases: { rows: [], indices: [] },
			lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		},
	);
}

it("reads each Search field's starting value from the worker's session", async () => {
	expect(await answers(searchStartingOn("commcare_first_name"))).toEqual([
		{ name: "patient_name", value: "Amina" },
	]);
});

it("carries raw endpoints to the form’s single instance projection", async () => {
	const doc = searchApp([
		simpleSearchInputDef(
			testUuid("form-search-period"),
			"period",
			"Period",
			"date-range",
			"period",
			{
				default: {
					kind: "term",
					term: { kind: "literal", value: "2024-01-01 to 2024-12-31" },
				},
			},
		),
	]);
	expect(await answers(doc)).toEqual([
		{ name: "=from:period", value: "2024-01-01" },
		{ name: "=to:period", value: "2024-12-31" },
	]);
});

it("reports a starting value over a key the worker's device lacks as the refusal a phone shows", async () => {
	const read = answers(searchStartingOn("commcare_location_id"));
	await expect(read).rejects.toBeInstanceOf(FormEvaluationInputError);
	await expect(read).rejects.toThrow(/worker information you don't have/);
});

// The Search screen opens before the form whatever answers the check
// supplies, and it reads each hidden value as it opens
// (`searchRunState.ts::openSearchRunState`, Core's query manager), so a hidden
// value over a key the worker's device lacks stops the search there, as it
// stops Preview's Search screen.
it("reports a hidden value over a key the worker's device lacks, with answers supplied or not", async () => {
	const doc = searchApp([
		simpleSearchInputDef(
			testUuid("forms-read-search-answers-input"),
			"patient_name",
			"Patient name",
			"text",
			"case_name",
		),
		hiddenSearchInputDef(
			testUuid("forms-read-search-answers-hidden"),
			"place",
			"Place",
			term(sessionUser("commcare_location_id")),
		),
	]);
	for (const supplied of [
		undefined,
		[{ name: "patient_name", value: "Ada" }],
	]) {
		const read = answers(doc, supplied);
		await expect(read).rejects.toBeInstanceOf(FormEvaluationInputError);
		await expect(read).rejects.toThrow(
			/This search doesn't open on a phone\. This search reads worker information you don't have/,
		);
	}
});

/* Preview's form screen reads the same moment: a form of the menu opened by a
 * form link, with no completed search behind it, which Web Apps rebuilds
 * through the menu's query step (`caseListRegistration.ts::readFormSearchAnswers`).
 * It opens the Search screen through the same `openSearchRunState`, so the
 * same app reads the same starting values in both, and is refused at the same
 * step in both. */
function previewFormRead(doc: ReturnType<typeof searchStartingOn>) {
	const module = doc.modules[MODULE];
	return readFormSearchAnswers({
		searchInputs: module?.caseListConfig?.searchInputs ?? [],
		admission: { kind: "not-applicable" },
		formsReadSearch: true,
		searchState: undefined,
		openedByLink: true,
		world: {
			session: previewSessionValues(workerOf(doc), webAppsDevice()),
			environment: {
				doc,
				moduleUuid: MODULE,
				sessionData: {},
				caseDatabase: { rows: [], indices: [] },
			},
		},
	});
}

it("reads the starting values Preview's form screen reads", async () => {
	const doc = searchStartingOn("commcare_first_name");
	expect(previewFormRead(doc)).toEqual({
		kind: "read",
		value: new Map([["patient_name", "Amina"]]),
	});
	expect(await answers(doc)).toEqual([
		{ name: "patient_name", value: "Amina" },
	]);
});

it.each([
	[
		"a hidden value",
		[
			simpleSearchInputDef(
				testUuid("forms-read-search-answers-input"),
				"patient_name",
				"Patient name",
				"text",
				"case_name",
			),
			hiddenSearchInputDef(
				testUuid("forms-read-search-answers-hidden"),
				"place",
				"Place",
				term(sessionUser("commcare_location_id")),
			),
		],
	],
	[
		"a required condition",
		[
			simpleSearchInputDef(
				testUuid("forms-read-search-answers-input"),
				"patient_name",
				"Patient name",
				"text",
				"case_name",
				{
					required: {
						when: eq(
							term(sessionUser("commcare_location_id")),
							literal("north"),
						),
						message: "Add a name",
					},
				},
			),
		],
	],
] as const)(
	"refuses %s over a key the worker's device lacks in Preview's form screen and in the form check alike",
	async (_label, inputs) => {
		const doc = searchApp([...inputs]);
		const read = previewFormRead(doc);
		expect(read.kind).toBe("refused");
		if (read.kind === "refused")
			expect(read.refusal.reason).toEqual(WORKER_INFORMATION_REFUSAL);
		await expect(answers(doc)).rejects.toThrow(
			/This search doesn't open on a phone\. This search reads worker information you don't have/,
		);
	},
);

function checkAnswerOnlyForm(
	doc: ReturnType<typeof searchApp>,
	searchAnswers?: { name: string; value: string }[],
	device = webAppsDevice(),
) {
	return formSearchContext(
		doc,
		{ formUuid: FORM, searchAnswers },
		{
			appId: undefined,
			projectId: "test-project",
			identity: workerOf(doc),
			device,
			cases: { rows: [], indices: [] },
			lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
			store: undefined,
			restoreScope: undefined,
			scenario: false,
		},
	);
}

it("keeps an untouched empty Android starting answer beside an edit until that prompt is cleared", async () => {
	const region = testUuid("empty-starting-region");
	const doc = searchApp(
		[
			simpleSearchInputDef(
				testUuid("empty-region-patient"),
				"patient_name",
				"Patient name",
				"text",
				"case_name",
			),
			hiddenSearchInputDef(region, "region", "Region", term(literal(""))),
		],
		{ uuid: region },
	);
	const edited = { name: "patient_name", value: "Ada" };
	const empty = { name: "region", value: "" };
	await expect(
		checkAnswerOnlyForm(doc, [edited], androidDevice()),
	).resolves.toEqual({
		searchAnswers: [edited, empty],
	});
	await expect(
		checkAnswerOnlyForm(doc, [edited, empty], androidDevice()),
	).resolves.toEqual({
		searchAnswers: [edited],
	});
	await expect(checkAnswerOnlyForm(doc, [edited])).resolves.toEqual({
		searchAnswers: [edited],
	});
});

it("checks a later requirement after a valid Search pattern when the form reads answers alone", async () => {
	const uuid = testUuid("checked-name");
	const doc = searchApp(
		[
			simpleSearchInputDef(uuid, "query", "Name", "text", "case_name", {
				default: term(literal("Amina")),
				validation: { rule: matchesPattern(input(uuid), "^A.*") },
			}),
			simpleSearchInputDef(
				testUuid("checked-period"),
				"period",
				"Period",
				"date",
				"period",
				{
					required: {
						when: eq(
							term(sessionUser("commcare_location_id")),
							literal("north"),
						),
					},
				},
			),
		],
		{ uuid },
	);
	const check = checkAnswerOnlyForm(doc);
	await expect(check).rejects.toBeInstanceOf(FormEvaluationInputError);
	await expect(check).rejects.toThrow(/worker information you don't have/);
});

it("checks a generated Search pattern before accepting supplied answers without Results", async () => {
	const uuid = testUuid("generated-name");
	const name = input(uuid);
	const condition = ifExpr(
		matchesPattern(sessionContext("username"), term(name)),
		whenInput(name, eq(prop("patient", "case_name"), name)),
		matchAll(),
	);
	const startingOn = (start: string) =>
		searchApp(
			[
				advancedSearchInputDef(uuid, "query", "Name", "text", matchAll(), {
					default: term(literal(start)),
				}),
			],
			{ uuid, condition },
		);
	const supplied = [{ name: "query", value: "Ada" }];
	const check = checkAnswerOnlyForm(startingOn("[a"), supplied);
	await expect(check).rejects.toBeInstanceOf(FormEvaluationInputError);
	await expect(check).rejects.toThrow(/couldn’t run a check for “Name”/);
	await expect(
		checkAnswerOnlyForm(startingOn("Amina"), supplied),
	).resolves.toEqual({
		searchAnswers: supplied,
	});
});

it("reads a completed search's answers on Preview's form screen, opening no Search screen", () => {
	const doc = searchStartingOn("commcare_location_id");
	const read = readFormSearchAnswers({
		searchInputs: doc.modules[MODULE]?.caseListConfig?.searchInputs ?? [],
		admission: { kind: "not-applicable" },
		formsReadSearch: true,
		searchState: {
			kind: "completed",
			attempt: 1,
			submission: "search-1",
			answers: { patient_name: "Ada" },
			matchCount: 1,
		},
		openedByLink: false,
		world: {
			session: previewSessionValues(workerOf(doc), webAppsDevice()),
			environment: { doc, moduleUuid: MODULE, sessionData: {} },
		},
	});
	expect(read).toEqual({
		kind: "read",
		value: new Map([["patient_name", "Ada"]]),
	});
});

/* A Search screen of one field that starts on a choice its list does not
 * offer fails as Core's query manager is built
 * (`RemoteQuerySessionManager.refreshItemSetChoices`: one round per field,
 * and the round that lets the choice go is still dirty, "Invalid itemset
 * state"), so the form check and Preview's form screen, which both open the
 * Search screen through `openSearchRunState`, refuse there alike.
 * `SearchPromptRuntimeTest` holds Core to the same menu. */
it("refuses a one-field Search screen whose starting choice its list doesn't offer, in Preview's form screen and in the form check alike", async () => {
	if (promptLookupContext.kind !== "available")
		throw new Error("The prompt fixture holds its lookup tables.");
	const base = searchPromptWorkerPlaceFixture();
	const moduleUuid =
		base.moduleOrder[
			WORKER_PLACE_SEARCH_MENUS.indexOf("unoffered-choice-alone")
		];
	const module = base.modules[moduleUuid];
	if (module === undefined) throw new Error("The fixture has the menu.");
	const doc = {
		...base,
		modules: {
			...base.modules,
			[moduleUuid]: {
				...module,
				caseSearchConfig: { formsReadSearch: true as const },
			},
		},
	};
	const formUuid = doc.formOrder[moduleUuid]?.[0];
	if (formUuid === undefined) throw new Error("The menu has a form.");
	const snapshot = {
		projectRevision: "1",
		definitions: promptLookupContext.definitions,
		rowsByTable: promptLookupRows,
	};
	const read = readFormSearchAnswers({
		searchInputs: module.caseListConfig?.searchInputs ?? [],
		admission: { kind: "not-applicable" },
		formsReadSearch: true,
		searchState: undefined,
		openedByLink: true,
		world: {
			session: previewSessionValues(workerOf(doc), webAppsDevice()),
			environment: {
				doc,
				moduleUuid,
				sessionData: {},
				lookup: previewLookupData(snapshot),
				caseDatabase: { rows: [], indices: [] },
			},
		},
	});
	expect(read.kind).toBe("refused");
	if (read.kind === "refused")
		expect(read.refusal.reason).toMatchObject({
			kind: "unoffered-starting-choice",
			input: "Region",
		});
	await expect(
		formsReadSearchFormAnswers(
			doc,
			{ formUuid },
			{
				identity: workerOf(doc),
				device: webAppsDevice(),
				cases: { rows: [], indices: [] },
				lookup: snapshot,
			},
		),
	).rejects.toThrow(
		/This search doesn't open on a phone\. Search field “Region” starts on a choice its list doesn't offer\./,
	);
});

/* The device seeds each hidden prompt's value as it builds the Search screen
 * (`RemoteQuerySessionManager.initUserAnswers` walks every prompt), so a form
 * of the menu reads that value beside the starting values or the answers the
 * worker gave. No worker answers it, so the check works it out rather than
 * taking it. */
function searchWithHiddenRegion() {
	return searchApp([
		simpleSearchInputDef(
			testUuid("forms-read-search-answers-input"),
			"patient_name",
			"Patient name",
			"text",
			"case_name",
		),
		hiddenSearchInputDef(
			testUuid("forms-read-search-answers-hidden"),
			"region",
			"Region",
			term(sessionUser("commcare_first_name")),
		),
	]);
}

it("reads a hidden value beside the starting values, in the form check and Preview's form screen alike", async () => {
	const doc = searchWithHiddenRegion();
	expect(await answers(doc)).toEqual([{ name: "region", value: "Amina" }]);
	expect(previewFormRead(doc)).toEqual({
		kind: "read",
		value: new Map([["region", "Amina"]]),
	});
});

it("reads a hidden value beside the answers the check supplies", async () => {
	await expect(
		answers(searchWithHiddenRegion(), [{ name: "patient_name", value: "Ada" }]),
	).resolves.toEqual([
		{ name: "patient_name", value: "Ada" },
		{ name: "region", value: "Amina" },
	]);
});

it("reads the initial, replaced, and cleared Android hidden prompt when a form follows Search", async () => {
	const doc = searchWithHiddenRegion();
	const read = (value?: string) =>
		answers(
			doc,
			value === undefined ? [] : [{ name: "region", value }],
			androidDevice(),
		);
	expect(await read()).toEqual([{ name: "region", value: "Amina" }]);
	expect(await read("south")).toEqual([{ name: "region", value: "south" }]);
	expect(await read("")).toEqual([{ name: "region", value: "" }]);
});

it("refuses an answer for a hidden value, which the search works out itself", async () => {
	await expect(
		answers(searchWithHiddenRegion(), [{ name: "region", value: "north" }]),
	).rejects.toThrow(
		"Web Apps doesn't show region on the Search screen. You can leave region out to use the value the screen supplies",
	);
});

it("names a Search answer supplied twice as that, not as a date range", async () => {
	await expect(
		answers(searchWithHiddenRegion(), [
			{ name: "patient_name", value: "Ada" },
			{ name: "patient_name", value: "Bea" },
		]),
	).rejects.toThrow(
		"Supply each Search answer once. patient_name appears more than once.",
	);
});

it("refuses a search for blank in an Android form check, whose Search screen draws no box", async () => {
	const doc = searchApp([
		simpleSearchInputDef(
			testUuid("forms-read-search-answers-input"),
			"patient_name",
			"Patient name",
			"text",
			"patient_name",
			{ allowBlank: true },
		),
	]);
	const read = (device: ReturnType<typeof webAppsDevice>) =>
		formsReadSearchFormAnswers(
			doc,
			{
				formUuid: FORM,
				searchAnswers: [{ name: "patient_name:blank", value: "true" }],
			},
			{
				identity: workerOf(doc),
				device,
				cases: { rows: [], indices: [] },
				lookup: {
					projectRevision: "0",
					definitions: [],
					rowsByTable: new Map(),
				},
			},
		);
	expect(await read(webAppsDevice())).toEqual([
		{ name: "=blank:patient_name", value: "true" },
	]);
	await expect(read(androidDevice())).rejects.toThrow(
		"Android's Search screen shows patient_name without the box to also find blank",
	);
});

it("refuses an answer for a field Web Apps doesn't draw, and takes it on Android", async () => {
	const doc = searchApp([
		simpleSearchInputDef(
			testUuid("forms-read-search-answers-region"),
			"region",
			"Region",
			"text",
			"region",
			{ hidden: true, default: term(literal("north")) },
		),
	]);
	const read = (device: ReturnType<typeof webAppsDevice>) =>
		formsReadSearchFormAnswers(
			doc,
			{
				formUuid: FORM,
				searchAnswers: [{ name: "region", value: "south" }],
			},
			{
				identity: workerOf(doc),
				device,
				cases: { rows: [], indices: [] },
				lookup: {
					projectRevision: "0",
					definitions: [],
					rowsByTable: new Map(),
				},
			},
		);
	await expect(read(webAppsDevice())).rejects.toThrow(
		"Web Apps doesn't show region on the Search screen. You can leave region out",
	);
	expect(await read(androidDevice())).toEqual([
		{ name: "region", value: "south" },
	]);
});
