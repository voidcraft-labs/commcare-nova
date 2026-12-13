import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { choiceRow } from "@/lib/__tests__/caseChoiceFixture";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { addressChoiceSearch } from "@/lib/commcare/__tests__/searchPromptFixture";
import {
	advancedSearchInputDef,
	hiddenSearchInputDef,
	lookupTableIdSchema,
	type SelectSearchInputDef,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	count,
	type Expression,
	eq,
	gt,
	ifExpr,
	input,
	literal,
	matchAll,
	matchesPattern,
	prop,
	sessionContext,
	term,
} from "@/lib/domain/expression";
import { slotContext } from "@/lib/domain/expression/context";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import { evaluateSearch } from "../evaluateForm";
import { previewAsMe } from "../identity";
import type { SearchEvaluationInput } from "../searchEvaluation";
import { resolveSearchInputChoices } from "../searchExpressionEvaluation";
import { refreshSearchChoices } from "../searchRunState";
import { caseDatabaseRequirements } from "../useCaseDatabaseSnapshot";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

it.each([
	{ device: webAppsDevice(), username: "20", expected: "north" },
	{ device: webAppsDevice(), username: "worker", expected: "south" },
	{ device: androidDevice(), username: "20", expected: "north" },
	{ device: androidDevice(), username: "worker", expected: "south" },
])(
	"evaluates the saved native numeric Search default for $username",
	async ({ device, username, expected }) => {
		const numeric = (value: Expression): Expression => ({
			kind: "call",
			fn: "number",
			args: [value],
		});
		const doc = buildDoc({
			modules: [
				{
					name: "People",
					caseType: "person",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						searchInputs: [
							simpleSearchInputDef(
								testUuid("numeric-default-name"),
								"name",
								"Name",
								"text",
								"case_name",
								{
									default: ifExpr(
										gt(
											numeric(term(sessionContext("username"))),
											numeric(term(literal("2"))),
										),
										term(literal("north")),
										term(literal("south")),
									),
								},
							),
						],
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [f({ id: "note", kind: "text" })],
						},
					],
				},
			],
		});
		const identity = previewAsMe({ id: "worker", name: username }, doc);
		if (!identity) throw new Error("Missing identity");
		const opened = await evaluateSearch(
			doc,
			{ moduleUuid: doc.moduleOrder[0] },
			{
				identity,
				device,
				cases: { rows: [], indices: [] },
				lookup: {
					projectRevision: "0",
					definitions: [],
					rowsByTable: new Map(),
				},
			},
		);
		expect(opened.draft).toContainEqual({ name: "name", value: expected });
	},
);

it("drops a choice supplied by a saved address on the first Search press", async () => {
	const { doc, lookup } = addressChoiceSearch();
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (!identity) throw new Error("Missing worker");
	const context = {
		identity,
		device: webAppsDevice(),
		cases: { rows: [], indices: [] },
		lookup,
	};
	const moduleUuid = doc.moduleOrder[0];
	const opening = await evaluateSearch(doc, { moduleUuid }, context);
	expect(opening.draft).toContainEqual({ name: "district", value: "south" });
	const pressed = await evaluateSearch(
		doc,
		{ moduleUuid, answers: [] },
		context,
	);
	expect(pressed.submitted).toEqual([{ name: "case_name", value: "Ada" }]);

	doc.modules[moduleUuid].caseSearchConfig = { workflow: "skipToResults" };
	const automatic = await evaluateSearch(doc, { moduleUuid }, context);
	expect(automatic.submitted).toContainEqual({
		name: "district",
		value: "south",
	});
	const manual = await evaluateSearch(
		doc,
		{
			moduleUuid,
			submitted: automatic.submitted,
			entry: {
				draft: automatic.draft,
				errors: {},
				defaultSearch: true,
				responseReplaced: true,
			},
			answers: [],
		},
		context,
	);
	expect(manual.defaultSearch).toBe(false);
	expect(manual.submitted).toEqual(pressed.submitted);
});

