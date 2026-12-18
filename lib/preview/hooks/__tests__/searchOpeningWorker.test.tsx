// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { DESTINATIONS_LOOKUP } from "@/lib/__tests__/lookupFixtures";
import {
	promptLookupContext,
	promptLookupRows,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import { composeModuleXPathQueryEmission } from "@/lib/commcare/suite/case-search/moduleXPathQuery";
import { buildRuntimeCsqlPromptValidations } from "@/lib/commcare/suite/case-search/xpathQuery";
import { advancedSearchInputDef } from "@/lib/domain";
import {
	count,
	eq,
	ifExpr,
	input,
	literal,
	matchAll,
	matchesPattern,
	neq,
	prop,
	sessionContext,
	term,
	whenInput,
} from "@/lib/domain/expression";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import {
	androidDevice,
	webAppsDevice,
} from "../../engine/__tests__/fixtures/previewDevices";
import { evaluateOpeningSearchAnswers } from "../../engine/evaluateForm";
import { previewAsMe, previewSessionValues } from "../../engine/identity";
import { previewLookupData } from "../../engine/lookupEvaluation";
import { evaluateSearchSnapshot } from "../../engine/searchEvaluation";
import type { SearchScreenXPath } from "../../engine/searchExpressionEvaluation";
import {
	readSearchScreenConditionsAtOpen,
	searchInputRequiredMarksOnDevice,
} from "../../engine/searchInputConstraints";
import { searchInputSubmissionErrorsOnDevice } from "../../engine/searchInputValidation";
import { openSearchRunState } from "../../engine/searchRunState";
import { previewPlatformRules } from "../../platform";
import { evaluateAsync } from "../../xpath/asyncEvaluator";
import { toBoolean } from "../../xpath/coerce";
import { useSearchInputRunState } from "../useSearchInputRunState";

vi.mock("@/lib/preview/engine/openSearchRangesAction", () => ({
	openSearchRangesAction: vi.fn(),
}));

const id = testUuid("opening-name");
const name = input(id);
const pattern = matchesPattern(sessionContext("username"), term(name));
const byName = whenInput(name, eq(prop("person", "case_name"), name));
const guarded = ifExpr(pattern, byName, matchAll());

function opening(
	start: string,
	device = webAppsDevice(),
	check:
		| "generated"
		| "retained"
		| "authored"
		| "pattern"
		| "required" = "generated",
	requiredWhen = pattern,
) {
	const field = advancedSearchInputDef(
		id,
		"query",
		"Name",
		"text",
		matchAll(),
		{
			default: term(literal(start)),
			...(check === "required" && { required: { when: requiredWhen } }),
			...((check === "retained" ||
				check === "authored" ||
				check === "pattern") && {
				validation: {
					rule:
						check === "retained"
							? pattern
							: check === "pattern"
								? matchesPattern(name, "^A")
								: neq(name, literal("[a")),
					message: "Choose another name.",
					keepMessage: true as const,
					...(check === "retained" && { guardPositions: [0] }),
				},
			}),
		},
	);
	const doc = buildDoc({
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseSearchConfig: {},
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [field],
					searchCondition:
						check === "retained" || check === "required" ? byName : guarded,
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
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (!identity) throw new Error("Missing worker");
	return {
		scopeKey: moduleUuid,
		searchInputs: [field],
		session: previewSessionValues(identity, device),
		rules: previewPlatformRules(device.platform),
		environment: { doc, moduleUuid },
		context: {
			identity,
			device,
			cases: { rows: [], indices: [] },
			lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		},
	};
}

async function evaluateOnDevice(xpath: SearchScreenXPath) {
	return toBoolean(
		await evaluateAsync(xpath.source, {
			contextPath: "",
			position: 1,
			getValue: () => undefined,
			resolveXPathInstance: (key) => xpath.instances.get(key),
		}),
	);
}

it.each([webAppsDevice(), androidDevice()])(
	"stops before the first edit on $platform when a starting answer breaks a generated check",
	async (device) => {
		const args = opening("[a", device);
		const { doc, moduleUuid } = args.environment;
		const slot = moduleExpressionContexts(
			doc,
			moduleUuid,
		)({ slot: "case_search_filter" });
		expect(checkExpression(guarded, slot).errors).toEqual([]);
		expect(
			buildRuntimeCsqlPromptValidations(
				composeModuleXPathQueryEmission(doc, moduleUuid),
			).has("query"),
		).toBe(true);
		const { result, unmount } = renderHook(() =>
			useSearchInputRunState({ ...args, evaluateOnDevice }),
		);
		try {
			expect(result.current.pending).toBe(true);
			expect(result.current.acceptsAnswers()).toBe(false);
			await waitFor(() =>
				expect(result.current.refusal?.reason).toEqual({
					kind: "search-opening-check",
					input: "Name",
				}),
			);
			expect(result.current.draft.size).toBe(0);
			expect(result.current.acceptsAnswers()).toBe(false);
		} finally {
			unmount();
		}
		await expect(
			evaluateSearchSnapshot(
				doc,
				{ moduleUuid, answers: [{ name: "query", value: "Worker" }] },
				args.context,
			),
		).rejects.toMatchObject({
			surface: "search",
			refusal: { reason: { kind: "search-opening-check", input: "Name" } },
		});
	},
);

it("checks an answer pattern without reading or transferring unrelated restored cases", async () => {
	const args = opening("Worker");
	let reads = 0;
	const check = readSearchScreenConditionsAtOpen(
		args.searchInputs,
		new Map([["query", "Worker"]]),
		args.session,
		{
			...args.environment,
			caseDatabase: {
				get rows() {
					reads++;
					return [];
				},
				indices: [],
				workerGroups: [],
			},
		},
	);
	if (!check) throw new Error("Expected a worker pattern check.");
	const sent = new Set<string>();
	await check((xpath) => {
		for (const id of xpath.instances.keys()) sent.add(id);
		return evaluateOnDevice(xpath);
	});
	expect(reads).toBe(0);
	expect(sent.has("commcaresession")).toBe(true);
	expect(sent.has("casedb")).toBe(false);
});

it("sends only the lookup used by a required check at opening, submission and display", async () => {
	if (promptLookupContext.kind !== "available")
		throw new Error("Missing prompt lookup.");
	const [regions] = promptLookupContext.definitions;
	const lookup = previewLookupData({
		projectRevision: "1",
		definitions: [regions, DESTINATIONS_LOOKUP.definition],
		rowsByTable: new Map(promptLookupRows).set(DESTINATIONS_LOOKUP.tableId, []),
	});
	const predicate = matchesPattern(
		count({ kind: "table-rows", tableId: regions.id, where: [] }),
		"^3$",
	);
	const args = opening("", webAppsDevice(), "required", predicate);
	const environment = { ...args.environment, lookup };
	const menu = environment.doc.modules[environment.moduleUuid];
	if (!menu.caseListConfig) throw new Error("Missing Search.");
	const answers = new Map<string, string>();
	const check = readSearchScreenConditionsAtOpen(
		args.searchInputs,
		answers,
		args.session,
		environment,
	);
	if (!check) throw new Error("Expected a worker pattern check.");
	const evaluate = vi.fn(evaluateOnDevice);
	const expectRegionsOnly = () => {
		expect(evaluate).toHaveBeenCalled();
		for (const [xpath] of evaluate.mock.calls) {
			const sent = lookup.naming.tables.filter(
				(table) =>
					xpath.instances.has(table.fixtureId) ||
					xpath.instances.has(table.xformInstanceId),
			);
			expect(sent.map((table) => table.tableId)).toEqual([regions.id]);
		}
		evaluate.mockClear();
	};
	await check(evaluate);
	expectRegionsOnly();
	const errors = await searchInputSubmissionErrorsOnDevice(
		args.rules,
		menu.caseListConfig,
		menu.caseType,
		answers,
		args.session,
		environment,
		{ evaluateOnDevice: evaluate },
	);
	expect(errors.has("query")).toBe(true);
	expectRegionsOnly();
	const marks = await searchInputRequiredMarksOnDevice(
		args.rules,
		args.searchInputs,
		answers,
		args.session,
		environment,
		{ evaluateOnDevice: evaluate },
	);
	expect(marks.get("query")).toBe(true);
	expectRegionsOnly();
});

it("stops an automatic Search but keeps the ordinary list when Search is optional", async () => {
	const {
		environment: { doc, moduleUuid },
		context,
	} = opening("[a");
	const automatic = editDoc(doc, (draft) => {
		draft.modules[moduleUuid].caseSearchConfig = { workflow: "skipToResults" };
	});
	const error = { kind: "search-opening-check", input: "Name" };
	await expect(
		evaluateSearchSnapshot(automatic, { moduleUuid }, context),
	).rejects.toMatchObject({
		surface: "search",
		refusal: { reason: error },
	});
	const optional = editDoc(doc, (draft) => {
		draft.modules[moduleUuid].caseSearchConfig = { workflow: "listFirst" };
	});
	await expect(
		evaluateSearchSnapshot(optional, { moduleUuid }, context),
	).resolves.toMatchObject({
		hasSubmitted: false,
		paneRefusal: error,
	});
});

it("opens after a false worker check without evaluating the invalid pattern behind it", async () => {
	const args = opening("[a", webAppsDevice(), "pattern");
	const run = openSearchRunState(
		args.scopeKey,
		args.searchInputs,
		args.session,
		args.environment,
	);
	if (!run.checkOpening)
		throw new Error("Expected the authored pattern to run.");
	await expect(run.checkOpening(evaluateOnDevice)).resolves.toBeUndefined();
});

it("refuses a linked form's fresh query before it can keep the starting answers", async () => {
	const {
		environment: { doc, moduleUuid },
		context,
	} = opening("[a");
	const linked = editDoc(doc, (draft) => {
		draft.modules[moduleUuid].caseSearchConfig = { formsReadSearch: true };
	});
	await expect(
		evaluateOpeningSearchAnswers({
			...context,
			doc: linked,
			form: linked.formOrder[moduleUuid][0],
			module: moduleUuid,
			startingFor: moduleUuid,
			lookup: previewLookupData(context.lookup),
		}),
	).rejects.toMatchObject({
		reason: { kind: "search-opening-check", input: "Name" },
	});
});

it("opens after an earlier false operand and skips a blank answer entirely", () => {
	for (const args of [
		opening(""),
		opening("[a", webAppsDevice(), "authored"),
		opening("['\"", androidDevice(), "retained"),
	]) {
		const run = openSearchRunState(
			args.scopeKey,
			args.searchInputs,
			args.session,
			args.environment,
		);
		expect(run.checkOpening).toBeUndefined();
	}
});

it("keeps a later opening ready when an older required check fails", async () => {
	const first = opening("[a", androidDevice(), "required");
	const next = opening("Worker", androidDevice());
	const gate = Promise.withResolvers<void>();
	let previous: Promise<boolean> | undefined;
	const evaluate = async (xpath: SearchScreenXPath) => {
		previous = gate.promise.then(() => evaluateOnDevice(xpath));
		return previous;
	};
	const { result, rerender, unmount } = renderHook(
		(args) =>
			useSearchInputRunState({
				...args,
				evaluateOnDevice: args === first ? evaluate : evaluateOnDevice,
			}),
		{ initialProps: first },
	);
	try {
		expect(result.current.pending).toBe(true);
		expect(previous).toBeDefined();
		rerender(next);
		await waitFor(() => expect(result.current.acceptsAnswers()).toBe(true));
		await act(async () => {
			gate.resolve();
			await expect(previous).rejects.toThrow(
				"The regular expression is invalid.",
			);
		});
		expect(result.current.refusal).toBeUndefined();
		expect(result.current.draft.get("query")).toBe("Worker");
	} finally {
		gate.resolve();
		unmount();
		await Promise.allSettled([previous]);
	}
});
