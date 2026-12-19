import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	editDoc,
	resolveCaseListConfig,
} from "@/lib/__tests__/docHelpers";
import type { CaseRow } from "@/lib/case-store";
import { chosenCase } from "@/lib/commcare/__tests__/csqlCompositionFixture";
import {
	promptLookupContext,
	promptLookupRows,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import { caseListStepDatumId } from "@/lib/commcare/formLinkProjection";
import { lookupWireNaming } from "@/lib/commcare/lookup/naming";
import {
	advancedSearchInputDef,
	type BlueprintDoc,
	simpleSearchInputDef,
	type Uuid,
} from "@/lib/domain";
import {
	and,
	count,
	double,
	eq,
	gt,
	gte,
	ifExpr,
	input,
	literal,
	matchesPattern,
	prop,
	sessionContext,
	sessionUser,
	subcasePath,
	tableColumn,
	tableLookup,
	term,
	today,
	whenInput,
	within,
} from "@/lib/domain/expression/builders";
import { chosenCaseProperty } from "@/lib/domain/expression/chosenCase";
import type { Expression } from "@/lib/domain/expression/types";
import {
	lookupColumnIdSchema,
	lookupRowIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { parseLookupRevision } from "@/lib/lookup/schema";
import type { PreviewMenuCaseSelection } from "@/lib/session/types";
import { evaluateAsync } from "../../xpath/asyncEvaluator";
import { xpathToString } from "../../xpath/coerce";
import { evaluate } from "../../xpath/evaluator";
import { invokeGeneratedJavaRosaFunction } from "../../xpath/generatedJavaRosaFunctions";
import { createInProcessXPathWorkerFactory } from "../../xpath/inProcessWorkerClient";
import { PreviewXPathRuntimeError } from "../../xpath/runtimeError";
import type { XPathNode } from "../../xpath/runtimeValues";
import { XPathRuntime } from "../../xpath/workerClient";
import {
	formDisplayVisibility,
	navigationSelectedCase,
} from "../displayConditionEvaluation";
import { EngineController } from "../engineController";
import { caseListStepSession } from "../entrySessionData";
import { previewExpressionContext } from "../expressionContext";
import {
	type PreviewSearchSessionValues,
	previewAsMe,
	previewSessionValues,
} from "../identity";
import { type PreviewLookupData, previewLookupData } from "../lookupEvaluation";
import {
	evaluateSearchCsqlRuntime,
	foldSearchCsql,
	parseSearchCsqlRuntimeWire,
	previewSearchChecks,
	resendingWhenSuperseded,
	type SearchCsqlDeviceEvaluator,
	SearchCsqlRuntimeError,
	type SearchCsqlRuntimeWire,
	searchCsqlForRead,
	searchCsqlRejected,
} from "../searchCsqlRuntime";
import {
	type CaseDatabaseSnapshot,
	SEARCH_INPUT_INSTANCE_ID,
	searchInputXPathInstance,
} from "../xpathInstances";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

// Preview's search path end to end, short of Postgres: the browser composes
// the module's search, evaluates its runtime pieces over the Search screen's
// world, and the server folds the rows with them. What reaches the store
// holds no runtime leaf.

const SESSION: PreviewSearchSessionValues = {
	context: {},
	user: {},
	userPropertySlugs: {},
};
const NORTH = "csql-household-north";
const households = testUuid("csql-chosen-case-Households-module");

function moduleNamed(doc: BlueprintDoc, name: string): Uuid {
	const found = Object.values(doc.modules).find((mod) => mod.name === name);
	if (found === undefined) throw new Error(`No module ${name}.`);
	return found.uuid;
}

function row(
	caseId: string,
	caseType: string,
	properties: Record<string, string>,
): CaseRow {
	return {
		case_id: caseId,
		app_id: "app",
		case_type: caseType,
		owner_id: "worker-1",
		status: "open",
		case_name: caseId,
		external_id: null,
		opened_on: null,
		closed_on: null,
		modified_on: null,
		parent_case_id: null,
		properties,
	} as unknown as CaseRow;
}

const device: CaseDatabaseSnapshot = {
	rows: [row(NORTH, "household", { village: "North" })],
	indices: [],
};
const choosingNorth: Record<string, PreviewMenuCaseSelection> = {
	[households]: {
		caseType: "household",
		cases: [{ caseId: NORTH, caseName: "North house" }],
	},
};

/** The search as the server compiles it, from what the browser sent. */
async function searched(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	answers: Record<string, string> = {},
	lookup?: PreviewLookupData,
	onDevice?: SearchCsqlDeviceEvaluator,
	caseDatabase = device,
): Promise<{
	readonly query: Expression | undefined;
	readonly rejected: boolean;
	readonly refusal: SearchCsqlRuntimeWire["refusal"];
	readonly unevaluated: boolean;
}> {
	const caseListConfig = doc.modules[moduleUuid]?.caseListConfig;
	if (caseListConfig === undefined) throw new Error("No case list.");
	const step = caseListStepSession(doc, moduleUuid, {
		menuSelections: choosingNorth,
		caseDatabase,
		session: SESSION,
	});
	const wire = await evaluateSearchCsqlRuntime(
		{
			doc,
			moduleUuid,
			caseListConfig,
			answers: new Map(Object.entries(answers)),
			session: SESSION,
			sessionData: step.data,
			caseDatabase,
			...(lookup === undefined ? {} : { lookup }),
		},
		onDevice,
	);
	if (wire === undefined)
		return {
			query: undefined,
			rejected: false,
			refusal: undefined,
			unevaluated: false,
		};
	// The wire is plain JSON: what crosses is what the server reads.
	const crossed = parseSearchCsqlRuntimeWire(JSON.parse(JSON.stringify(wire)));
	if (crossed === undefined) throw new Error("The wire did not cross.");
	// The server names the tables from its own definitions snapshot.
	const naming =
		lookup === undefined ? undefined : lookupWireNaming(lookup.definitions);
	return {
		query: foldSearchCsql(doc, moduleUuid, caseListConfig, crossed, naming)
			?.query,
		rejected: searchCsqlRejected(crossed),
		refusal: crossed.refusal,
		unevaluated: crossed.unevaluated === true,
	};
}

const holdsNoRuntimeLeaf = (expression: Expression | undefined) => {
	const text = JSON.stringify(expression);
	for (const leaf of [
		'"session-datum"',
		'"input"',
		'"today"',
		'"project"',
		'"when-input-present"',
		'"table-lookup"',
	])
		expect(text).not.toContain(leaf);
};

/** A Members module whose one advanced input holds `predicate`, beside text
 * inputs the predicate reads. */
function withRule(
	predicate: Expression,
	inputNames: readonly string[],
): { doc: BlueprintDoc; moduleUuid: Uuid } {
	const built = chosenCase.doc();
	const moduleUuid = moduleNamed(built, "Members by household");
	const doc = editDoc(built, (doc) => {
		const mod = doc.modules[moduleUuid];
		if (mod?.caseListConfig === undefined) throw new Error("No case list.");
		mod.caseListConfig.searchInputs = [
			...inputNames.map((name) =>
				simpleSearchInputDef(
					testUuid(`fold-preview-${name}`),
					name,
					name,
					"text",
					"case_name",
				),
			),
			advancedSearchInputDef(
				testUuid("fold-preview-rule"),
				"rule",
				"Rule",
				"text",
				predicate,
			),
		];
	});
	return { doc, moduleUuid };
}
const ref = (name: string) => input(testUuid(`fold-preview-${name}`));

describe("a search's runtime values in Preview", () => {
	it.each([
		[undefined, "3", 3],
		["number", "2.8", 2],
		["quoted", " +٤ ", 4],
	] as const)(
		"folds a child count using the earlier Search's limit for a %s bound",
		async (spelling, limit, threshold) => {
			const moduleUuid = testUuid("count-members");
			const parentLimit = testUuid("household-limit");
			const visits = count(subcasePath("parent", "visit"));
			const earlier = term({
				kind: "input",
				supplier: households,
				searchInputUuid: parentLimit,
			});
			const condition: Expression = {
				...gt(visits, double(earlier)),
				...(spelling && { searchCountRuntime: spelling }),
			};
			const caseListConfig = resolveCaseListConfig({
				columns: [],
				searchInputs: [
					simpleSearchInputDef(
						testUuid("member-limit"),
						"limit",
						"Member limit",
						"text",
						"case_name",
					),
				],
				searchCondition: condition,
			});
			const doc = buildDoc(
				{
					caseTypes: [
						{ name: "household", properties: [] },
						{ name: "member", parent_type: "household", properties: [] },
						{ name: "visit", parent_type: "member", properties: [] },
					],
					modules: [
						{
							uuid: households,
							name: "Households",
							caseType: "household",
							caseSearchConfig: { formsReadSearch: true },
							caseListConfig: resolveCaseListConfig({
								columns: [],
								searchInputs: [
									simpleSearchInputDef(
										parentLimit,
										"limit",
										"Visit limit",
										"text",
										"case_name",
									),
								],
							}),
							forms: [{ name: "Review household", type: "followup" }],
						},
						{
							uuid: moduleUuid,
							name: "Members",
							caseType: "member",
							parentCaseModuleUuid: households,
							caseListConfig,
							forms: [{ name: "Review member", type: "followup" }],
						},
					],
				},
				(doc) => {
					doc.modules[households].searchResultsName = "families";
				},
			);
			const evaluated = await evaluateSearchCsqlRuntime({
				doc,
				moduleUuid,
				caseListConfig,
				caseDatabase: device,
				session: previewSessionValues(
					previewAsMe({ id: "worker", name: "Worker" }, doc),
					webAppsDevice(),
				),
				earlierSearchAnswers: new Map([[households, { limit }]]),
				answers: new Map([["limit", "19"]]),
			});
			const wire = parseSearchCsqlRuntimeWire(
				JSON.parse(JSON.stringify(evaluated)),
			);
			if (!wire) throw new Error("Missing count query.");
			expect(wire.unevaluated).toBeUndefined();
			const folded = foldSearchCsql(doc, moduleUuid, caseListConfig, wire);
			expect(folded.nativeRefusal).toBeUndefined();
			expect(folded.query).toMatchObject(gt(visits, literal(threshold)));
			holdsNoRuntimeLeaf(folded.query);
		},
	);

	it("checks an Android answer mapped to Phone without reading unrelated device rows", async () => {
		const config = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				simpleSearchInputDef(
					testUuid("phone-search"),
					"lookup",
					"Phone",
					"text",
					"phone",
				),
			],
		});
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "phone", label: "Phone", data_type: "text" }],
				},
			],
			modules: [
				{ name: "Patients", caseType: "patient", caseListConfig: config },
			],
		});
		if (promptLookupContext.kind !== "available")
			throw new Error("Expected a table snapshot.");
		const lookup = previewLookupData({
			projectRevision: "1",
			definitions: promptLookupContext.definitions,
			rowsByTable: promptLookupRows,
		});
		const reads: string[] = [];
		const wire = await evaluateSearchCsqlRuntime({
			doc,
			moduleUuid: doc.moduleOrder[0],
			caseListConfig: config,
			answers: new Map([["lookup", `O'Brien said "hello"`]]),
			session: previewSessionValues(
				previewAsMe({ id: "worker", name: "Worker" }),
				androidDevice(),
			),
			caseDatabase: {
				get rows() {
					reads.push("cases");
					return device.rows;
				},
				get indices() {
					reads.push("indices");
					return device.indices;
				},
				get workerGroups() {
					reads.push("groups");
					return [];
				},
				get locations() {
					reads.push("locations");
					return [];
				},
			},
			lookup: {
				...lookup,
				get rowsByTable() {
					reads.push("tables");
					return lookup.rowsByTable;
				},
			},
		});
		// The derived comparison still rejects the two quotation marks.
		expect(wire?.choices).toEqual({ "0": true });
		expect(reads).toEqual([]);
	});

	it("visits a bounded number of answer fields per generated Android request check", async () => {
		async function visits(size: number) {
			const searchInputs = Array.from({ length: size }, (_, index) =>
				simpleSearchInputDef(
					testUuid(`phone-search-${index}`),
					`lookup_${index}`,
					`Phone ${index}`,
					"text",
					"phone",
				),
			);
			const config = resolveCaseListConfig({ columns: [], searchInputs });
			const doc = buildDoc({
				caseTypes: [
					{
						name: "patient",
						properties: [{ name: "phone", label: "Phone", data_type: "text" }],
					},
				],
				modules: [
					{ name: "Patients", caseType: "patient", caseListConfig: config },
				],
			});
			const answers = new Map<string, string>();
			const rejected: Record<string, boolean> = {};
			for (const [index, input] of searchInputs.entries()) {
				const mixed = index % 2 === 1;
				answers.set(input.name, mixed ? `O'Brien said "hello"` : "123");
				if (mixed) rejected[index] = true;
			}
			// Sharing one answer tree still costs a full scan per predicate
			// unless the evaluator sees only the fields this guard reads.
			const root = searchInputXPathInstance(answers).root();
			const prototype = Object.getPrototypeOf(root) as XPathNode;
			const children = prototype.children;
			let visited = 0;
			const read = vi.spyOn(prototype, "children").mockImplementation(function (
				this: XPathNode,
				name,
			) {
				const rows = children.call(this, name);
				if (
					this.instanceId === SEARCH_INPUT_INSTANCE_ID &&
					this.name === "input"
				)
					visited += rows.length;
				return rows;
			});
			try {
				const wire = await evaluateSearchCsqlRuntime({
					doc,
					moduleUuid: doc.moduleOrder[0],
					caseListConfig: config,
					answers,
					openingSearch: true,
					session: previewSessionValues(null, androidDevice()),
					caseDatabase: null,
				});
				expect(wire).toEqual({ segments: {}, choices: rejected });
				if (!wire) throw new Error("Expected the submitted Search checks.");
				expect(visited).toBeGreaterThanOrEqual(size);
				// Results processes the same request. Count the submitted
				// pieces it visits as well as the fields the phone visited.
				let pieces = 0;
				const choices = new Proxy(wire.choices, {
					get(target, key) {
						pieces++;
						return Reflect.get(target, key);
					},
				});
				const folded = foldSearchCsql(doc, doc.moduleOrder[0], config, {
					...wire,
					choices,
				});
				expect(folded.query).toEqual({
					kind: "and",
					clauses: Object.keys(rejected).map(() => ({ kind: "match-none" })),
				});
				expect(pieces).toBeGreaterThanOrEqual(size / 2);
				return { visited, pieces };
			} finally {
				read.mockRestore();
			}
		}
		const small = await visits(8);
		const large = await visits(32);
		expect(large.visited).toBeLessThanOrEqual(4 * small.visited);
		expect(large.pieces).toBeLessThanOrEqual(4 * small.pieces);
	});

	it("reuses settled prompt checks without skipping a datum dependency probe", () => {
		const doc = chosenCase.doc();
		const moduleUuid = moduleNamed(doc, "Members by household");
		const { caseListConfig: config, caseType } = doc.modules[moduleUuid];
		if (!config) throw new Error("Missing the household search.");
		const inspect = () =>
			previewSearchChecks(doc, moduleUuid, config, caseType, undefined);
		const first = inspect();
		expect(first).toBeTruthy();
		expect(inspect()).toBe(first);
		const resolve = caseListStepDatumId(doc, moduleUuid);
		const seen = new Set<string>();
		const probe = previewSearchChecks(
			doc,
			moduleUuid,
			config,
			caseType,
			undefined,
			(ref) => {
				const id = resolve(ref);
				if (id) seen.add(id);
				return id;
			},
		);
		expect(seen.size).toBeGreaterThan(0);
		expect(probe).toEqual(first);
	});

	it("folds the case chosen in an earlier menu into the search", async () => {
		const doc = chosenCase.doc();
		const { query } = await searched(
			doc,
			moduleNamed(doc, "Members by household"),
		);
		holdsNoRuntimeLeaf(query);
		expect(JSON.stringify(query)).toContain(`"${NORTH}"`);
	});

	it("folds a property of that case from the device's cases", async () => {
		const doc = chosenCase.doc();
		const { query } = await searched(
			doc,
			moduleNamed(doc, "Members by household and village"),
		);
		holdsNoRuntimeLeaf(query);
		expect(JSON.stringify(query)).toContain('"North"');
	});

	function restoredHouseholdProperty(property: string): Expression {
		return {
			kind: "project",
			of: {
				kind: "cases",
				source: "casedb",
				restoredPosition: 2,
				where: [
					eq(
						term({ kind: "case-row-type" }),
						term({ kind: "case-type", caseType: "household" }),
					),
				],
			},
			value: prop("household", property),
		};
	}

	it.each(["clause", "value"] as const)(
		"evaluates the selected %s branch",
		(scope) => {
			const key = term(prop("member", "home_village"));
			const supervisor = eq(
				term(sessionContext("username")),
				term(literal("supervisor")),
			);
			const restored = restoredHouseholdProperty("village");
			const fallback = term(literal("Fallback"));
			const predicate =
				scope === "clause"
					? ifExpr(supervisor, eq(key, restored), eq(key, fallback))
					: eq(key, ifExpr(supervisor, restored, fallback));
			const { doc, moduleUuid } = withRule(predicate, []);
			return expect(
				searched(doc, moduleUuid, {}, undefined, undefined, {
					rows: [
						row("a", "household", { village: "North" }),
						row("b", "household", { village: "South" }),
					],
					indices: [],
				}),
			).resolves.toMatchObject({
				unevaluated: false,
				query: { kind: "eq", right: term(literal("Fallback")) },
			});
		},
	);

	it("uses snapshot order for structural case names", async () => {
		const { doc, moduleUuid } = withRule(
			eq(
				term(prop("member", "home_village")),
				restoredHouseholdProperty("case_name"),
			),
			[],
		);
		const first = row("a", "household", {});
		const second = row("b", "household", {});
		for (const rows of [
			[first, second],
			[second, first],
		]) {
			const result = await searched(doc, moduleUuid, {}, undefined, undefined, {
				rows,
				indices: [],
			});
			expect(result.unevaluated).toBe(false);
			expect(result.query).toMatchObject({
				right: term(literal(rows[1].case_name)),
			});
		}
	});

	it.each([
		{ villages: ["North", "North"], expected: "North" },
		{ villages: ["North", "South"], expected: "South" },
		{ villages: ["North"], expected: "" },
	])(
		"reads the second restored case ($villages)",
		async ({ villages, expected }) => {
			const { doc, moduleUuid } = withRule(
				eq(
					term(prop("member", "home_village")),
					restoredHouseholdProperty("village"),
				),
				[],
			);
			const result = await searched(doc, moduleUuid, {}, undefined, undefined, {
				rows: villages.map((village, index) =>
					row(`household-${index}`, "household", { village }),
				),
				indices: [],
			});
			expect(result.unevaluated).toBe(false);
			holdsNoRuntimeLeaf(result.query);
			expect(result.query).toMatchObject({ right: term(literal(expected)) });
		},
	);

	it.each([1, 2, 3, 4, 2_147_483_647])(
		"reads a position across types (%s), counting rows without the property",
		async (position) => {
			const { doc, moduleUuid } = withRule(
				eq(term(prop("member", "home_village")), {
					kind: "project",
					of: {
						kind: "cases",
						source: "casedb",
						...(position === 1
							? ({ first: true } as const)
							: { restoredPosition: position }),
						where: [],
					},
					value: { kind: "restored-property", name: "village" },
				}),
				[],
			);
			const result = await searched(doc, moduleUuid, {}, undefined, undefined, {
				rows: [
					row("second-in-id-order", "household", { village: "North" }),
					row("first-in-id-order", "visitor", {}),
					row("third-in-id-order", "member", { village: "South" }),
				],
				indices: [],
			});
			expect(result.unevaluated).toBe(false);
			expect(result.query).toMatchObject({
				right: term(literal(["North", "", "South"][position - 1] ?? "")),
			});
		},
	);

	it("gives a browse list's filter the case chosen before it", async () => {
		const doc = chosenCase.doc();
		expect(
			caseListStepSession(doc, moduleNamed(doc, "Members by village"), {
				menuSelections: choosingNorth,
				caseDatabase: device,
				session: SESSION,
			}).chosenCaseIds,
		).toEqual({ [households]: NORTH });
	});

	it("folds a runtime choice to the branch the device took", async () => {
		const { doc, moduleUuid } = withRule(
			ifExpr(
				eq(term(ref("mode")), term(literal("by-name"))),
				eq(prop("member", "case_name"), term(literal("Ada"))),
				eq(prop("member", "home_village"), term(literal("South"))),
			),
			["mode"],
		);
		expect(
			(await searched(doc, moduleUuid, { mode: "by-name" })).query,
		).toEqual(eq(prop("member", "case_name"), term(literal("Ada"))));
		expect((await searched(doc, moduleUuid, { mode: "other" })).query).toEqual(
			eq(prop("member", "home_village"), term(literal("South"))),
		);
	});

	it("folds a runtime distance to a number", async () => {
		const { doc, moduleUuid } = withRule(
			within(
				{ kind: "prop", caseType: "member", property: "home_village" },
				term(literal("0 0")),
				term(ref("radius")),
				"miles",
			),
			["radius"],
		);
		const { query, rejected } = await searched(doc, moduleUuid, {
			radius: "4",
		});
		expect(rejected).toBe(false);
		expect(query).toMatchObject({ kind: "within-distance", distance: 4 });
	});

	it("finds nothing where the device's obligation holds", async () => {
		const { doc, moduleUuid } = withRule(
			within(
				{ kind: "prop", caseType: "member", property: "home_village" },
				term(literal("0 0")),
				term(ref("radius")),
				"miles",
			),
			["radius"],
		);
		// The answer's own prompt carries the message, so the search holds
		// no refusal of its own.
		expect(await searched(doc, moduleUuid, { radius: "far" })).toMatchObject({
			rejected: true,
			refusal: undefined,
		});
	});

	it("names the obligation no prompt carries when the device's cases break it", async () => {
		// The radius is the chosen household's village, which only the
		// device's cases hold: "North" is no distance.
		const { doc, moduleUuid } = withRule(
			within(
				{ kind: "prop", caseType: "member", property: "home_village" },
				term(literal("0 0")),
				chosenCaseProperty(households, "household", "village"),
				"miles",
			),
			[],
		);
		expect(await searched(doc, moduleUuid)).toMatchObject({
			rejected: true,
			refusal: "positive-number",
		});
	});

	it("keeps a blank comparand silent: the search finds nothing", async () => {
		const { doc, moduleUuid } = withRule(
			gte(
				prop("member", "case_name"),
				chosenCaseProperty(households, "household", "missing_note"),
			),
			[],
		);
		expect(await searched(doc, moduleUuid)).toMatchObject({
			rejected: true,
			refusal: undefined,
		});
	});

	it("refuses a refusal the wire never names", async () => {
		expect(() =>
			parseSearchCsqlRuntimeWire({
				segments: {},
				choices: { "0": true },
				refusal: "blank-comparand",
			}),
		).toThrow(SearchCsqlRuntimeError);
	});

	it("folds today() to the viewer's own day", async () => {
		const { doc, moduleUuid } = withRule(
			gte(prop("member", "case_name"), today()),
			[],
		);
		const day = xpathToString(
			evaluate("today()", {
				contextPath: "",
				position: 1,
				getValue: () => undefined,
			}),
		);
		const { query } = await searched(doc, moduleUuid);
		holdsNoRuntimeLeaf(query);
		expect(JSON.stringify(query)).toContain(`"${day}"`);
	});
});

