// A form check of a form whose menu reads the search, given no answers,
// reads each Search field's starting value, as the Search screen fills its
// prompts. A starting value over data the worker's device lacks (the primary
// place of a worker assigned nowhere) stops that search on a phone, and the
// check says so in the words Preview shows, as an input error rather than an
// evaluator fault.

import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import {
	promptLookupContext,
	promptLookupRows,
	searchPromptWorkerPlaceFixture,
	WORKER_PLACE_SEARCH_MENUS,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import {
	advancedSearchInputDef,
	hiddenSearchInputDef,
	type OrdinarySearchInputOptions,
	plainColumn,
	type SearchInputDef,
	simpleSearchInputDef,
	type Uuid,
} from "@/lib/domain";
import {
	count,
	type Expression,
	eq,
	ifExpr,
	input,
	literal,
	matchAll,
	matchesPattern,
	neq,
	or,
	prop,
	sessionContext,
	sessionUser,
	tableColumn,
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
import {
	evaluateSearch,
	FormEvaluationInputError,
} from "@/lib/preview/engine/evaluateForm";
import {
	previewAsMe,
	previewSessionValues,
} from "@/lib/preview/engine/identity";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import * as runtimeBindings from "@/lib/preview/engine/runtimeBindings";
import {
	evaluateFormSearchDefaultsSnapshot,
	type SearchEvaluationInput,
} from "@/lib/preview/engine/searchEvaluation";
import * as searchExpressions from "@/lib/preview/engine/searchExpressionEvaluation";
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
	lookup: Parameters<typeof formSearchContext>[2]["lookup"] = {
		projectRevision: "0",
		definitions: [],
		rowsByTable: new Map(),
	},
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
			lookup,
			store: undefined,
			restoreScope: undefined,
			scenario: false,
		},
	);
}

function districtLookup() {
	if (promptLookupContext.kind !== "available")
		throw new Error("The district choices need their lookup table.");
	const lookup = {
		projectRevision: "1",
		definitions: promptLookupContext.definitions,
		rowsByTable: promptLookupRows,
	};
	const table = lookup.definitions[0];
	const [code, label] = table.columns;
	const options = {
		kind: "lookup" as const,
		tableId: table.id,
		valueColumnId: code.id,
		labelColumnId: label.id,
	};
	return { lookup, table, code, options };
}

function districtChoices(
	widget: "select" | "checkboxes" | "text",
	source: "lookup" | "answers" | "chain" | "siblings" = "lookup",
	extra = 0,
) {
	const { lookup, table, code, options } = districtLookup();
	const clinic = testUuid("clinic-selection");
	const district = testUuid("district-selection");
	const backup = testUuid("backup-district-selection");
	const offers = (uuid: Uuid) =>
		eq(tableColumn(table.id, code.id), input(uuid));
	const fieldName = term({
		kind: "choice-row-node",
		detail: "search-field-name",
	});
	const clinicOptions: OrdinarySearchInputOptions =
		source !== "answers"
			? { ...options, filter: or(offers(district), offers(backup)) }
			: {
					kind: "query",
					tableId: table.id,
					rows: {
						kind: "filtered-nodes",
						of: term({ kind: "search-field-nodes" }),
						where: [neq(fieldName, literal("clinic"))],
					},
					rowLabel: fieldName,
					rowValue: term({ kind: "choice-row-node" }),
					rowSort: term({ kind: "choice-row-node" }),
				};
	const doc = searchApp(
		[
			...(source === "chain"
				? [
						advancedSearchInputDef(
							testUuid("clinic-room"),
							"room",
							"Room",
							"select",
							matchAll(),
							{
								default: term(literal("north")),
								options: { ...options, filter: offers(clinic) },
							},
						),
					]
				: []),
			advancedSearchInputDef(clinic, "clinic", "Clinic", "select", matchAll(), {
				default: term(literal("north")),
				options: clinicOptions,
			}),
			advancedSearchInputDef(
				district,
				"district",
				"District",
				widget,
				matchAll(),
				{
					default: term(literal("north")),
					...(widget === "text" ? {} : { options }),
				},
			),
			advancedSearchInputDef(backup, "backup", "Backup", "select", matchAll(), {
				default: term(literal("east")),
				options,
			}),
			...Array.from({ length: extra }, (_, index) =>
				advancedSearchInputDef(
					testUuid(`additional-picker-${index}`),
					`extra_${index}`,
					`Additional ${index}`,
					"select",
					matchAll(),
					source === "siblings"
						? { default: term(literal("north")), options: clinicOptions }
						: { options },
				),
			),
		],
		{ uuid: clinic },
	);
	return { doc, lookup };
}

