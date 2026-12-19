import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { choiceRow } from "@/lib/__tests__/caseChoiceFixture";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap } from "@/lib/case-store/store";
import {
	actionRoleIds,
	caseListActionRolesFixture,
} from "@/lib/commcare/__tests__/caseListActionRolesFixture";
import {
	addressChoiceSearch,
	promptLookupContext,
	promptLookupRows,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import { runValidation } from "@/lib/commcare/validator/runner";
import {
	LOOKUP_CONTEXT_UNAVAILABLE,
	lookupTypeIndex,
} from "@/lib/doc/lookupReferences";
import {
	advancedSearchInputDef,
	hiddenSearchInputDef,
	lookupTableIdSchema,
	platformFeatureUses,
	type SearchInputDef,
	type SelectSearchInputDef,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	and,
	coalesce,
	count,
	dateLiteral,
	type Expression,
	eq,
	gt,
	ifExpr,
	input,
	isBlank,
	literal,
	matchAll,
	matchesPattern,
	matchNone,
	or,
	prop,
	sessionContext,
	tableColumn,
	term,
	today,
} from "@/lib/domain/expression";
import { slotContext } from "@/lib/domain/expression/context";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import { XPathRuntime } from "../../xpath/workerClient";
import { evaluateSearch } from "../evaluateForm";
import { previewAsMe, previewSessionValues } from "../identity";
import { searchInputInstanceValues } from "../runtimeBindings";
import {
	SearchChoiceUnavailable,
	searchClaimMemberships,
} from "../searchClaimSelection";
import {
	evaluateSearchCsqlRuntime,
	foldSearchCsql,
} from "../searchCsqlRuntime";
import {
	evaluateSearchSnapshot,
	type SearchEvaluationInput,
} from "../searchEvaluation";
import { resolveSearchInputChoices } from "../searchExpressionEvaluation";
import { searchInputConstraintErrors } from "../searchInputConstraints";
import {
	changeSearchRunDraft,
	hasNonEmptyValue,
	openSearchRunState,
	refreshSearchChoices,
	webSearchOpeningState,
	withHiddenValues,
} from "../searchRunState";
import { caseDatabaseRequirements } from "../useCaseDatabaseSnapshot";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

it("locates a repeated registration condition on an ordinary list without Search", async () => {
	const moduleUuid = actionRoleIds.households;
	const doc = editDoc(caseListActionRolesFixture(), (draft) => {
		let date: Expression = today();
		for (let depth = 0; depth < 7; depth++) date = coalesce(date, today());
		draft.modules[moduleUuid].caseListRegistrationForm = {
			kind: "always",
			formUuid: actionRoleIds.register,
			showWhen: { kind: "condition", condition: eq(date, today()) },
			afterSubmit: "case-list",
		};
	});
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const identity = previewAsMe({ id: "worker", name: "Ada" }, doc);
	if (!identity) throw new Error("Missing worker.");
	await expect(
		evaluateSearch(
			doc,
			{ moduleUuid },
			{
				identity,
				device: webAppsDevice(),
				cases: { rows: [], indices: [] },
				lookup: {
					projectRevision: "0",
					definitions: [],
					rowsByTable: new Map(),
				},
			},
		),
	).rejects.toMatchObject({
		surface: "list",
		refusal: { reason: { kind: "search-replay-limit" } },
	});
});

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

	const skipToResults = editDoc(doc, (draft) => {
		draft.modules[moduleUuid].caseSearchConfig = { workflow: "skipToResults" };
	});
	const automatic = await evaluateSearch(
		skipToResults,
		{ moduleUuid },
		context,
	);
	expect(automatic.submitted).toContainEqual({
		name: "district",
		value: "south",
	});
	const manual = await evaluateSearch(
		skipToResults,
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

it("keeps an answer's sibling position when an Android choice refreshes", async () => {
	const { doc: original, lookup } = addressChoiceSearch();
	const moduleUuid = original.moduleOrder[0];
	const doc = editDoc(original, (draft) => {
		const list = draft.modules[moduleUuid].caseListConfig;
		const choice = list?.searchInputs?.[1];
		const name = list?.searchInputs?.[2];
		if (
			!list ||
			!name ||
			!choice ||
			!("options" in choice) ||
			choice.options.kind !== "query" ||
			choice.options.rows.kind !== "table-rows"
		)
			throw new Error("Expected a district picker and a name.");
		const first = simpleSearchInputDef(
			testUuid("opening-city"),
			"city",
			"City",
			"text",
			"city",
			{ default: term(literal("North")) },
		);
		choice.options.rows.where = [
			eq(
				{ kind: "call", fn: "position", args: [term(input(name.uuid))] },
				literal(1),
			),
		];
		list.searchInputs = [first, name, choice];
	});
	const district = doc.modules[moduleUuid].caseListConfig?.searchInputs?.[2];
	if (
		!district ||
		!("options" in district) ||
		district.options.kind !== "query"
	)
		throw new Error("Missing district query.");
	const slot = slotContext(
		doc,
		{
			entity: "module",
			uuid: moduleUuid,
			slot: "search_choice_rows",
			member: { searchInputUuid: district.uuid },
		},
		lookupTypeIndex(promptLookupContext),
	);
	if (!slot) throw new Error("Expected a district query slot.");
	expect(checkExpression(district.options.rows, slot).errors).toEqual([]);
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (!identity) throw new Error("Missing worker");
	const context = {
		identity,
		device: androidDevice(),
		cases: { rows: [], indices: [] },
		lookup,
	};
	const opening = await evaluateSearch(doc, { moduleUuid }, context);
	expect(opening.draft).toContainEqual({ name: "district", value: "south" });
	const selection = { name: "district", value: "north" };
	const pressed = await evaluateSearch(
		doc,
		{ moduleUuid, answers: [selection] },
		context,
	);
	expect(pressed.submitted).toContainEqual(selection);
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
		{ moduleUuid, replayQuery: true },
		context,
	);
	expect(replay.errors).toEqual({ case_name: "Please add a name." });
	expect(replay.hasSubmitted).toBe(false);

	const skipToResults = editDoc(doc, (draft) => {
		draft.modules[moduleUuid].caseSearchConfig = { workflow: "skipToResults" };
	});
	const automatic = await evaluateSearch(
		skipToResults,
		{ moduleUuid },
		context,
	);
	expect(automatic.defaultSearch).toBe(true);
	expect(automatic.errors).toEqual({});
	expect(automatic.submitted).toEqual([
		{ name: "village", value: "Old address" },
	]);
	expect(automatic.expressionValues.get("village")).toBe("Old address");
	const restored = await evaluateSearch(
		skipToResults,
		{
			moduleUuid,
			submitted: automatic.submitted,
			entry: { draft: automatic.draft, errors: {}, defaultSearch: true },
		},
		context,
	);
	expect(restored.expressionValues.get("village")).toBe("Old address");
});

it.each([
	{ pattern: "^A", outcome: "matches" },
	{ pattern: "^B", outcome: "fails" },
	{ pattern: "[a", outcome: "cannot run" },
])(
	"checks a Search-first replay once when the starting pattern $outcome",
	async ({ pattern, outcome }) => {
		const id = testUuid("replay-pattern");
		const field = simpleSearchInputDef(
			id,
			"query",
			"Name",
			"text",
			"case_name",
			{
				default: term(literal(pattern)),
				validation: {
					rule: matchesPattern(sessionContext("username"), term(input(id))),
					message: "Choose another name.",
				},
			},
		);
		const doc = buildDoc({
			modules: [
				{
					name: "People",
					caseType: "person",
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						searchInputs: [field],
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
		const identity = previewAsMe({ id: "worker", name: "Ada" }, doc);
		if (!identity) throw new Error("Missing worker.");
		const requests = vi.spyOn(XPathRuntime.prototype, "request");
		try {
			const replay = evaluateSearchSnapshot(
				doc,
				{ moduleUuid: doc.moduleOrder[0], replayQuery: true },
				{
					identity,
					device: webAppsDevice(),
					cases: { rows: [], indices: [] },
					lookup: {
						projectRevision: "0",
						definitions: [],
						rowsByTable: new Map(),
					},
				},
			);
			if (outcome === "cannot run") {
				await expect(replay).rejects.toMatchObject({
					surface: "search",
					refusal: { reason: { kind: "search-opening-check", input: "Name" } },
				});
			} else if (outcome === "matches") {
				await expect(replay).resolves.toMatchObject({
					openingSearch: true,
					defaultSearch: false,
					submitted: [{ name: "query", value: pattern }],
				});
			} else {
				await expect(replay).resolves.toMatchObject({
					// The authored check shares an assertion with the quote guard.
					errors: {
						query:
							"Choose another name. This search can't use both single and double quotation marks. Remove one kind and try again",
					},
					hasSubmitted: false,
				});
			}
			expect(requests).toHaveBeenCalledTimes(1);
		} finally {
			requests.mockRestore();
		}
	},
);

it("keeps the search draft and validation between bounded calls, and submits hidden values only after correction", async () => {
	const name = testUuid("11111111-1111-4111-8111-111111111111");
	const phone = testUuid("22222222-2222-4222-8222-222222222222");
	const built = buildDoc({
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
	const moduleUuid = built.moduleOrder[0];
	const doc = editDoc(built, (doc) => {
		doc.modules[moduleUuid].caseSearchConfig = { formsReadSearch: true };
	});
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

function choiceScreen(
	device: ReturnType<typeof webAppsDevice>,
	searchInputs: SearchInputDef[],
	workflow: "searchFirst" | "skipToResults" = "searchFirst",
) {
	const doc = buildDoc({
		caseTypes: [
			{
				name: "person",
				properties: [
					{ name: "city", label: "City", data_type: "text" },
					{ name: "visits", label: "Dates", data_type: "date" },
				],
			},
		],
		modules: [
			{
				name: "Visits",
				caseType: "person",
				caseSearchConfig: workflow === "searchFirst" ? {} : { workflow },
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs,
				},
			},
		],
	});
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (!identity) throw new Error("Missing worker.");
	return (
		answers: SearchEvaluationInput["answers"],
		submittedForChoice = false,
	) =>
		evaluateSearch(
			doc,
			{ moduleUuid: doc.moduleOrder[0], answers, submittedForChoice },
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
}

it("keeps the saved Web Apps address only on automatic Results", async () => {
	const search = choiceScreen(
		webAppsDevice(),
		[
			{
				kind: "address",
				type: "address",
				uuid: testUuid("automatic-home"),
				name: "home",
				label: "Home",
				savedDefault: "Old address",
			},
			simpleSearchInputDef(
				testUuid("automatic-town"),
				"city",
				"City",
				"text",
				"city",
				{ default: term(literal("North#,#South")) },
			),
		],
		"skipToResults",
	);
	const automatic = await search(undefined);
	expect(automatic.defaultSearch).toBe(true);
	expect(Object.fromEntries(automatic.inputValues)).toEqual({
		home: "Old address",
		city: "North#,#South",
	});
	const manual = await search([]);
	expect(manual.defaultSearch).toBe(false);
	expect(manual.submitted).toEqual([]);
});

it("converts Android picker dates once and keeps both posted days when checking a Search choice", async () => {
	const search = choiceScreen(androidDevice(), [
		simpleSearchInputDef(
			testUuid("choice-dates"),
			"visits",
			"Dates",
			"date-range",
			"visits",
		),
	]);
	const zone = process.env.TZ;
	try {
		process.env.TZ = "America/Los_Angeles";
		const picked = await search([
			{ name: "visits:from", value: "2024-03-10" },
			{ name: "visits:to", value: "2024-03-11" },
		]);
		expect(picked.submitted).toEqual([
			{ name: "visits:from", value: "2024-03-09" },
			{ name: "visits:to", value: "2024-03-10" },
		]);
		const replay = await search(picked.submitted, true);
		expect(replay.inputValues).toEqual(picked.inputValues);
		expect(replay.submitted).toEqual(picked.submitted);
	} finally {
		if (zone === undefined) delete process.env.TZ;
		else process.env.TZ = zone;
	}
});

it("checks a Web Apps Search choice with hidden address answers after a pick or clear", async () => {
	const source = testUuid("home-address");
	const region = { name: "region", value: "Upper valley" };
	const city = { name: "city", value: "Brook" };
	const generated = { name: "team", value: "East" };
	const search = choiceScreen(webAppsDevice(), [
		{
			kind: "address",
			type: "address",
			uuid: source,
			name: "home",
			label: "Home",
		},
		{
			...hiddenSearchInputDef(
				testUuid("home-region"),
				"region",
				"Region",
				term(literal("Opening value")),
			),
			addressReceiver: { kind: "address", source, parts: ["region"] },
		},
		simpleSearchInputDef(
			testUuid("home-city"),
			"city",
			"City",
			"text",
			"city",
			{
				hidden: true,
				addressReceiver: { kind: "address", source, parts: ["city"] },
			},
		),
		hiddenSearchInputDef(
			testUuid("team"),
			"team",
			"Team",
			term(literal("East")),
		),
		{
			...hiddenSearchInputDef(
				testUuid("old-location"),
				"old_location",
				"Previous location",
				term(literal("Start")),
			),
			addressReceiver: {
				kind: "address-clear",
				source,
				component: "unknown_component",
			},
		},
	]);
	await expect(search([region])).rejects.toThrow("doesn't show region");
	const picked = await search([region, city, generated], true);
	expect(Object.fromEntries(picked.inputValues)).toEqual({
		city: "Brook",
		region: "Upper valley",
		team: "East",
	});
	expect((await search([generated], true)).submitted).toEqual([generated]);
	// Clear the entire screen, then pick another address.
	expect((await search([region], true)).submitted).toEqual([region]);
	const changed = await search(
		[
			region,
			{ name: "team", value: "West" },
			{ name: "old_location", value: "West" },
		],
		true,
	);
	expect(changed.inputValues.get("team")).toBe("East");
	expect(changed.inputValues.get("old_location")).toBe("Start");
}, 12_000);

it.each(["visible", "hidden"])(
	"holds the %s opening answer across midnight until a Web Apps post replaces it",
	async (kind) => {
		const day = testUuid("day-on-opening");
		const start = ifExpr(
			gt(today(), dateLiteral("2026-02-01")),
			term(literal("Later")),
			term(literal("Earlier")),
		);
		const message = "Please add a name.";
		const doc = buildDoc({
			caseTypes: [
				{ name: "person", properties: [{ name: "day", label: "Day" }] },
			],
			modules: [
				{
					name: "People",
					caseType: "person",
					caseSearchConfig: {},
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						searchInputs: [
							kind === "hidden"
								? hiddenSearchInputDef(day, "day", "Day", start)
								: simpleSearchInputDef(day, "day", "Day", "text", "day", {
										default: start,
									}),
							simpleSearchInputDef(
								testUuid("name-on-opening"),
								"case_name",
								"Name",
								"text",
								"case_name",
								{
									required: {
										when: eq(input(day), literal("Earlier")),
										message,
									},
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
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
		if (!identity) throw new Error("Missing worker.");
		const context = {
			identity,
			device: webAppsDevice(),
			cases: { rows: [], indices: [] },
			lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		};
		const search = {
			moduleUuid: doc.moduleOrder[0],
			promptObservations: "capture" as const,
		};
		// Use the worker's entry point directly so this clock governs both actions.
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 1, 1, 12) });
		try {
			let result = await evaluateSearchSnapshot(doc, search, context);
			expect(result.displayedAnswers).toEqual(
				kind === "hidden" ? [] : [{ name: "day", value: "Earlier" }],
			);
			vi.setSystemTime(new Date(2026, 1, 2, 12));
			for (let press = 0; press < 2; press++) {
				const entry = { draft: result.draft, errors: result.errors };
				result = await evaluateSearchSnapshot(
					doc,
					{ ...search, entry, answers: [] },
					context,
				);
				expect(result.errors).toEqual({ case_name: message });
				expect(result.responseReplaced).toBe(false);
				expect(result.hasSubmitted).toBe(false);
			}
			const corrected = await evaluateSearchSnapshot(
				doc,
				{
					...search,
					entry: { draft: result.draft, errors: result.errors },
					answers: [{ name: "case_name", value: "Maya" }],
				},
				context,
			);
			expect(corrected.responseReplaced).toBe(true);
			expect(corrected.submitted).toContainEqual({
				name: "day",
				value: "Earlier",
			});
			const fresh = await evaluateSearchSnapshot(
				doc,
				{ ...search, answers: [] },
				context,
			);
			expect(fresh.errors).toEqual({});
			expect(fresh.submitted).toContainEqual({ name: "day", value: "Later" });
		} finally {
			vi.useRealTimers();
		}
	},
);

it.each(["day", "blank", "filter"])(
	"keeps a Web Apps Search choice across midnight with a calculated %s",
	async (kind) => {
		const searchInputs = [
			simpleSearchInputDef(
				testUuid("search-name"),
				"case_name",
				"Name",
				"text",
				"case_name",
			),
			kind === "filter"
				? simpleSearchInputDef(
						testUuid("search-day"),
						"day",
						"Day",
						"date",
						"day",
						{ hidden: true, matching: "project-space", default: today() },
					)
				: hiddenSearchInputDef(
						testUuid("search-day"),
						"day",
						"Day",
						kind === "blank"
							? ifExpr(
									gt(today(), dateLiteral("2000-01-01")),
									term(literal("")),
									term(literal("Earlier")),
								)
							: today(),
					),
		];
		if (kind === "day")
			searchInputs.push(
				hiddenSearchInputDef(
					testUuid("search-team"),
					"team",
					"Team",
					term(literal("East")),
				),
			);
		const doc = buildDoc({
			caseTypes: [
				{
					name: "person",
					properties: [{ name: "day", label: "Visit day", data_type: "date" }],
				},
			],
			modules: [
				{
					name: "People",
					caseType: "person",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						searchInputs,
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
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const moduleUuid = doc.moduleOrder[0];
		const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
		if (!identity) throw new Error("Missing worker.");
		const device = webAppsDevice();
		const session = previewSessionValues(identity, device);
		// Only the browser's clock moves. The claim runs in its own worker today.
		const opening = new Date();
		opening.setHours(0, 0, 0, -1);
		let answers: { name: string; value: string }[];
		vi.useFakeTimers({ toFake: ["Date"], now: opening });
		try {
			const screen = webSearchOpeningState(
				searchInputs,
				openSearchRunState(moduleUuid, searchInputs, session, {
					doc,
					moduleUuid,
					promptObservations: "capture",
				}),
			);
			const draft = new Map(screen.widgetAnswers(screen.draft));
			draft.set("case_name", "Maya");
			const run = changeSearchRunDraft(screen, screen, draft, true);
			answers = [...withHiddenValues(run.submitted, run.submittedHidden)].map(
				([name, value]) => ({ name, value }),
			);
		} finally {
			vi.useRealTimers();
		}
		const day = answers.find(({ name }) => name === "day")?.value;
		if (kind === "blank") expect(day).toBeUndefined();
		else expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		const submittedDay = answers.find(({ name }) => name === "=observed:day");
		expect(submittedDay).toBeDefined();
		expect(
			hasNonEmptyValue(
				new Map(
					answers
						.filter((a) => a === submittedDay)
						.map((a) => [a.name, a.value]),
				),
			),
		).toBe(false);
		const instance = searchInputInstanceValues(
			searchInputs,
			new Map(answers.map(({ name, value }) => [name, value])),
		);
		expect(Object.fromEntries(instance)).toEqual(
			Object.fromEntries(
				answers.filter((a) => a !== submittedDay).map((a) => [a.name, a.value]),
			),
		);
		const claim = (submitted: typeof answers) =>
			searchClaimMemberships(
				{
					doc: doc,
					language: "eng",
					appId: doc.appId,
					projectId: "project",
					identity,
					device,
					deviceCases: { rows: [], indices: [] },
					lookup: {
						projectRevision: "0",
						definitions: [],
						rowsByTable: new Map(),
					},
					caseTypeSchemas: buildCaseTypeMap(doc),
					timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
					restoreScope: { ownerIds: ["worker"] },
					selections: {},
				},
				[{ moduleUuid, caseIds: ["person"], answers: submitted }],
				[],
			);
		if (kind === "day") {
			await expect(
				claim(
					answers.map((answer) =>
						answer.name === "team" ? { ...answer, value: "West" } : answer,
					),
				),
			).rejects.toThrow(SearchChoiceUnavailable);
			await expect(
				claim(
					answers.map((a) =>
						a === submittedDay
							? { ...a, value: '[{"name":"today","value":"East"}]' }
							: a,
					),
				),
			).rejects.toThrow(SearchChoiceUnavailable);
		}
		if (kind === "filter")
			await expect(
				claim(
					answers.map((a) =>
						a.name === "day" ? { ...a, value: "2000-01-01" } : a,
					),
				),
			).rejects.toThrow(SearchChoiceUnavailable);
		const [checked] = await claim(answers);
		expect(checked.query.searchPopulation?.request?.parameters).toMatchObject([
			{ key: "case_name", values: ["Maya"] },
			...(kind === "filter" ? [{ key: "day", values: [day] }] : []),
		]);
	},
	12_000,
);

it("rechecks cleared prompts and generated answers for both a parent choice and an inline Search", async () => {
	const parent = testUuid("choice-parent");
	const child = testUuid("choice-child");
	const list = (key: string) => ({
		...caseListConfig([{ field: "case_name", header: "Name" }]),
		searchInputs: [
			simpleSearchInputDef(
				testUuid(`${key}-name`),
				"case_name",
				"Name",
				"text",
				"case_name",
				{ default: term(literal("Starting name")) },
			),
			hiddenSearchInputDef(
				testUuid(`${key}-team`),
				"team",
				"Team",
				term(literal("East")),
			),
		],
	});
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
				caseListConfig: list("household"),
				forms: [{ name: "Review household", type: "followup" }],
			},
			{
				uuid: child,
				name: "Members",
				caseType: "member",
				parentCaseModuleUuid: parent,
				caseSearchConfig: { formsReadSearch: true },
				caseListConfig: list("member"),
				forms: [{ name: "Review member", type: "followup" }],
			},
		],
	});
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (!identity) throw new Error("Missing worker.");
	const check = (parentTeam: string, childTeam: string) =>
		searchClaimMemberships(
			{
				doc: doc,
				language: "eng",
				appId: doc.appId,
				projectId: "project",
				identity,
				device: webAppsDevice(),
				deviceCases: { rows: [], indices: [] },
				lookup: {
					projectRevision: "0",
					definitions: [],
					rowsByTable: new Map(),
				},
				caseTypeSchemas: buildCaseTypeMap(doc),
				timeZone: "UTC",
				restoreScope: { ownerIds: ["worker"] },
				selections: {},
			},
			[
				{
					moduleUuid: child,
					caseIds: ["member"],
					answers: [{ name: "team", value: childTeam }],
				},
			],
			[
				{
					moduleUuid: parent,
					caseIds: ["household"],
					answers: [{ name: "team", value: parentTeam }],
				},
			],
		);
	const checked = await check("East", "East");
	expect(
		checked.map(({ query }) => query.searchPopulation?.request?.parameters),
	).toEqual([[], []]);
	await expect(check("West", "East")).rejects.toThrow(SearchChoiceUnavailable);
	await expect(check("East", "West")).rejects.toThrow(SearchChoiceUnavailable);
}, 12_000);

it("checks completed Search choices after clearing the region and both date bounds", async () => {
	if (promptLookupContext.kind !== "available")
		throw new Error("The region choices need their lookup table.");
	const table = promptLookupContext.definitions[0];
	const [code, label] = table.columns;
	const region = testUuid("default-region");
	const doc = buildDoc({
		caseTypes: [
			{
				name: "person",
				properties: [
					{ name: "region", label: "Region", data_type: "text" },
					{ name: "destination", label: "Destination", data_type: "text" },
					{ name: "visits", label: "Dates", data_type: "date" },
				],
			},
		],
		modules: [
			{
				name: "Visits",
				caseType: "person",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [
						simpleSearchInputDef(region, "region", "Region", "text", "region", {
							default: term(literal("north")),
						}),
						simpleSearchInputDef(
							testUuid("offered-region"),
							"destination",
							"Destination",
							"select",
							"destination",
							{
								options: {
									kind: "lookup",
									tableId: table.id,
									valueColumnId: code.id,
									labelColumnId: label.id,
									filter: or(
										isBlank(input(region)),
										eq(tableColumn(table.id, code.id), input(region)),
									),
								},
							},
						),
						simpleSearchInputDef(
							testUuid("visit-date-range"),
							"visits",
							"Dates",
							"date-range",
							"visits",
							{ default: term(literal("__range__2026-01-01__2026-01-31")) },
						),
					],
				},
				forms: [],
			},
		],
	});
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (!identity) throw new Error("Missing worker.");
	const context = {
		identity,
		device: webAppsDevice(),
		cases: { rows: [], indices: [] },
		lookup: {
			projectRevision: "1",
			definitions: promptLookupContext.definitions,
			rowsByTable: promptLookupRows,
		},
	};
	const moduleUuid = doc.moduleOrder[0];
	const south = { name: "destination", value: "south" };
	const check = (answers: { name: string; value: string }[]) =>
		evaluateSearch(
			doc,
			{ moduleUuid, answers, submittedForChoice: true },
			context,
		);
	expect((await check([south])).submitted).toEqual([south]);
	const north = { name: "region", value: "north" };
	expect((await check([south, north])).submitted).toEqual([north]);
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

it("uses the named parent Search for child choices, validation and filter decisions", async () => {
	const parent = testUuid("parent-search-choices-parent");
	const child = testUuid("parent-search-choices-child");
	const answer = testUuid("parent-search-choices-answer");
	const previous = term({
		kind: "input",
		searchInputUuid: answer,
		supplier: parent,
	});
	const pilot = eq(previous, term(literal("Pilot")));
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
		validation: { rule: pilot, message: "Choose the pilot cohort." },
		options: {
			kind: "query",
			tableId,
			rows: previous,
			rowLabel: term({ kind: "choice-row-node", detail: "search-field-name" }),
			rowValue: term({ kind: "choice-row-node" }),
			rowSort: term({ kind: "choice-row-node" }),
		},
	};
	const built = buildDoc({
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
					searchCondition: ifExpr(
						pilot,
						eq(term(prop("member", "case_name")), term(literal("North"))),
						eq(term(prop("member", "case_name")), term(literal("South"))),
					),
				},
				forms: [{ name: "Review member", type: "followup" }],
			},
		],
	});
	const doc = editDoc(built, (doc) => {
		doc.modules[parent].searchResultsName = "parent_results";
		doc.modules[child].searchResultsName = "child_results";
	});
	const slot = {
		entity: "module",
		uuid: child,
		slot: "search_choice_rows",
		member: { searchInputUuid: prompt.uuid },
	} as const;
	expect(
		slotContext(doc, slot, new Map())?.searchChoiceSuppliers?.get(parent),
	).toBe("parent_results");
	const worker = previewAsMe({ id: "worker", name: "Worker" }, doc);
	const session = previewSessionValues(worker, webAppsDevice());
	const android = previewSessionValues(worker, androidDevice());
	const options = (earlier: Record<string, string>) =>
		resolveSearchInputChoices(
			prompt,
			session,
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
	const config = doc.modules[child].caseListConfig;
	if (!config) throw new Error("Missing child list");
	const validation = slotContext(
		doc,
		{ ...slot, slot: "search_input_validation_rule" },
		new Map(),
	);
	if (!validation) throw new Error("Missing child validation");
	expect(checkExpression(pilot, validation).errors).toEqual([]);
	const refusal = {
		code: "arm-unavailable",
		reason: "platform-unavailable",
		platform: { feature: "earlier-search-answers", platform: "android" },
	};
	const filter = slotContext(
		doc,
		{ entity: "module", uuid: child, slot: "case_search_filter" },
		new Map(),
	);
	if (!filter || !config.searchCondition)
		throw new Error("Missing child filter");
	expect(
		checkExpression(config.searchCondition, {
			...filter,
			platforms: ["web-apps"],
		}).errors,
	).toEqual([]);
	expect(
		checkExpression(config.searchCondition, {
			...filter,
			platforms: ["android"],
		}).errors,
	).toContainEqual(expect.objectContaining(refusal));
	// Core must assemble every operand of an HQ query. A true first
	// operand does not prevent the second one reading the earlier answer.
	const always = eq(literal(1), literal(1));
	const never = eq(literal(1), literal(2));
	const named = eq(prop("member", "case_name"), previous);
	const stale = gt(
		count(term({ kind: "search-field-nodes", unavailable: "standalone" })),
		literal(0),
	);
	const onAndroid = (expression: Expression) =>
		checkExpression(expression, { ...filter, platforms: ["android"] }).errors;
	const allClauses = or(always, named);
	expect(onAndroid(allClauses)).toContainEqual(
		expect.objectContaining(refusal),
	);
	expect(onAndroid(and(never, named))).toContainEqual(
		expect.objectContaining(refusal),
	);
	expect(onAndroid(or(always, stale))).toContainEqual(
		expect.objectContaining({
			code: "search-answer-unavailable",
			reason: "unavailable-search-instance",
		}),
	);
	const withClauses = editDoc(doc, (draft) => {
		const list = draft.modules[child].caseListConfig;
		if (!list) throw new Error("Missing child list");
		list.searchCondition = allClauses;
	});
	expect(
		platformFeatureUses(withClauses, {
			features: new Set(["earlier-search-answers"]),
		}),
	).toContainEqual(
		expect.objectContaining({
			site: expect.objectContaining({
				kind: "expression",
				ref: expect.objectContaining({ slot: "case_search_filter" }),
			}),
		}),
	);
	const clauseValues = await evaluateSearchCsqlRuntime({
		doc: withClauses,
		moduleUuid: child,
		caseListConfig: { ...config, searchCondition: allClauses },
		answers: new Map(),
		session,
		caseDatabase: null,
		earlierSearchAnswers: new Map([[parent, { cohort: "Pilot" }]]),
	});
	expect(Object.values(clauseValues?.segments ?? {})).toContain("Pilot");
	// A single device condition and the device choice of a clause DO
	// short-circuit. A server decision has to send both clauses.
	const ordinary = eq(prop("member", "case_name"), literal("Nadia"));
	expect(onAndroid(ifExpr(or(always, stale), ordinary, named))).toEqual([]);
	expect(onAndroid(ifExpr(and(matchNone(), stale), named, ordinary))).toEqual(
		[],
	);
	expect(
		onAndroid(ifExpr(or(ordinary, always), ordinary, named)),
	).toContainEqual(expect.objectContaining(refusal));
	expect(
		checkExpression(pilot, {
			...validation,
			platforms: ["android"],
			validatesOnSearchOpening: true,
		}).errors,
	).toContainEqual(expect.objectContaining(refusal));
	expect(
		checkExpression(pilot, { ...validation, platforms: ["android"] }).errors,
	).toEqual([]);
	const answers = new Map([["parent_cohort", "Pilot"]]);
	for (const cohort of ["Pilot", "Regular"]) {
		const world = {
			doc,
			moduleUuid: child,
			earlierSearchAnswers: new Map([[parent, { cohort }]]),
		};
		const errors = searchInputConstraintErrors(
			{ searchFieldChecks: true },
			[prompt],
			answers,
			session,
			world,
		);
		expect(errors.get(prompt.name)).toBe(
			cohort === "Pilot" ? undefined : "Choose the pilot cohort.",
		);
		expect(
			searchInputConstraintErrors(
				{ searchFieldChecks: false },
				[prompt],
				answers,
				android,
				world,
			).size,
		).toBe(0);
		const wire = await evaluateSearchCsqlRuntime({
			...world,
			caseListConfig: config,
			answers,
			session,
			caseDatabase: null,
		});
		if (!wire) throw new Error("Missing Search decisions");
		expect(foldSearchCsql(doc, child, config, wire)).toMatchObject({
			unfoldedDeviceRead: false,
			query: eq(
				term(prop("member", "case_name")),
				term(literal(cohort === "Pilot" ? "North" : "South")),
			),
		});
	}
	const withoutInline: typeof doc = editDoc(doc, (draft) => {
		draft.modules[parent] = {
			...doc.modules[parent],
			caseSearchConfig: {},
		};
	});
	expect(
		slotContext(withoutInline, slot, new Map())?.searchChoiceSuppliers?.has(
			parent,
		),
	).toBeFalsy();
});