it("counts a saved address at opening and checks the posted values after the worker edits", async () => {
	const village = testUuid("opening-address");
	const doc = buildDoc({
		modules: [
			{
				name: "People",
				caseType: "person",
				caseSearchConfig: {},
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [
						{
							uuid: village,
							kind: "address",
							type: "address",
							name: "village",
							label: "Village",
							savedDefault: "Old address",
						},
						simpleSearchInputDef(
							testUuid("address-name"),
							"case_name",
							"Name",
							"text",
							"case_name",
							{
								required: {
									when: gt(count(term(input(village))), literal(0)),
									message: "Please add a name.",
								},
							},
						),
					],
				},
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (!identity) throw new Error("Missing identity");
	const context = {
		identity,
		device: webAppsDevice(),
		cases: { rows: [], indices: [] },
		lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
	};
	const initial = await evaluateSearch(
		doc,
		{ moduleUuid, answers: [] },
		context,
	);
	expect(initial.errors).toEqual({ case_name: "Please add a name." });
	expect(initial.hasSubmitted).toBe(false);
	expect(initial.draft).toEqual([]);
	const entry = { draft: initial.draft, errors: initial.errors };
	const revised = await evaluateSearch(
		doc,
		{ moduleUuid, entry, answers: [{ name: "case_name", value: "Ada" }] },
		context,
	);
	expect(revised.errors).toEqual({});
	expect(revised.submitted).toEqual([{ name: "case_name", value: "Ada" }]);
	const android = await evaluateSearch(
		doc,
		{ moduleUuid, answers: [] },
		{ ...context, device: androidDevice() },
	);
	expect(android.hasSubmitted).toBe(true);
	expect(android.errors).toEqual({});
	expect(android.submitted).toEqual([]);

	// A registration return has no widget post. A Search-first menu still
	// checks its initialized answers, so the saved address requires a name.
	const replay = await evaluateSearch(
		doc,
		{ moduleUuid, registrationReturn: true },
		context,
	);
	expect(replay.errors).toEqual({ case_name: "Please add a name." });
	expect(replay.hasSubmitted).toBe(false);

	doc.modules[moduleUuid].caseSearchConfig = { workflow: "skipToResults" };
	const automatic = await evaluateSearch(doc, { moduleUuid }, context);
	expect(automatic.defaultSearch).toBe(true);
	expect(automatic.errors).toEqual({});
	expect(automatic.submitted).toEqual([
		{ name: "village", value: "Old address" },
	]);
	expect(automatic.expressionValues.get("village")).toBe("Old address");
	const restored = await evaluateSearch(
		doc,
		{
			moduleUuid,
			submitted: automatic.submitted,
			entry: { draft: automatic.draft, errors: {}, defaultSearch: true },
		},
		context,
	);
	expect(restored.expressionValues.get("village")).toBe("Old address");
});

it("keeps the search draft and validation between bounded calls, and submits hidden values only after correction", async () => {
	const name = testUuid("11111111-1111-4111-8111-111111111111");
	const phone = testUuid("22222222-2222-4222-8222-222222222222");
	const doc = buildDoc({
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [
						simpleSearchInputDef(name, "name", "Name", "text", "case_name", {
							default: term(literal("Initial name")),
							required: {},
						}),
						simpleSearchInputDef(phone, "phone", "Phone", "text", "phone", {
							validation: {
								rule: matchesPattern(input(phone), "^[0-9]{3}$"),
								message: "Use three digits",
							},
						}),
						hiddenSearchInputDef(
							testUuid("33333333-3333-4333-8333-333333333333"),
							"region",
							"Region",
							term(literal("north")),
						),
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ id: "note", kind: "text" })],
					},
				],
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	doc.modules[moduleUuid].caseSearchConfig = { formsReadSearch: true };
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (!identity) throw new Error("Missing identity");
	const context = {
		identity,
		device: webAppsDevice(),
		cases: { rows: [], indices: [] },
		lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
	};
	const opened = await evaluateSearch(doc, { moduleUuid }, context);
	expect(opened.draft).toContainEqual({ name: "name", value: "Initial name" });
	expect(opened.hasSubmitted).toBe(false);
	const invalid = await evaluateSearch(
		doc,
		{
			moduleUuid,
			answers: [
				{ name: "name", value: "Maya" },
				{ name: "phone", value: "bad" },
			],
		},
		context,
	);
	expect(invalid.errors).toEqual({ phone: "Use three digits" });
	expect(invalid.submitted).toBeUndefined();
	const entry = { draft: invalid.draft, errors: invalid.errors };
	const observed = await evaluateSearch(doc, { moduleUuid, entry }, context);
	expect(observed.draft).toEqual(invalid.draft);
	expect(observed.errors).toEqual(invalid.errors);
	const corrected = await evaluateSearch(
		doc,
		{ moduleUuid, entry, answers: [{ name: "phone", value: "123" }] },
		context,
	);
	expect(corrected.errors).toEqual({});
	expect(corrected.submitted).toEqual(
		expect.arrayContaining([
			{ name: "name", value: "Maya" },
			{ name: "phone", value: "123" },
			{ name: "region", value: "north" },
		]),
	);
	await expect(
		evaluateSearch(
			doc,
			{ moduleUuid, answers: [{ name: "region", value: "south" }] },
			context,
		),
	).rejects.toThrow("Web Apps doesn't show region on the Search screen");
});

it("opens and submits the worker platform’s date-range values and keeps internal answers private", async () => {
	const raw = "2024-01-02__2024-02-12__2024-05-21";
	const screen = (
		value: string,
		platform: "web-apps" | "android",
		workflow: "searchFirst" | "skipToResults" = "searchFirst",
	) => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "person",
					properties: [{ name: "dates", label: "Dates", data_type: "date" }],
				},
			],
			modules: [
				{
					name: "Visits",
					caseType: "person",
					caseSearchConfig: workflow === "searchFirst" ? {} : { workflow },
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						searchInputs: [
							simpleSearchInputDef(
								testUuid("tested-period"),
								"dates",
								"Dates",
								"date-range",
								"dates",
								{ default: term(literal(value)) },
							),
						],
					},
					forms: [],
				},
			],
		});
		const moduleUuid = doc.moduleOrder[0];
		const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
		if (!identity) throw new Error("Missing worker.");
		const context = {
			identity,
			device: { ...webAppsDevice(), platform },
			cases: { rows: [], indices: [] },
			lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		};
		return (
			answers?: { name: string; value: string }[],
			entry?: SearchEvaluationInput["entry"],
		) => evaluateSearch(doc, { moduleUuid, answers, entry }, context);
	};
	const web = screen(raw, "web-apps");
	const shown = await web();
	expect(shown.draft).toContainEqual({
		name: "dates:starting",
		value: `__range__${raw}`,
	});
	expect(shown.displayedAnswers).toEqual([
		{ name: "dates", value: "1/2/2024 to 2/12/2024 to 5/21/2024" },
	]);
	expect((await web([])).errors).toEqual({
		dates: "Choose valid start and end dates",
	});
	await expect(
		web([{ name: "dates:starting", value: "injected" }]),
	).rejects.toThrow("unavailable");
	expect(
		(await web([{ name: "dates:from", value: "2024-06-01" }])).errors,
	).toEqual({ dates: "Choose both a start date and an end date" });
	expect(
		(
			await web([
				{ name: "dates:from", value: "2024-06-01" },
				{ name: "dates:to", value: "2024-06-30" },
			])
		).submitted,
	).toEqual([
		{ name: "dates:from", value: "2024-06-01" },
		{ name: "dates:to", value: "2024-06-30" },
	]);
	expect((await screen(raw, "web-apps", "skipToResults")()).submitted).toEqual([
		{ name: "dates:starting", value: raw },
	]);
	await expect(screen("yesterday", "web-apps")()).rejects.toThrow();
	const resumed = await screen("yesterday", "web-apps")(undefined, {
		draft: shown.draft,
		errors: {},
	});
	expect(resumed.displayedAnswers).toEqual(shown.displayedAnswers);
	const cleared = await screen("yesterday", "web-apps")([], {
		draft: [],
		errors: {},
	});
	expect(cleared.submitted).toEqual([]);
	expect((await screen("yesterday", "android")([])).submitted).toEqual([
		{ name: "dates:starting", value: "yesterday" },
	]);
}, 20_000);