it.each(["select", "checkboxes", "text"] as const)(
	"updates an earlier Clinic default after an Android District %s edit in a form and in Results",
	async (widget) => {
		const { doc, lookup } = districtChoices(widget);
		const device = androidDevice();
		const district = { name: "district", value: "south" };
		const clinic = { name: "clinic", value: "north" };
		const backup = { name: "backup", value: "east" };
		const expected =
			widget === "text" ? [clinic, district, backup] : [district, backup];
		await expect(
			checkAnswerOnlyForm(doc, [district], device, lookup),
		).resolves.toEqual({ searchAnswers: expected });
		const results = await evaluateSearch(
			doc,
			{ moduleUuid: MODULE, answers: [district] },
			{
				identity: workerOf(doc),
				device,
				cases: { rows: [], indices: [] },
				lookup,
			},
		);
		expect(results.hasSubmitted).toBe(true);
		expect(
			Array.from(results.expressionValues, ([name, value]) => ({
				name,
				value,
			})),
		).toEqual(expected);
	},
);

it("replays the Clinic kept by an Android District text edit until a spinner changes", async () => {
	const { doc, lookup } = districtChoices("text");
	const context = {
		identity: workerOf(doc),
		device: androidDevice(),
		cases: { rows: [], indices: [] },
		lookup,
	};
	const search = (input: Omit<SearchEvaluationInput, "moduleUuid">) =>
		evaluateSearch(doc, { moduleUuid: MODULE, ...input }, context);
	const select = async (
		answers: NonNullable<SearchEvaluationInput["answers"]>,
	) => {
		const replay = await search({ answers, submittedForChoice: true });
		// Selection compares the whole submission, including private
		// observations that the worker and the form never see.
		expect(replay.inputValues).toEqual(
			new Map(answers.map(({ name, value }) => [name, value])),
		);
		return replay;
	};
	const district = { name: "district", value: "south" };
	const clinic = { name: "clinic", value: "north" };
	const backup = { name: "backup", value: "east" };
	const edited = await search({ answers: [district] });
	if (!edited.submitted) throw new Error("The District edit did not submit.");
	const replay = await select(edited.submitted);
	for (const result of [edited, replay]) {
		expect(result.displayedAnswers).toEqual([clinic, district, backup]);
		expect(Object.fromEntries(result.expressionValues)).toEqual({
			clinic: "north",
			district: "south",
			backup: "east",
		});
	}

	// South would be offered after a refresh, but wasn't offered when
	// the worker last saw the Clinic choices.
	const forged = await search({
		answers: edited.submitted.map((answer) =>
			answer.name === "clinic" ? { ...answer, value: "south" } : answer,
		),
		submittedForChoice: true,
	});
	expect(forged.inputValues.has("clinic")).toBe(false);

	// District opened on North. Clearing it removes its node, so no
	// picker could have seen an explicitly present empty District.
	const reading = "=choice:district";
	expect(edited.submitted).toContainEqual({ name: reading, value: "=north" });
	const tampered = edited.submitted.map((answer) =>
		answer.name === reading ? { ...answer, value: "=" } : answer,
	);
	const refused = await search({ answers: tampered, submittedForChoice: true });
	expect(refused.inputValues.get(reading)).not.toBe("=");
	expect(refused.inputValues).not.toEqual(
		new Map(tampered.map(({ name, value }) => [name, value])),
	);

	const changed = { name: "backup", value: "south" };
	const refreshed = await search({
		submitted: edited.submitted,
		entry: { draft: edited.draft, errors: edited.errors },
		answers: [changed],
	});
	if (!refreshed.submitted) throw new Error("The Backup edit did not submit.");
	const selected = await select(refreshed.submitted);
	for (const result of [refreshed, selected]) {
		expect(result.displayedAnswers).toEqual([district, changed]);
		expect(Object.fromEntries(result.expressionValues)).toEqual({
			district: "south",
			backup: "south",
		});
	}
});