// A list item the device works out is held to the `list-item` obligation as
// the emitter wrote it: guarded by the choice that prints it and by its
// input's presence, and over the item's own value.
describe("a list item's obligation in Preview", () => {
	const listOf = (name: string) =>
		eq(prop("member", "case_name"), {
			kind: "value-list",
			items: [term(ref(name))],
		});
	const quoted = 'say "hi"';

	it("checks an editable Search configuration again after a prompt is removed", () => {
		const { doc, moduleUuid } = withRule(
			whenInput(ref("value"), listOf("value")),
			["value"],
		);
		const config = doc.modules[moduleUuid].caseListConfig;
		if (!config) throw new Error("Missing the list search.");
		const open = structuredClone(config);
		const checks = () =>
			previewSearchChecks(doc, moduleUuid, open, "member", undefined);
		expect(checks()?.runtimeRejections).toContainEqual(
			expect.objectContaining({ kind: "list-item" }),
		);
		// A bare answer is an invalid draft. Removing the prompts altogether
		// leaves a valid configuration with no query to inspect.
		const rule = open.searchInputs.find((input) => input.kind === "advanced");
		if (!rule) throw new Error("Missing the advanced prompt.");
		rule.predicate = listOf("value");
		expect(checks()).toBeNull();
		open.searchInputs = [];
		expect(checks()).toBeUndefined();
	});

	it("rejects nothing from a branch the device does not take", async () => {
		const { doc, moduleUuid } = withRule(
			ifExpr(
				eq(term(ref("mode")), term(literal("list"))),
				listOf("value"),
				eq(prop("member", "home_village"), term(literal("South"))),
			),
			["mode", "value"],
		);
		expect(
			(await searched(doc, moduleUuid, { mode: "other", value: quoted }))
				.rejected,
		).toBe(false);
		expect(
			(await searched(doc, moduleUuid, { mode: "list", value: quoted }))
				.rejected,
		).toBe(true);
	});

	it("rejects nothing while the input that gates the clause is unanswered", async () => {
		const { doc, moduleUuid } = withRule(
			whenInput(ref("gate"), listOf("value")),
			["gate", "value"],
		);
		expect((await searched(doc, moduleUuid, { value: quoted })).rejected).toBe(
			false,
		);
		expect(
			(await searched(doc, moduleUuid, { gate: "yes", value: quoted }))
				.rejected,
		).toBe(true);
	});

	it("judges one value holding the list's own separator whole", async () => {
		const { doc, moduleUuid } = withRule(listOf("value"), ["value"]);
		expect((await searched(doc, moduleUuid, { value: 'a","b' })).rejected).toBe(
			true,
		);
		expect((await searched(doc, moduleUuid, { value: "a, b" })).rejected).toBe(
			false,
		);
	});
});