/* Web Apps draws the box to also find blank and sends it ticked; Android draws
 * none and reads no `allow_blank_value`, so a run there takes no such answer.
 * The box's answer is true alone: an unticked box is an answer left out. */
it("takes a search for blank on Web Apps alone, and only as true", async () => {
	const doc = buildDoc({
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [
						simpleSearchInputDef(
							testUuid("blank-village"),
							"village",
							"Village",
							"text",
							"village",
							{ allowBlank: true },
						),
					],
				},
				forms: [],
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (!identity) throw new Error("Missing worker.");
	const run = (device: ReturnType<typeof webAppsDevice>, value: string) =>
		evaluateSearch(
			doc,
			{ moduleUuid, answers: [{ name: "village:blank", value }] },
			{
				identity,
				device,
				cases: { rows: [], indices: [] },
				lookup: {
					projectRevision: "0",
					definitions: [],
					rowsByTable: new Map(),
				},
			},
		);
	expect((await run(webAppsDevice(), "true")).submitted).toEqual([
		{ name: "village:blank", value: "true" },
	]);
	await expect(run(webAppsDevice(), "yes")).rejects.toThrow(
		"Search answer village:blank says the worker also searched for blank, so its value is true.",
	);
	await expect(run(androidDevice(), "true")).rejects.toThrow(
		"Android's Search screen shows village without the box to also find blank",
	);
});

/* Web Apps doesn't draw a field marked hidden (`query.js` adds `d-none` to
 * its row), so a worker there can send only its starting value; Android
 * draws it, and the worker can change it. */
it("takes an answer for a field marked hidden on Android alone, and shows it only there", async () => {
	const doc = buildDoc({
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [
						simpleSearchInputDef(
							testUuid("hidden-region"),
							"region",
							"Region",
							"text",
							"region",
							{ hidden: true, default: term(literal("north")) },
						),
					],
				},
				forms: [],
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (!identity) throw new Error("Missing worker.");
	const run = (
		device: ReturnType<typeof webAppsDevice>,
		answers?: SearchEvaluationInput["answers"],
	) =>
		evaluateSearch(
			doc,
			{ moduleUuid, ...(answers === undefined ? {} : { answers }) },
			{
				identity,
				device,
				cases: { rows: [], indices: [] },
				lookup: {
					projectRevision: "0",
					definitions: [],
					rowsByTable: new Map(),
				},
			},
		);
	await expect(
		run(webAppsDevice(), [{ name: "region", value: "south" }]),
	).rejects.toThrow(
		"Web Apps doesn't show region on the Search screen. You can leave region out",
	);
	const pressed = await run(webAppsDevice(), []);
	expect(pressed.submitted).toEqual([{ name: "region", value: "north" }]);
	expect(pressed.displayedAnswers).toEqual([]);
	const changed = await run(androidDevice(), [
		{ name: "region", value: "south" },
	]);
	expect(changed.submitted).toEqual([{ name: "region", value: "south" }]);
	expect(changed.displayedAnswers).toEqual([
		{ name: "region", value: "south" },
	]);
});

it("lists only names of the requested status and type from the worker's restore", () => {
	const options = {
		kind: "restored-case-names",
		tableId: lookupTableIdSchema.parse("0199abcd-deaf-7000-a000-000000000001"),
		caseType: "client",
	} as const;
	const prompt: SelectSearchInputDef = {
		kind: "simple",
		type: "select",
		uuid: testUuid("restored-client-name"),
		name: "case_name",
		label: "Client name",
		property: "case_name",
		options,
	};
	const closedPrompt = {
		...prompt,
		options: { ...options, status: "closed" as const },
	};
	const doc = buildDoc({
		modules: [
			{
				name: "Clients",
				caseType: "client",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [closedPrompt],
				},
			},
		],
	});
	expect(caseDatabaseRequirements(doc).required).toBe(true);
	const session = { context: {}, user: {}, userPropertySlugs: {} };
	const environment = {
		doc,
		moduleUuid: doc.moduleOrder[0],
		caseDatabase: {
			rows: [
				{ ...choiceRow("z", "client", "Zane"), status: "closed" as const },
				choiceRow("open", "client", "Open patient"),
				{ ...choiceRow("a", "client", "Asha"), status: "closed" as const },
				{
					...choiceRow("other", "other", "Other record"),
					status: "closed" as const,
				},
			],
			indices: [],
		},
	};
	expect(resolveSearchInputChoices(prompt, session, environment)).toEqual([
		{ key: "open", label: "Open patient", value: "Open patient" },
	]);
	expect(resolveSearchInputChoices(closedPrompt, session, environment)).toEqual(
		[
			{ key: "a", label: "Asha", value: "Asha" },
			{ key: "z", label: "Zane", value: "Zane" },
		],
	);
	environment.caseDatabase.rows.push({
		...choiceRow("second-asha", "client", "Asha"),
		status: "closed",
	});
	const choices = (answer: string, order: "rows" | "values") =>
		refreshSearchChoices(
			[closedPrompt],
			new Map([["case_name", answer]]),
			session,
			environment,
			order,
		);
	expect(choices("Zane", "rows").answers.get("case_name")).toBe("Zane");
	expect(choices("Asha", "values").answers.get("case_name")).toBe("Asha");
	expect(() => choices("Asha", "rows")).toThrow(
		/Android cannot display several selected choices/,
	);
});

it.each([
	{ standing: "household-a", identifier: "household", refused: false },
	{ standing: "somewhere-else", identifier: "household", refused: false },
	{ standing: "household-a", identifier: "primary.2", refused: false },
	{ standing: "household-a", identifier: "primary.home", refused: true },
])(
	"checks a Search requirement against the named relationship of each restored case ($standing, $identifier)",
	async ({ standing, identifier, refused }) => {
		const when: Expression = gt(
			{
				kind: "count",
				via: {
					kind: "cases",
					source: "casedb",
					where: [
						eq(
							term({ kind: "case-row-type" }),
							term({ kind: "case-type", caseType: "client" }),
						),
						eq(
							term(prop("client", "standing")),
							term({
								kind: "case-index",
								caseType: "client",
								identifier,
							}),
						),
					],
				},
			},
			term(literal(0)),
		);
		const message = "Give a village.";
		const uuid = testUuid("required-village");
		const doc = buildDoc({
			caseTypes: [
				{
					name: "client",
					properties: [
						{ name: "standing", label: "Standing" },
						{ name: "village", label: "Village" },
					],
				},
			],
			modules: [
				{
					name: "Clients",
					caseType: "client",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						searchInputs: [
							simpleSearchInputDef(
								uuid,
								"village",
								"Village",
								"text",
								"village",
								{
									required: { when, message },
								},
							),
						],
					},
				},
			],
		});
		const requiredSlot = slotContext(
			doc,
			{
				entity: "module",
				uuid: doc.moduleOrder[0],
				slot: "search_input_required_when",
				member: { searchInputUuid: uuid },
			},
			new Map(),
		);
		if (!requiredSlot) throw new Error("Missing required Search slot.");
		const { errors } = checkExpression(when, requiredSlot);
		if (refused) {
			expect(errors).toContainEqual(
				expect.objectContaining({ reason: "search-required-index-period" }),
			);
			return;
		}
		expect(errors).toEqual([]);
		const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
		if (!identity) throw new Error("Missing identity");
		const client = choiceRow("client-a", "client", "Client");
		const context = {
			identity,
			device: webAppsDevice(),
			cases: {
				rows: [
					{ ...client, properties: { standing } },
					{
						...choiceRow("unlinked", "client", "Unlinked"),
						properties: { standing: "household-a" },
					},
					choiceRow("household-a", "household", "Household"),
				],
				indices: [
					{
						case_id: client.case_id,
						ancestor_id: "household-a",
						identifier,
						target_case_type: "household",
						relationship: "child" as const,
						depth: 1,
					},
				],
			},
			lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		};
		const submitted = await evaluateSearch(
			doc,
			{
				moduleUuid: doc.moduleOrder[0],
				answers: [{ name: "village", value: "" }],
			},
			context,
		);
		expect(submitted.errors).toEqual(
			standing === "household-a" ? { village: message } : {},
		);
	},
);