it("applies an Android range at its first endpoint before refreshing Clinic in a form and in Results", async () => {
	const { lookup, options } = districtLookup();
	const period = testUuid("clinic-period");
	const clinic = testUuid("clinic-with-period");
	const doc = searchApp(
		[
			simpleSearchInputDef(period, "period", "Period", "date-range", "period", {
				mode: { kind: "range" },
				default: term(literal("__range__2024-06-02__2024-06-03")),
			}),
			advancedSearchInputDef(clinic, "clinic", "Clinic", "select", matchAll(), {
				default: term(literal("north")),
				options: {
					...options,
					filter: eq(count(term(input(period))), literal(1)),
				},
			}),
			advancedSearchInputDef(
				testUuid("clinic-period-backup"),
				"backup",
				"Backup",
				"select",
				matchAll(),
				{ default: term(literal("east")), options },
			),
		],
		{ uuid: clinic },
	);
	const device = androidDevice();
	const backup = { name: "backup", value: "south" };
	// Mixing the new start with the old end would reverse the range
	// and leave no Period node when Backup refreshes the choices.
	const edits = [
		{ name: "period:from", value: "2025-01-01" },
		backup,
		{ name: "period:to", value: "2025-01-02" },
	];
	const west = new Date("2025-01-01T00:00:00Z").getTimezoneOffset() > 0;
	const expected = [
		{
			name: "period",
			value: west
				? "__range__2024-12-31__2025-01-01"
				: "__range__2025-01-01__2025-01-02",
		},
		{ name: "clinic", value: "north" },
		backup,
	];
	await expect(
		checkAnswerOnlyForm(doc, edits, device, lookup),
	).resolves.toEqual({
		searchAnswers: expected,
	});
	const results = await evaluateSearch(
		doc,
		{ moduleUuid: MODULE, answers: edits },
		{
			identity: workerOf(doc),
			device,
			cases: { rows: [], indices: [] },
			lookup,
		},
	);
	expect(results.hasSubmitted).toBe(true);
	expect(
		Array.from(results.expressionValues, ([name, value]) => ({ name, value })),
	).toEqual(expected);
	// Waiting for the last endpoint would keep Clinic when the worker
	// cleared Period before changing Backup.
	const clear = [
		{ name: "period:to", value: "" },
		backup,
		{ name: "period:from", value: "" },
	];
	await expect(
		checkAnswerOnlyForm(doc, clear, device, lookup),
	).resolves.toEqual({
		searchAnswers: [backup],
	});
});

it("restores the first Android Clinic choice in prompt order after clearing text and dates", async () => {
	const { lookup } = districtLookup();
	const clinic = testUuid("first-offered-clinic");
	const period = testUuid("offered-clinic-period");
	const fieldName = term({
		kind: "choice-row-node",
		detail: "search-field-name",
	});
	// a and q share a Java hash bucket. They enter it in prompt order.
	// Appending the cleared a after q at replay would offer South instead.
	const doc = searchApp(
		[
			advancedSearchInputDef(
				testUuid("first-district"),
				"a",
				"District",
				"text",
				matchAll(),
				{ default: term(literal("north")) },
			),
			advancedSearchInputDef(
				testUuid("other-district"),
				"q",
				"Other",
				"text",
				matchAll(),
				{ default: term(literal("south")) },
			),
			simpleSearchInputDef(period, "period", "Period", "date-range", "period", {
				mode: { kind: "range" },
				default: term(literal("__range__2024-06-02__2024-06-03")),
			}),
			advancedSearchInputDef(clinic, "clinic", "Clinic", "select", matchAll(), {
				default: term(literal("north")),
				options: {
					kind: "query",
					tableId: lookup.definitions[0].id,
					rows: {
						kind: "filtered-nodes",
						of: term({ kind: "search-field-nodes" }),
						where: [
							or(eq(fieldName, literal("a")), eq(fieldName, literal("q"))),
							eq({ kind: "call", fn: "position", args: [] }, literal(1)),
							eq(count(term(input(period))), literal(1)),
						],
					},
					rowLabel: fieldName,
					rowValue: term({ kind: "choice-row-node" }),
					rowSort: fieldName,
				},
			}),
		],
		{ uuid: clinic },
	);
	const context = {
		identity: workerOf(doc),
		device: androidDevice(),
		cases: { rows: [], indices: [] },
		lookup,
	};
	const edited = await evaluateSearch(
		doc,
		{
			moduleUuid: MODULE,
			answers: [
				{ name: "a", value: "" },
				{ name: "period:from", value: "" },
				{ name: "period:to", value: "" },
			],
		},
		context,
	);
	if (!edited.submitted) throw new Error("The cleared answers did not submit.");
	const replay = await evaluateSearch(
		doc,
		{ moduleUuid: MODULE, answers: edited.submitted, submittedForChoice: true },
		context,
	);
	for (const result of [edited, replay]) {
		expect(Object.fromEntries(result.expressionValues)).toEqual({
			q: "south",
			clinic: "north",
		});
	}
	expect(replay.inputValues).toEqual(
		new Map(edited.submitted.map(({ name, value }) => [name, value])),
	);
});