describe("a piece only the XPath worker runs", () => {
	// A pattern the author wrote runs only in the XPath worker's Java engine:
	// Preview's synchronous evaluator hands it over, over the same instances.
	const patterned = () =>
		withRule(
			ifExpr(
				matchesPattern(term(ref("mode")), "[a-z]+"),
				eq(prop("member", "case_name"), term(literal("Ada"))),
				eq(prop("member", "home_village"), term(literal("South"))),
			),
			["mode"],
		);
	/** The worker's evaluation, as its runtime evaluates a request. */
	const worker: SearchCsqlDeviceEvaluator = (xpath) =>
		evaluateAsync(xpath.source, {
			contextPath: "",
			position: 1,
			getValue: () => undefined,
			resolveXPathInstance: (id) => xpath.instances.get(id),
			invokeGeneratedFunction: invokeGeneratedJavaRosaFunction,
		});

	it("is worked out in the worker, as the device works it out", async () => {
		const { doc, moduleUuid } = patterned();
		const taken = await searched(
			doc,
			moduleUuid,
			{ mode: "abc" },
			undefined,
			worker,
		);
		expect(taken).toMatchObject({
			unevaluated: false,
			query: eq(prop("member", "case_name"), term(literal("Ada"))),
		});
		expect(
			(await searched(doc, moduleUuid, { mode: "ABC" }, undefined, worker))
				.query,
		).toEqual(eq(prop("member", "home_village"), term(literal("South"))));
	});

	it("keeps a Java pattern in the worker even when its text matches generated XPath", async () => {
		// Java's $ matches before a final line separator. JavaScript's does not.
		for (const pattern of ["^ | $", term(ref("pattern"))]) {
			const { doc, moduleUuid } = withRule(
				ifExpr(
					matchesPattern(ref("mode"), pattern),
					eq(prop("member", "case_name"), literal("Ada")),
					eq(prop("member", "case_name"), literal("Bo")),
				),
				["mode", "pattern"],
			);
			const answers = { mode: "x \u2028", pattern: "^ | $" };
			expect((await searched(doc, moduleUuid, answers)).unevaluated).toBe(true);
			expect(
				await searched(doc, moduleUuid, answers, undefined, worker),
			).toMatchObject({
				query: eq(prop("member", "case_name"), literal("Ada")),
				unevaluated: false,
			});
		}
	});

	it("normalizes the answer before deciding whether to run an authored pattern", async () => {
		const normalized: Expression = {
			kind: "call",
			fn: "normalize-space",
			args: [term(ref("mode"))],
		};
		const { doc, moduleUuid } = withRule(
			ifExpr(
				{
					kind: "and",
					clauses: [
						eq(
							{ kind: "call", fn: "string-length", args: [normalized] },
							literal(2),
						),
						matchesPattern(ref("user"), "^A"),
					],
				},
				eq(prop("member", "home_village"), literal("North")),
				eq(prop("member", "home_village"), literal("South")),
			),
			["mode", "user"],
		);
		const answers = { mode: "x \u2028", user: "Ada" };
		expect((await searched(doc, moduleUuid, answers)).unevaluated).toBe(true);
		expect(
			(await searched(doc, moduleUuid, answers, undefined, worker)).query,
		).toEqual(eq(prop("member", "home_village"), term(literal("North"))));
	});

	it("can select a clause from an unanswered field", async () => {
		const { doc, moduleUuid } = withRule(
			ifExpr(
				matchesPattern(ref("mode"), "^$"),
				eq(prop("member", "case_name"), literal("Ada")),
				eq(prop("member", "case_name"), literal("Bo")),
			),
			["mode"],
		);
		expect(
			(await searched(doc, moduleUuid, {}, undefined, worker)).query,
		).toEqual(eq(prop("member", "case_name"), literal("Ada")));
	});

	it.each(["", "^a", "a".repeat(1001)])(
		"chooses a clause with the Java device pattern at index %#",
		async (pattern) => {
			const north = eq(prop("member", "case_name"), term(literal("Ada")));
			const south = eq(prop("member", "home_village"), term(literal("South")));
			const { doc, moduleUuid } = withRule(
				ifExpr(matchesPattern(term(ref("mode")), pattern), north, south),
				["mode"],
			);
			const query = await searched(
				doc,
				moduleUuid,
				{ mode: "bea" },
				undefined,
				worker,
			);
			expect(query).toMatchObject({
				unevaluated: false,
				query: pattern === "" ? north : south,
			});
		},
	);

	it("folds a pattern from an answer before the store sees the Search condition", async () => {
		const { doc, moduleUuid } = withRule(
			ifExpr(
				matchesPattern(sessionContext("username"), term(ref("mode"))),
				eq(prop("member", "case_name"), term(literal("Ada"))),
				eq(prop("member", "home_village"), term(literal("South"))),
			),
			["mode"],
		);
		const caseListConfig = doc.modules[moduleUuid]?.caseListConfig;
		if (caseListConfig === undefined) throw new Error("No case list.");
		const read = (wire: SearchCsqlRuntimeWire | undefined) =>
			searchCsqlForRead({
				keyed: false,
				doc,
				moduleUuid,
				caseListConfig,
				wire,
			});
		expect(read(undefined).unfoldedDeviceRead).toBe(true);
		expect(read({ segments: {}, choices: {} }).unfoldedDeviceRead).toBe(true);
		const wire = await evaluateSearchCsqlRuntime(
			{
				doc,
				moduleUuid,
				caseListConfig,
				answers: new Map([["mode", "da"]]),
				session: { ...SESSION, context: { username: "Ada" } },
				caseDatabase: device,
			},
			worker,
		);
		expect(read(wire)).toMatchObject({
			unfoldedDeviceRead: false,
			query: eq(prop("member", "case_name"), term(literal("Ada"))),
		});
	});

	it("sends no further piece to the worker once superseded, and never a cancel", async () => {
		const { doc, moduleUuid } = patterned();
		const caseListConfig = doc.modules[moduleUuid]?.caseListConfig;
		if (caseListConfig === undefined) throw new Error("No case list.");
		const superseded = new AbortController();
		let requests = 0;
		const once: SearchCsqlDeviceEvaluator = (...args) => {
			requests += 1;
			// The worker is asked for the piece alone: no signal to cancel it.
			expect(args).toHaveLength(1);
			superseded.abort();
			return worker(...args);
		};
		await evaluateSearchCsqlRuntime(
			{
				doc,
				moduleUuid,
				caseListConfig,
				answers: new Map([["mode", "abc"]]),
				session: SESSION,
				caseDatabase: device,
			},
			once,
			superseded.signal,
		);
		expect(requests).toBe(1);
	});

	it("asks the worker for each piece, never the whole row again", async () => {
		const { doc, moduleUuid } = patterned();
		const asked: string[] = [];
		const counting: SearchCsqlDeviceEvaluator = (xpath) => {
			asked.push(xpath.source);
			return worker(xpath);
		};
		await searched(doc, moduleUuid, { mode: "abc" }, undefined, counting);
		expect(asked).toHaveLength(1);
		expect(asked[0]).toContain("regex(");
	});

	it("sends the worker one piece at a time, each answered before the next", async () => {
		// Two rows, each choosing by a pattern. The worker's watchdog starts
		// when a request is sent, so a piece waiting behind another would
		// spend its budget queued: the second goes only once the first is in.
		const ruled = withRule(
			ifExpr(
				matchesPattern(term(ref("mode")), "[a-z]+"),
				eq(prop("member", "case_name"), term(literal("Ada"))),
				eq(prop("member", "home_village"), term(literal("South"))),
			),
			["mode"],
		);
		const { moduleUuid } = ruled;
		const doc = editDoc(ruled.doc, (doc) => {
			const caseListConfig = doc.modules[moduleUuid]?.caseListConfig;
			if (caseListConfig === undefined) throw new Error("No case list.");
			caseListConfig.filter = ifExpr(
				matchesPattern(term(ref("mode")), "[0-9]+"),
				eq(prop("member", "case_name"), term(literal("Bo"))),
				eq(prop("member", "home_village"), term(literal("North"))),
			);
		});
		let inFlight = 0;
		let mostInFlight = 0;
		let asked = 0;
		const timed: SearchCsqlDeviceEvaluator = async (xpath) => {
			asked += 1;
			inFlight += 1;
			mostInFlight = Math.max(mostInFlight, inFlight);
			try {
				await Promise.resolve();
				return await worker(xpath);
			} finally {
				inFlight -= 1;
			}
		};
		const { query, unevaluated } = await searched(
			doc,
			moduleUuid,
			{ mode: "abc" },
			undefined,
			timed,
		);
		expect(asked).toBe(2);
		expect(mostInFlight).toBe(1);
		expect(unevaluated).toBe(false);
		expect(JSON.stringify(query)).toContain('"Ada"');
		expect(JSON.stringify(query)).toContain('"North"');
	});

	it("works out only the branch the device takes", async () => {
		// The pattern sits in the branch taken only for "by-pattern": for any
		// other mode it never reaches the worker, and the other branch is
		// worked out whole.
		const { doc, moduleUuid } = withRule(
			ifExpr(
				eq(term(ref("mode")), term(literal("by-pattern"))),
				ifExpr(
					matchesPattern(term(ref("mode")), "[a-z]+"),
					eq(prop("member", "case_name"), term(literal("Ada"))),
					eq(prop("member", "case_name"), term(literal("Bo"))),
				),
				eq(prop("member", "home_village"), term(literal("South"))),
			),
			["mode"],
		);
		const asked: string[] = [];
		const counting: SearchCsqlDeviceEvaluator = (xpath) => {
			asked.push(xpath.source);
			return worker(xpath);
		};
		expect(
			await searched(doc, moduleUuid, { mode: "other" }, undefined, counting),
		).toMatchObject({
			unevaluated: false,
			query: eq(prop("member", "home_village"), term(literal("South"))),
		});
		expect(asked).toEqual([]);
		expect(
			(await searched(doc, moduleUuid, { mode: "by-pattern" })).unevaluated,
		).toBe(true);
		expect(
			(
				await searched(
					doc,
					moduleUuid,
					{ mode: "by-pattern" },
					undefined,
					counting,
				)
			).unevaluated,
		).toBe(false);
		expect(asked).toHaveLength(1);
	});

	it("asks again when another screen took the worker, and never past a timeout", async () => {
		const failing = (code: "stale" | "timeout") =>
			new PreviewXPathRuntimeError({
				code,
				operation: "evaluate",
				entryKey: "search:other",
				revision: 0,
				profile: "search",
			});
		const answering = (codes: ("stale" | "timeout")[]) => {
			let sends = 0;
			const evaluate: SearchCsqlDeviceEvaluator = async () => {
				const code = codes[sends];
				sends += 1;
				if (code !== undefined) throw failing(code);
				return true;
			};
			return { evaluate, sends: () => sends };
		};
		const xpath = { source: "true()", instances: new Map() };
		const superseded = answering(["stale", "stale"]);
		await expect(
			resendingWhenSuperseded(superseded.evaluate)(xpath),
		).resolves.toBe(true);
		expect(superseded.sends()).toBe(3);
		const timedOut = answering(["timeout"]);
		await expect(
			resendingWhenSuperseded(timedOut.evaluate)(xpath),
		).rejects.toThrow(PreviewXPathRuntimeError);
		expect(timedOut.sends()).toBe(1);
		const always = answering(["stale", "stale", "stale", "stale"]);
		await expect(
			resendingWhenSuperseded(always.evaluate)(xpath),
		).rejects.toThrow(PreviewXPathRuntimeError);
		expect(always.sends()).toBe(3);
	});

	it("marks the search Preview can't work out where the worker can't either", async () => {
		const { doc, moduleUuid } = patterned();
		const refusing: SearchCsqlDeviceEvaluator = () =>
			Promise.reject(new Error("The worker can't run this."));
		expect(
			(await searched(doc, moduleUuid, { mode: "abc" }, undefined, refusing))
				.unevaluated,
		).toBe(true);
		expect((await searched(doc, moduleUuid, { mode: "abc" })).unevaluated).toBe(
			true,
		);
	});

	it("preserves a missing assignment before and after a worker pattern in Results", async () => {
		const engine = new EngineController(
			undefined,
			new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
		);
		const pattern = matchesPattern(sessionContext("username"), "^A");
		const assigned = eq(sessionUser("commcare_location_id"), literal("north"));
		const north = eq(prop("member", "case_name"), term(literal("Ada")));
		const south = eq(prop("member", "home_village"), term(literal("South")));
		const run = async (
			condition: Expression,
			username: string,
			user: Record<string, string> = {},
		) => {
			const { doc, moduleUuid } = withRule(ifExpr(condition, north, south), []);
			const caseListConfig = doc.modules[moduleUuid]?.caseListConfig;
			if (caseListConfig === undefined) throw new Error("No case list.");
			const wire = await evaluateSearchCsqlRuntime(
				{
					doc,
					moduleUuid,
					caseListConfig,
					answers: new Map(),
					session: { ...SESSION, context: { username }, user },
					caseDatabase: device,
				},
				(xpath) => engine.evaluateSearchScreenXPath(moduleUuid, xpath),
			);
			if (!wire) throw new Error("No Search condition.");
			if (wire.unevaluated) return wire.dataRefusal;
			return foldSearchCsql(doc, moduleUuid, caseListConfig, wire).query;
		};
		try {
			const missing = { instanceId: "commcaresession" };
			expect(await run(and(assigned, pattern), "A")).toEqual(missing);
			expect(await run(and(pattern, assigned), "A")).toEqual(missing);
			expect(await run(and(pattern, assigned), "B")).toEqual(south);
			expect(
				await run(and(pattern, assigned), "A", {
					commcare_location_id: "north",
				}),
			).toEqual(north);
		} finally {
			engine.dispose();
		}
	});

	it("names the session as the data a worker assigned nowhere lacks, where a value reads a place key", async () => {
		const { doc, moduleUuid } = withRule(
			eq(
				prop("member", "case_name"),
				term(sessionUser("commcare_location_id")),
			),
			[],
		);
		const caseListConfig = doc.modules[moduleUuid]?.caseListConfig;
		if (caseListConfig === undefined) throw new Error("No case list.");
		const evaluated = (session: PreviewSearchSessionValues) =>
			evaluateSearchCsqlRuntime({
				doc,
				moduleUuid,
				caseListConfig,
				answers: new Map(),
				session,
				sessionData: caseListStepSession(doc, moduleUuid, {
					menuSelections: choosingNorth,
					caseDatabase: device,
					session,
				}).data,
				caseDatabase: device,
			});
		expect((await evaluated(SESSION))?.dataRefusal).toEqual({
			instanceId: "commcaresession",
		});
		const placed = await evaluated({
			...SESSION,
			user: { commcare_location_id: "place-north" },
		});
		expect(placed?.dataRefusal).toBeUndefined();
		expect(Object.values(placed?.segments ?? {})).toContain("place-north");
	});

	it("keeps the mark across the wire and refuses any other value of it", async () => {
		const wire = { segments: {}, choices: {}, unevaluated: true };
		expect(parseSearchCsqlRuntimeWire(wire)).toEqual(wire);
		expect(() =>
			parseSearchCsqlRuntimeWire({ ...wire, unevaluated: false }),
		).toThrow(SearchCsqlRuntimeError);
		// A refusal of data the device lacks crosses as the instance it missed.
		const refused = {
			segments: {},
			choices: {},
			unevaluated: true,
			dataRefusal: { instanceId: "commcaresession" },
		};
		expect(parseSearchCsqlRuntimeWire(refused)).toEqual(refused);
		for (const dataRefusal of [
			"commcaresession",
			{},
			{ instanceId: 1 },
			{ instanceId: "commcaresession", extra: true },
		])
			expect(() =>
				parseSearchCsqlRuntimeWire({ ...refused, dataRefusal }),
			).toThrow(SearchCsqlRuntimeError);
	});
});