it("keeps an authored field separate from a range bound with the same older answer key", async () => {
	const dates = simpleSearchInputDef(
		testUuid("search-range-slot"),
		"dates",
		"Dates",
		"date-range",
		"seen_on",
		{
			mode: { kind: "range" },
		},
	);
	const doc = buildDoc({
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [
						dates,
						advancedSearchInputDef(
							testUuid("search-opaque-slot"),
							"dates:from",
							"Raised by",
							"text",
							matchAll(),
						),
						advancedSearchInputDef(
							testUuid("search-opaque-opening"),
							"dates:opening",
							"Comment",
							"text",
							matchAll(),
						),
					],
				},
				forms: [],
			},
		],
	});
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (!identity) throw new Error("Missing identity");
	const context = {
		identity,
		device: webAppsDevice(),
		cases: { rows: [], indices: [] },
		lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
	};
	const moduleUuid = doc.moduleOrder[0];
	const answers = [
		{ name: "dates:from", value: "From the clinic" },
		{ name: "dates:opening", value: "A visible answer" },
		{ name: "=from:dates", value: "2026-01-01" },
		{ name: "dates:to", value: "2026-01-31" },
	];
	const observed = await evaluateSearch(doc, { moduleUuid, answers }, context);
	expect(observed.errors).toEqual({});
	expect(observed.submitted).toEqual(expect.arrayContaining(answers));
	expect(Object.fromEntries(observed.expressionValues)).toMatchObject({
		"dates:from": "From the clinic",
		"dates:opening": "A visible answer",
		dates: "__range__2026-01-01__2026-01-31",
	});
	const resumed = await evaluateSearch(
		doc,
		{ moduleUuid, submitted: observed.submitted },
		context,
	);
	expect(resumed.submitted).toEqual(observed.submitted);
});