it("keeps a Clinic only if it stayed available throughout the ordered Android edits", async () => {
	const { doc, lookup } = districtChoices("select");
	const district = { name: "district", value: "south" };
	const backup = { name: "backup", value: "north" };
	const read = (edits: { name: string; value: string }[]) =>
		checkAnswerOnlyForm(doc, edits, androidDevice(), lookup);
	await expect(read([district, backup])).resolves.toEqual({
		searchAnswers: [district, backup],
	});
	await expect(read([backup, district])).resolves.toEqual({
		searchAnswers: [{ name: "clinic", value: "north" }, district, backup],
	});
});

it("drops a Clinic offered by the other Search answers before a later edit offers it again", async () => {
	const { doc, lookup } = districtChoices("select", "answers");
	const device = androidDevice();
	await expect(checkAnswerOnlyForm(doc, [], device, lookup)).resolves.toEqual({
		searchAnswers: [
			{ name: "clinic", value: "north" },
			{ name: "district", value: "north" },
			{ name: "backup", value: "east" },
		],
	});
	const edits = [
		{ name: "district", value: "south" },
		{ name: "backup", value: "north" },
	];
	await expect(
		checkAnswerOnlyForm(doc, edits, device, lookup),
	).resolves.toEqual({ searchAnswers: edits });
});

it("drops a Room whose earlier Clinic choice disappears after a District edit", async () => {
	const { doc, lookup } = districtChoices("select", "chain");
	const device = androidDevice();
	const opening = await checkAnswerOnlyForm(doc, [], device, lookup);
	expect(opening.searchAnswers).toContainEqual({
		name: "room",
		value: "north",
	});
	const district = { name: "district", value: "south" };
	await expect(
		checkAnswerOnlyForm(doc, [district], device, lookup),
	).resolves.toEqual({
		searchAnswers: [district, { name: "backup", value: "east" }],
	});
});

it("clears every affected Clinic after a single Android District edit", async () => {
	const { doc, lookup } = districtChoices("select", "siblings", 97);
	const read = (edits: { name: string; value: string }[]) =>
		checkAnswerOnlyForm(doc, edits, androidDevice(), lookup);
	expect((await read([])).searchAnswers).toHaveLength(100);
	const district = { name: "district", value: "south" };
	await expect(read([district])).resolves.toEqual({
		searchAnswers: [district, { name: "backup", value: "east" }],
	});
});

it.each([8, 100])(
	"bounds choice reads and answer projections with %i Android dropdowns",
	async (size) => {
		const { doc, lookup } = districtChoices("select", "lookup", size - 3);
		const answers = [
			{ name: "district", value: "south" },
			{ name: "backup", value: "north" },
			...Array.from({ length: size - 3 }, (_, index) => ({
				name: `extra_${index}`,
				value: "east",
			})),
		];
		const rows = vi.spyOn(searchExpressions, "resolveSearchInputChoices");
		const project = vi.spyOn(runtimeBindings, "searchInputInstanceValues");
		try {
			const result = await evaluateFormSearchDefaultsSnapshot(
				doc,
				{ moduleUuid: MODULE, answers },
				{
					identity: workerOf(doc),
					device: androidDevice(),
					cases: { rows: [], indices: [] },
					lookup,
				},
			);
			expect(result.answers).toEqual(
				new Map(answers.map(({ name, value }) => [name, value])),
			);
			// One opening, one pass over edited controls, and the short
			// District → Clinic cascade, regardless of the other fields.
			expect(rows.mock.calls.length).toBeGreaterThanOrEqual(size);
			expect(rows.mock.calls.length).toBeLessThanOrEqual(2 * size + 3);
			expect(project.mock.calls.length).toBeGreaterThan(0);
			expect(project.mock.calls.length).toBeLessThanOrEqual(6);
		} finally {
			project.mockRestore();
			rows.mockRestore();
		}
	},
);