describe("a lookup value in a search, on both sides", () => {
	it("keeps the quoted spelling of a numeric lookup value in a Search comparison", async () => {
		const tableId = lookupTableIdSchema.parse(
			"018f0000-0000-7000-8000-000000000201",
		);
		const code = lookupColumnIdSchema.parse(
			"018f0000-0000-7000-8000-000000000202",
		);
		const rank = lookupColumnIdSchema.parse(
			"018f0000-0000-7000-8000-000000000203",
		);
		const lookup = previewLookupData({
			projectRevision: "1",
			definitions: [
				{
					id: tableId,
					name: "Ranks",
					tag: "ranks",
					definitionRevision: parseLookupRevision("1"),
					columns: [
						{ id: code, wireName: "code", label: "Code", dataType: "text" },
						{ id: rank, wireName: "rank", label: "Rank", dataType: "int" },
					],
				},
			],
			rowsByTable: new Map([
				[
					tableId,
					[
						{
							id: lookupRowIdSchema.parse(
								"018f0000-0000-7000-8000-000000000211",
							),
							values: { [code]: "a", [rank]: 7 },
							occurrences: { [rank]: [{ text: "007", properties: {} }] },
						},
					],
				],
			]),
		});
		const match = (value: Expression) =>
			and(
				eq(prop("member", "case_name"), value),
				eq(prop("member", "home_village"), value),
			);
		const { doc, moduleUuid } = withRule(
			match(
				tableLookup(
					tableId,
					rank,
					eq(tableColumn(tableId, code), literal("a")),
				),
			),
			[],
		);
		let reads = 0;
		const { query } = await searched(
			doc,
			moduleUuid,
			{},
			{
				...lookup,
				get rowsByTable() {
					reads++;
					return lookup.rowsByTable;
				},
			},
		);
		holdsNoRuntimeLeaf(query);
		expect(query).toEqual(match(term(literal("007"))));
		expect(reads).toBe(1);
	});
});