it("evaluates a child Search choice against its completed named parent query", () => {
	const parent = testUuid("parent-search-choices-parent");
	const child = testUuid("parent-search-choices-child");
	const answer = testUuid("parent-search-choices-answer");
	const tableId = lookupTableIdSchema.parse(
		"0199abcd-deaf-7000-a000-000000000001",
	);
	const prompt: SelectSearchInputDef = {
		kind: "simple",
		type: "select",
		uuid: testUuid("parent-search-choices-child-field"),
		name: "parent_cohort",
		label: "Parent cohort",
		property: "case_name",
		options: {
			kind: "query",
			tableId,
			rows: term({ kind: "input", searchInputUuid: answer, supplier: parent }),
			rowLabel: term({ kind: "choice-row-node", detail: "search-field-name" }),
			rowValue: term({ kind: "choice-row-node" }),
			rowSort: term({ kind: "choice-row-node" }),
		},
	};
	const doc = buildDoc({
		caseTypes: [
			{ name: "household", properties: [] },
			{ name: "member", parent_type: "household", properties: [] },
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
							answer,
							"cohort",
							"Cohort",
							"text",
							"case_name",
						),
					],
				},
				forms: [{ name: "Review household", type: "followup" }],
			},
			{
				uuid: child,
				name: "Visits",
				caseType: "member",
				parentCaseModuleUuid: parent,
				caseSearchConfig: { formsReadSearch: true },
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Member" }]),
					searchInputs: [prompt],
				},
				forms: [{ name: "Review member", type: "followup" }],
			},
		],
	});
	doc.modules[parent].searchResultsName = "parent_results";
	doc.modules[child].searchResultsName = "child_results";
	const slot = {
		entity: "module",
		uuid: child,
		slot: "search_choice_rows",
		member: { searchInputUuid: prompt.uuid },
	} as const;
	expect(
		slotContext(doc, slot, new Map())?.searchChoiceSuppliers?.get(parent),
	).toBe("parent_results");
	const options = (earlier: Record<string, string>) =>
		resolveSearchInputChoices(
			prompt,
			{ context: {}, user: {}, userPropertySlugs: {} },
			{
				doc,
				moduleUuid: child,
				earlierSearchAnswers: new Map([[parent, earlier]]),
			},
			new Map([["cohort", "Different child answer"]]),
		);
	expect(options({ cohort: "Pilot" })).toMatchObject([
		{ label: "cohort", value: "Pilot" },
	]);
	expect(options({ cohort: "" })).toMatchObject([
		{ label: "cohort", value: "" },
	]);
	expect(options({ other: "Answer" })).toEqual([]);
	const withoutInline: typeof doc = {
		...doc,
		modules: {
			...doc.modules,
			[parent]: {
				...doc.modules[parent],
				caseSearchConfig: {},
			},
		},
	};
	expect(
		slotContext(withoutInline, slot, new Map())?.searchChoiceSuppliers?.has(
			parent,
		),
	).toBeFalsy();
});