it.each([8, 100])(
	"bounds dependent reads across %i still-valid Android selections",
	async (size) => {
		const { lookup } = districtLookup();
		const table = lookup.definitions[0];
		const [code, label] = table.columns;
		const key = (index: number) => testUuid(`selection-${index}`);
		const fields = Array.from({ length: size }, (_, index) =>
			advancedSearchInputDef(
				key(index),
				`selection_${index}`,
				`Selection ${index}`,
				"select",
				matchAll(),
				{
					default: term(literal("north")),
					options: {
						kind: "lookup",
						tableId: table.id,
						valueColumnId: code.id,
						labelColumnId: label.id,
						...(index > 0 && {
							filter: or(
								eq(input(key(index - 1)), literal("east")),
								neq(tableColumn(table.id, code.id), literal("south")),
							),
						}),
					},
				},
			),
		);
		const doc = searchApp(fields, { uuid: key(size - 1) });
		const answers = fields.map(({ name }) => ({ name, value: "east" }));
		const rows = vi.spyOn(searchExpressions, "resolveSearchInputChoices");
		const project = vi.spyOn(runtimeBindings, "searchInputInstanceValues");
		try {
			const result = await evaluateFormSearchDefaultsSnapshot(
				doc,
				{ moduleUuid: MODULE, answers },
				{
					identity: workerOf(doc),
					device: androidDevice(),
					cases: { rows: [], indices: [] },
					lookup,
				},
			);
			expect(result.answers).toEqual(
				new Map(answers.map(({ name, value }) => [name, value])),
			);
			// Each edit changes the immediate next list, whose selected
			// value remains offered. None of its readers needs another pass.
			expect(rows.mock.calls.length).toBeGreaterThanOrEqual(2 * size - 1);
			expect(rows.mock.calls.length).toBeLessThanOrEqual(3 * size);
			expect(project.mock.calls.length).toBeGreaterThan(0);
			expect(project.mock.calls.length).toBeLessThanOrEqual(4);
			expect(
				rows.mock.calls
					.slice(size)
					.every(([, , , values]) => (values?.size ?? 0) <= 1),
			).toBe(true);
		} finally {
			project.mockRestore();
			rows.mockRestore();
		}
	},
);

it("keeps empty visible and hidden Android answers until their own prompt is cleared", async () => {
	const region = testUuid("empty-starting-region");
	const district = testUuid("empty-starting-district");
	const doc = searchApp(
		[
			simpleSearchInputDef(
				testUuid("empty-region-patient"),
				"patient_name",
				"Patient name",
				"text",
				"case_name",
				{ default: term(literal("Amina")) },
			),
			advancedSearchInputDef(
				district,
				"district",
				"District",
				"text",
				matchAll(),
				{ default: term(literal("")) },
			),
			hiddenSearchInputDef(region, "region", "Region", term(literal(""))),
		],
		{ uuid: district },
	);
	const edited = { name: "patient_name", value: "Ada" };
	const visible = { name: "district", value: "" };
	const hidden = { name: "region", value: "" };
	await expect(
		checkAnswerOnlyForm(doc, [edited], androidDevice()),
	).resolves.toEqual({
		searchAnswers: [edited, visible, hidden],
	});
	await expect(
		checkAnswerOnlyForm(doc, [edited, visible], androidDevice()),
	).resolves.toEqual({
		searchAnswers: [edited, hidden],
	});
	await expect(
		checkAnswerOnlyForm(doc, [hidden], androidDevice()),
	).resolves.toEqual({
		searchAnswers: [{ name: "patient_name", value: "Amina" }, visible],
	});
	await expect(checkAnswerOnlyForm(doc, [edited])).resolves.toEqual({
		searchAnswers: [edited],
	});
});

it("edits an Android range separately from a field named like its lower bound", async () => {
	const period = testUuid("android-search-range");
	const doc = searchApp(
		[
			simpleSearchInputDef(period, "period", "Period", "date-range", "period", {
				mode: { kind: "range" },
				default: term(literal("")),
			}),
			advancedSearchInputDef(
				testUuid("android-period-source"),
				"period:from",
				"Referred by",
				"text",
				matchAll(),
			),
		],
		{ uuid: period },
	);
	const referral = { name: "period:from", value: "Clinic" };
	const read = (...bounds: { name: string; value: string }[]) =>
		checkAnswerOnlyForm(doc, [referral, ...bounds], androidDevice());
	await expect(read()).resolves.toEqual({
		searchAnswers: [{ name: "period", value: "" }, referral],
	});
	await expect(
		read({ name: "=from:period", value: "" }, { name: "period:to", value: "" }),
	).resolves.toEqual({ searchAnswers: [referral] });
	// Android prints each UTC picker midnight in the device's zone.
	const west = new Date("2024-06-02T00:00:00Z").getTimezoneOffset() > 0;
	const picked = west
		? "__range__2024-06-01__2024-06-02"
		: "__range__2024-06-02__2024-06-03";
	await expect(
		read(
			{ name: "=from:period", value: "2024-06-02" },
			{ name: "period:to", value: "2024-06-03" },
		),
	).resolves.toEqual({
		searchAnswers: [{ name: "period", value: picked }, referral],
	});
	await expect(
		read({ name: "period:to", value: "2024-06-03" }),
	).rejects.toThrow("supply both =from:period and period:to");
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
	const doc = editDoc(base, (draft) => {
		draft.modules[moduleUuid].caseSearchConfig = { formsReadSearch: true };
	});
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
	expect(await read("")).toEqual([]);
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