describe("the search rows a Results read compiles", () => {
	// The households' villages as the device's cases hold them: a projection
	// only the device can work out.
	const deviceVillages: Expression = {
		kind: "project",
		of: { kind: "cases", source: "casedb", where: [] },
		value: { kind: "prop", caseType: "household", property: "village" },
	};
	const ruleOverDevice = () =>
		withRule(
			eq(prop("member", "home_village"), {
				kind: "value-list",
				items: [deviceVillages],
			}),
			[],
		);
	const read = (
		keyed: boolean,
		wire: SearchCsqlRuntimeWire | undefined,
		{ doc, moduleUuid }: { doc: BlueprintDoc; moduleUuid: Uuid },
	) => {
		const caseListConfig = doc.modules[moduleUuid]?.caseListConfig;
		if (caseListConfig === undefined) throw new Error("No case list.");
		return searchCsqlForRead({ keyed, doc, moduleUuid, caseListConfig, wire });
	};

	it("applies no row to the case the no-matches form registered", async () => {
		const search = ruleOverDevice();
		expect(read(true, undefined, search)).toEqual({
			query: { kind: "match-all" },
			authored: undefined,
			readsAnswers: false,
			unfoldedDeviceRead: false,
		});
	});

	it("marks a device read no value reached, and not one the browser folded", async () => {
		const search = ruleOverDevice();
		expect(read(false, undefined, search)?.unfoldedDeviceRead).toBe(true);
		const caseListConfig =
			search.doc.modules[search.moduleUuid]?.caseListConfig;
		if (caseListConfig === undefined) throw new Error("No case list.");
		const wire = await evaluateSearchCsqlRuntime({
			doc: search.doc,
			moduleUuid: search.moduleUuid,
			caseListConfig,
			answers: new Map(),
			session: SESSION,
			caseDatabase: device,
		});
		expect(read(false, wire, search)?.unfoldedDeviceRead).toBe(false);
	});

	it("leaves a chosen case's property to the store, which reads its row", async () => {
		const search = withRule(
			eq(
				prop("member", "home_village"),
				chosenCaseProperty(households, "household", "village"),
			),
			[],
		);
		expect(read(false, undefined, search)?.unfoldedDeviceRead).toBe(false);
	});
});

