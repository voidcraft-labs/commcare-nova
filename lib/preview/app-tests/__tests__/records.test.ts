// An app test reads a module with a Search action the way each read stands
// for: its browse list is the session's device, its Results are the search.

import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { resolveCaseListConfig } from "@/lib/__tests__/docHelpers";
import { chosenCase } from "@/lib/commcare/__tests__/csqlCompositionFixture";
import {
	advancedSearchInputDef,
	hiddenSearchInputDef,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	and,
	count,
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
} from "@/lib/domain/expression/builders";
import { chosenCaseId } from "@/lib/domain/expression/chosenCase";
import {
	androidDevice,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { runningCaseSelectionQuery } from "../../engine/caseDataBindingHelpers";
import { caseListStepSession } from "../../engine/entrySessionData";
import { previewAsMe, previewSessionValues } from "../../engine/identity";
import { SEARCH_CSQL_UNEVALUATED_MESSAGE } from "../../engine/searchCsqlRuntime";
import {
	recordsReadSearch,
	type ServerSearchRequest,
	type ServerSearchWorld,
	searchedReading,
	serverRecordsRead,
} from "../../engine/serverSearchRead";

const WITH_SEARCH = {
	caseListConfig: resolveCaseListConfig({
		columns: [],
		searchInputs: [
			simpleSearchInputDef(
				testUuid("name-input"),
				"name",
				"Name",
				"text",
				"case_name",
			),
		],
	}),
};

it.each([
	["its browse list", {}, { filter: "casedb", columns: "casedb" }],
	[
		"its search's Results",
		{ searchAnswers: [] },
		{ filter: "search", columns: "results" },
	],
	[
		"the case its no-matches form registered",
		{ registeredCaseId: "case-1" },
		{ filter: "search", columns: "results" },
	],
] as const)("reads %s by that read's reading", (_read, screen, reading) => {
	expect(searchedReading(recordsReadSearch(WITH_SEARCH, screen))).toEqual(
		reading,
	);
});

function membersUnder(household: string) {
	const doc = chosenCase.doc();
	const mod = Object.values(doc.modules).find(
		(menu) => menu.name === "Members by household",
	);
	if (!mod?.caseListConfig || !mod.parentCaseModuleUuid)
		throw new Error("The scenario has a members search under a household.");
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (identity === null) throw new Error("The fixture has no worker.");
	const parent = mod.parentCaseModuleUuid;
	const selections = (caseId: string) => ({
		[parent]: { caseType: "household", cases: [{ caseId, caseName: caseId }] },
	});
	const world: ServerSearchWorld = {
		device: webAppsDevice(),
		doc: { ...doc, caseTypes: doc.caseTypes ?? [] },
		language: "eng",
		projectId: "test-project",
		appId: "app",
		identity,
		deviceCases: { rows: [], indices: [] },
		lookup: {
			projectRevision: "1",
			definitions: [],
			rowsByTable: new Map(),
		},
		caseTypeSchemas: undefined,
		timeZone: "UTC",
		restoreScope: { ownerIds: [] },
		selections: selections(household),
	};
	return {
		world,
		moduleUuid: mod.uuid,
		config: mod.caseListConfig,
		parent,
		selections,
	};
}

it("sends untouched Android blanks through a manual Search, another edit and a retry until the worker clears them", async () => {
	const { world, moduleUuid, config } = membersUnder("north");
	const query = testUuid("member-name");
	const hidden = testUuid("member-region");
	const byName = eq(prop("member", "case_name"), input(query));
	const blank = term(literal(""));
	config.searchInputs = [
		advancedSearchInputDef(
			query,
			"query",
			"Name",
			"text",
			ifExpr(
				eq(count({ kind: "worker-groups", where: [] }), literal(1)),
				whenInput(input(query), byName),
				matchAll(),
			),
			{ default: blank },
		),
		hiddenSearchInputDef(hidden, "region", "Region", blank),
		simpleSearchInputDef(
			testUuid("member-village"),
			"home_village",
			"Village",
			"text",
			"home_village",
			{ default: blank },
		),
	];
	const read = (
		request: Omit<ServerSearchRequest, "moduleUuid">,
		device = androidDevice(),
	) =>
		serverRecordsRead(
			{
				...world,
				device,
				deviceCases: {
					...world.deviceCases,
					workerGroups: [{ id: "north", name: "North", details: [] }],
				},
			},
			{ moduleUuid, ...request },
			(reason) => new Error(reason),
		);
	const first = await read({ answers: [] });
	const present = eq(prop("member", "case_name"), blank);
	expect(first.read?.searchCsql?.query).toEqual(present);
	expect(first.read?.searchPopulation?.request?.parameters).toMatchObject([
		{ key: "home_village", values: [""] },
	]);
	expect(first.search.expressionValues.get("region")).toBe("");
	const changed = await read({
		submitted: first.search.submitted,
		answers: [{ name: "home_village", value: "North" }],
	});
	expect(changed.read?.searchCsql?.query).toEqual(present);
	expect(changed.search.expressionValues.get("region")).toBe("");
	const retry = await read({ submitted: changed.search.submitted });
	expect(retry.read?.searchCsql?.query).toEqual(present);
	expect(retry.search.expressionValues).toEqual(
		changed.search.expressionValues,
	);
	const cleared = await read({
		submitted: retry.search.submitted,
		answers: [
			{ name: "query", value: "" },
			{ name: "region", value: "" },
		],
	});
	expect(cleared.read?.searchCsql?.query).toEqual(matchAll());
	expect(cleared.search.expressionValues).toEqual(
		new Map([["home_village", "North"]]),
	);
	const web = await read({ answers: [] }, webAppsDevice());
	expect(web.read?.searchCsql?.query).toEqual(matchAll());
	expect(web.read?.searchPopulation?.request?.parameters).toEqual([]);
	expect(web.search.expressionValues.size).toBe(0);
});

it("keeps the generated comparison for an untouched empty Android field named differently from its property", async () => {
	const { world, moduleUuid, config } = membersUnder("north");
	config.searchInputs = [
		simpleSearchInputDef(
			testUuid("member-alias"),
			"query",
			"Name",
			"text",
			"case_name",
			{ default: term(literal("")) },
		),
	];
	const { read } = await serverRecordsRead(
		{ ...world, device: androidDevice() },
		{ moduleUuid, answers: [] },
		(reason) => new Error(reason),
	);
	if (!read) throw new Error("The members search did not reach Results.");
	expect(runningCaseSelectionQuery(read).predicate).toEqual(
		eq(prop("member", "case_name"), literal("")),
	);
});

const quoted = `O'Brien said "hello"`;

it.each([
	["north", undefined, quoted, true],
	["south", undefined, quoted, false],
	["north", undefined, "Ada", false],
	["south", "north", quoted, true],
	["north", "south", quoted, false],
] as const)(
	"checks the Search answer under the chosen household (menu %s, form %s, answer %s)",
	async (menu, form, value, rejected) => {
		const { world, moduleUuid, config, parent, selections } =
			membersUnder(menu);
		const query = testUuid("member-name");
		config.searchInputs = [
			advancedSearchInputDef(
				query,
				"query",
				"Name",
				"text",
				ifExpr(
					matchesPattern(chosenCaseId(parent), "^north"),
					whenInput(
						input(query),
						eq(prop("member", "case_name"), input(query)),
					),
					matchAll(),
				),
			),
		];
		const step =
			form &&
			caseListStepSession(world.doc, moduleUuid, {
				menuSelections: selections(form),
				caseDatabase: world.deviceCases,
				session: previewSessionValues(world.identity, world.device),
			});
		const outcome = await serverRecordsRead(
			world,
			{
				moduleUuid,
				...(step && {
					formEntry: {
						sessionData: step.data,
						chosenCaseIds: step.chosenCaseIds,
					},
					// Retrying an earlier search must still show this field's error.
					submitted: [{ name: "query", value: "Old" }],
				}),
				answers: [{ name: "query", value }],
			},
			(reason) => new Error(reason),
		);
		expect(outcome.read).toBeUndefined();
		if (rejected) {
			expect(outcome.search.errors.query).toContain("quotation mark");
			expect(outcome.refusal).toBeUndefined();
			expect(outcome.search.submitted).toEqual(
				form ? [{ name: "query", value: "Old" }] : undefined,
			);
		} else {
			// App Tests can judge the prompt in the worker but the Results
			// reader still has no Pattern evaluator for the query itself.
			expect(outcome.search.errors).toEqual({});
			expect(outcome.search.submitted).toEqual([{ name: "query", value }]);
			expect(outcome.refusal).toBe(SEARCH_CSQL_UNEVALUATED_MESSAGE);
		}
	},
);

it.each(["assignment first", "pattern first", "assignment skipped"])(
	"preserves the Search prompt's missing worker data (%s)",
	async (order) => {
		const { world, moduleUuid, config } = membersUnder("north");
		const query = testUuid("member-name");
		const pattern = matchesPattern(
			sessionContext("username"),
			order === "assignment skipped" ? "^Other$" : "^Worker$",
		);
		const assigned = eq(sessionUser("commcare_location_id"), literal("north"));
		config.searchInputs = [
			advancedSearchInputDef(
				query,
				"query",
				"Name",
				"text",
				ifExpr(
					order === "assignment first"
						? and(assigned, pattern)
						: and(pattern, assigned),
					whenInput(
						input(query),
						eq(prop("member", "case_name"), input(query)),
					),
					matchAll(),
				),
			),
		];
		const read = serverRecordsRead(
			world,
			{ moduleUuid, answers: [{ name: "query", value: quoted }] },
			(reason) => new Error(reason),
		);
		if (order === "assignment skipped") {
			// The prompt passes, but Results still have no worker for the pattern.
			const outcome = await read;
			expect(outcome.search.errors).toEqual({});
			expect(outcome.refusal).toBe(SEARCH_CSQL_UNEVALUATED_MESSAGE);
		} else {
			await expect(read).rejects.toMatchObject({
				surface: "search",
				refusal: {
					reason: { kind: "empty-instance", instanceId: "commcaresession" },
				},
			});
		}
	},
);

// A search row this server can't work out (a pattern the author wrote, which
// only the browser's XPath worker runs) answers the refusal the browser's
// Results read gives, never a read that reaches the compiler.
it.each(["skip", "match"])(
	"checks the Search pattern for %s",
	async (answer) => {
		const { world, moduleUuid, config } = membersUnder("household-1");
		const mode = testUuid("records-mode");
		config.searchInputs = [
			simpleSearchInputDef(mode, "mode", "Mode", "text", "case_name"),
			advancedSearchInputDef(
				testUuid("records-rule"),
				"rule",
				"Rule",
				"text",
				ifExpr(
					and(
						eq(
							{
								kind: "call",
								fn: "normalize-space",
								args: [term(input(mode))],
							},
							literal("match"),
						),
						// The same text also appears in generated normalization calls.
						// This authored use still needs the Java Pattern engine.
						matchesPattern(term(input(mode)), "^ | $"),
					),
					eq(prop("member", "case_name"), term(literal("Ada"))),
					eq(prop("member", "home_village"), term(literal("South"))),
				),
			),
		];
		const outcome = await serverRecordsRead(
			world,
			{ moduleUuid, answers: [{ name: "mode", value: answer }] },
			(reason) => new Error(`The members search refused: ${reason}.`),
		);
		if (answer === "match") {
			expect(outcome).toMatchObject({
				read: undefined,
				refusal: SEARCH_CSQL_UNEVALUATED_MESSAGE,
			});
		} else {
			expect(outcome.refusal).toBeUndefined();
			expect(outcome.read?.searchCsql?.query).toEqual(
				eq(prop("member", "home_village"), term(literal("South"))),
			);
		}
	},
);