describe("a form's display condition after a parent menu's choice", () => {
	it("reads the case chosen in the parent menu from the menu's session", async () => {
		const built = chosenCase.doc();
		const members = moduleNamed(built, "Members by village");
		const formUuid = built.formOrder[members]?.[0];
		if (formUuid === undefined) throw new Error("No member form.");
		const doc = editDoc(built, (doc) => {
			const form = doc.forms[formUuid];
			if (form === undefined) throw new Error("No member form.");
			form.displayCondition = eq(
				chosenCaseProperty(households, "household", "village"),
				term(literal("North")),
			);
		});
		const form = doc.forms[formUuid];
		const visibility = (village: string) =>
			formDisplayVisibility({
				condition: form.displayCondition,
				session: SESSION,
				types: previewExpressionContext(doc, {
					entity: "form",
					uuid: formUuid,
					slot: "form_display_condition",
				}),
				selectedCase: navigationSelectedCase(
					doc,
					members,
					formUuid,
					"csql-member-north-north",
					caseListStepSession(doc, members, {
						menuSelections: choosingNorth,
						caseDatabase: device,
						session: SESSION,
					}).data,
				),
				deviceCases: {
					snapshot: {
						rows: [row(NORTH, "household", { village })],
						indices: [],
					},
					caseTypes: doc.caseTypes ?? [],
				},
				lookup: { kind: "idle" },
			});
		expect(visibility("North")).toBe("shown");
		expect(visibility("South")).toBe("hidden");
	});
});
