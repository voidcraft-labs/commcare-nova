import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import { DESTINATIONS_LOOKUP } from "@/lib/__tests__/lookupFixtures";
import type { CaseRow } from "@/lib/case-store";
import {
	promptLookupContext,
	promptLookupRows,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import type { SearchInputDef } from "@/lib/domain";
import { hiddenSearchInputDef, simpleSearchInputDef } from "@/lib/domain";
import {
	arith,
	concat,
	count,
	dateAdd,
	double,
	eq,
	gt,
	ifExpr,
	input,
	isBlank,
	literal,
	matchesPattern,
	prop,
	sessionContext,
	sessionUser,
	term,
	today,
} from "@/lib/domain/expression";
import { slotContext } from "@/lib/domain/expression/context";
import type { Expression } from "@/lib/domain/expression/types";
import { lookupTableIdSchema } from "@/lib/domain/lookupIds";
import {
	androidDevice,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { createInProcessXPathWorkerFactory } from "@/lib/preview/xpath/inProcessWorkerClient";
import { XPathInvalidPathError } from "@/lib/preview/xpath/runtimeValues";
import { XPathRuntime } from "@/lib/preview/xpath/workerClient";
import type { PreviewSearchSessionValues } from "../identity";
import { previewAsMe, previewSessionValues } from "../identity";
import { previewLookupData } from "../lookupEvaluation";
import type { SearchInputValues } from "../runtimeBindings";
import {
	emitPreviewSearchPredicate,
	evaluatePreviewSearchExpression as evaluateExpression,
	evaluatePreviewSearchPredicate as evaluatePredicate,
	parseExcludedOwnerIds,
	resolveSearchInputDefaults as resolveDefaults,
	resolveSearchHiddenValues,
	searchScreenInstances,
	searchScreenWorkerInstances,
	sessionInstancePathValue,
} from "../searchExpressionEvaluation";
import { caseDatabaseRequirements } from "../useCaseDatabaseSnapshot";

function searchEnvironment(
	inputs: readonly SearchInputDef[],
	expression?: Expression,
	condition?: Expression,
) {
	const moduleUuid = testUuid("search-runtime-module");
	const doc = buildDoc({
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				uuid: moduleUuid,
				name: "Patients",
				caseType: "patient",
				caseListConfig: { ...caseListConfig([]), searchInputs: [...inputs] },
				caseSearchConfig: {
					...(expression === undefined ? {} : { excludedOwnerIds: expression }),
					...(condition === undefined
						? {}
						: { searchButtonDisplayCondition: condition }),
				},
			},
		],
	});
	return { doc, moduleUuid };
}
function evaluatePreviewSearchExpression(
	expression: Expression,
	session: PreviewSearchSessionValues,
	values: SearchInputValues = new Map(),
	inputs: readonly SearchInputDef[] = [],
) {
	const environment = searchEnvironment(inputs, expression);
	const types = slotContext(
		environment.doc,
		{
			entity: "module",
			uuid: environment.moduleUuid,
			slot: "excluded_owner_ids",
		},
		new Map(),
	);
	if (types === undefined)
		throw new Error("The search fixture has no scalar context.");
	return evaluateExpression(expression, types, session, values, inputs);
}
function evaluatePreviewSearchPredicate(
	expression: Expression,
	inputs: readonly SearchInputDef[],
	session: PreviewSearchSessionValues,
	values: SearchInputValues = new Map(),
) {
	const environment = searchEnvironment(inputs, undefined, expression);
	// A prompt's own condition reads its siblings' answers; the Search
	// button's reads the session alone.
	const prompt = inputs[0];
	const types = slotContext(
		environment.doc,
		prompt === undefined
			? {
					entity: "module",
					uuid: environment.moduleUuid,
					slot: "search_button_display_condition",
				}
			: {
					entity: "module",
					uuid: environment.moduleUuid,
					slot: "search_input_required_when",
					member: { searchInputUuid: prompt.uuid },
				},
		new Map(),
	);
	if (types === undefined)
		throw new Error("The search fixture has no predicate context.");
	return evaluatePredicate(
		expression,
		types,
		environment,
		inputs,
		session,
		values,
	);
}
it("resolves Search starting and hidden values from the restored group fixture", () => {
	const start = count({ kind: "worker-groups", rootOnly: true, where: [] });
	const hidden = count({ kind: "worker-groups", where: [] });
	const inputs: SearchInputDef[] = [
		simpleSearchInputDef(
			testUuid("group-fixture-start"),
			"fixture_present",
			"Fixture",
			"text",
			"case_name",
			{ default: start },
		),
		{
			kind: "hidden",
			uuid: testUuid("group-fixture-hidden"),
			name: "group_count",
			label: "Group count",
			value: hidden,
		},
	];
	const environment = searchEnvironment(inputs);
	expect(caseDatabaseRequirements(environment.doc).required).toBe(true);
	const worker = {
		...environment,
		caseDatabase: {
			rows: [],
			indices: [],
			workerGroups: [
				{ id: "north", name: "North", details: [] },
				{ id: "west", name: "West", details: [] },
			],
		},
	};
	expect(resolveDefaults(inputs, SESSION, worker).get("fixture_present")).toBe(
		"1",
	);
	expect(
		resolveSearchHiddenValues(inputs, SESSION, worker).get("group_count"),
	).toBe("2");
	expect(
		resolveSearchHiddenValues(inputs, SESSION, {
			...worker,
			caseDatabase: { ...worker.caseDatabase, workerGroups: [] },
		}).get("group_count"),
	).toBe("0");
});

it("evaluates a Search button against the device cases before the worker types", () => {
	const type = eq(
		{ kind: "case-row-type" },
		{ kind: "case-type", caseType: "patient" },
	);
	const condition = gt(
		count({ kind: "cases", source: "casedb", where: [type] }),
		literal(1),
	);
	const environment = searchEnvironment([], undefined, condition);
	expect(caseDatabaseRequirements(environment.doc).required).toBe(true);
	const ctx = slotContext(
		environment.doc,
		{
			entity: "module",
			uuid: environment.moduleUuid,
			slot: "search_button_display_condition",
		},
		new Map(),
	);
	if (ctx === undefined)
		throw new Error("The Search button has no evaluation context.");
	const row = (case_id: string, case_type: string): CaseRow =>
		({
			app_id: "search-count",
			case_id,
			case_type,
			status: "open",
			owner_id: "worker-42",
			case_name: case_id,
			external_id: null,
			opened_on: null,
			closed_on: null,
			modified_on: null,
			parent_case_id: null,
			properties: {},
		}) as CaseRow;
	const otherType = row("different", "visit");
	const patient = row("first", "patient");
	const actionVisible = (rows: CaseRow[]) =>
		evaluatePredicate(
			condition,
			ctx,
			{ ...environment, caseDatabase: { rows, indices: [] } },
			[],
			SESSION,
			new Map(),
		);
	expect(actionVisible([patient, otherType])).toBe(false);
	expect(actionVisible([patient, otherType, row("second", "patient")])).toBe(
		true,
	);
});

it("sets visible and hidden Search defaults from the current worker's first restored case", () => {
	const value = {
		kind: "project",
		of: { kind: "cases", source: "casedb", where: [], first: true },
		value: { kind: "restored-property", name: "case_name" },
	} as const satisfies Expression;
	const prompts: SearchInputDef[] = [
		simpleSearchInputDef(
			testUuid("search-restored-default"),
			"visible",
			"Visible",
			"text",
			"case_name",
			{ default: value },
		),
		{
			kind: "hidden",
			uuid: testUuid("search-restored-hidden"),
			name: "hidden",
			label: "Hidden",
			value,
		},
	];
	const environment = searchEnvironment(prompts);
	const first = {
		case_id: "case-01",
		app_id: "search-defaults",
		case_type: "patient",
		status: "open",
		owner_id: "worker-42",
		case_name: "Amina",
		external_id: null,
		opened_on: null,
		closed_on: null,
		modified_on: null,
		parent_case_id: null,
		properties: {},
	} as CaseRow;
	const second = { ...first, case_id: "case-02", case_name: "Zuri" };
	const restore = (rows: readonly CaseRow[]) => ({
		...environment,
		caseDatabase: { rows, indices: [] },
	});
	for (const [rows, expected] of [
		[[first, second], "Amina"],
		[[second, first], "Zuri"],
		[[], ""],
	] as const) {
		const input = restore(rows);
		expect(resolveDefaults(prompts, SESSION, input).get("visible")).toBe(
			expected,
		);
		expect(
			resolveSearchHiddenValues(prompts, SESSION, input).get("hidden"),
		).toBe(expected);
	}
});

function resolveSearchInputDefaults(
	inputs: readonly SearchInputDef[],
	session: PreviewSearchSessionValues,
) {
	return resolveDefaults(inputs, session, searchEnvironment(inputs));
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-05-06T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

const WORKER = previewAsMe({
	id: "worker-42",
	name: "Amina Diallo",
	email: "amina@example.org",
});
const SESSION = previewSessionValues(WORKER, webAppsDevice());

describe("preview case-search expression evaluation", () => {
	it("reads a requested earlier Search only once per choice pass", () => {
		const parent = testUuid("district-search");
		const other = testUuid("visit-search");
		const suppliers = new Map([
			[parent, "districts"],
			[other, "visits"],
		]);
		const id = "search-input:results:districts";
		const needed = new Set([id]);
		let reads = 0;
		const earlierSearchAnswers = new Map([
			[
				parent,
				{
					get area() {
						reads++;
						return "north";
					},
				},
			],
			[
				other,
				{
					get area(): string {
						throw new Error("Unexpected visit lookup");
					},
				},
			],
		]);
		const environment = { ...searchEnvironment([]), earlierSearchAnswers };
		const choices = searchScreenInstances(SESSION, environment);
		const first = choices(new Map(), needed, undefined, suppliers).get(id);
		expect(first).toBeDefined();
		expect(
			choices(new Map([["clinic", "A"]]), needed, undefined, suppliers).get(id),
		).toBe(first);
		expect(reads).toBe(1);
		const again = searchScreenInstances(SESSION, environment);
		expect(again(new Map(), needed, undefined, suppliers).get(id)).not.toBe(
			first,
		);
		expect(reads).toBe(2);
		const android = searchScreenInstances(
			previewSessionValues(WORKER, androidDevice()),
			environment,
		);
		expect(android(new Map(), needed, undefined, suppliers).has(id)).toBe(
			false,
		);
		expect(reads).toBe(2);
	});

	it("scans the lookup catalog a bounded number of times for distinct starting tables", () => {
		function visits(size: number) {
			const definitions = Array.from({ length: size }, (_, index) => ({
				...DESTINATIONS_LOOKUP.definition,
				id: lookupTableIdSchema.parse(
					`01912d68-783e-7000-8000-${String(index).padStart(12, "0")}`,
				),
				tag: `destinations_${index}`,
			}));
			const inputs = definitions.map((table, index) =>
				simpleSearchInputDef(
					testUuid(`count-destinations-${index}`),
					`count_${index}`,
					`Destinations ${index}`,
					"text",
					"case_name",
					{
						default: count({
							kind: "table-rows",
							tableId: table.id,
							where: [],
						}),
					},
				),
			);
			const snapshot = previewLookupData({
				projectRevision: "1",
				definitions,
				rowsByTable: new Map(definitions.map(({ id }) => [id, []] as const)),
			});
			// Row fetches alone cannot distinguish an indexed lookup from
			// scanning every table to find the requested one.
			let inspected = 0;
			const tables = new Proxy(snapshot.naming.tables, {
				get(target, key, receiver) {
					if (typeof key === "string" && /^\d+$/.test(key)) inspected++;
					return Reflect.get(target, key, receiver);
				},
			});
			const lookup = { ...snapshot, naming: { ...snapshot.naming, tables } };
			const values = resolveDefaults(inputs, SESSION, {
				...searchEnvironment(inputs),
				lookup,
			});
			expect([...values.values()]).toEqual(Array(size).fill("0"));
			return inspected;
		}
		expect(visits(32)).toBeLessThanOrEqual(4 * visits(8));
	});

	it.each([8, 64])(
		"reads only Regions once per pass for %i hidden starting values",
		(size) => {
			if (promptLookupContext.kind !== "available")
				throw new Error("The prompt fixture holds its lookup tables.");
			const { definitions, projectRevision } = promptLookupContext;
			const tableId = definitions[0].id;
			const total = count({ kind: "table-rows", tableId, where: [] });
			const hidden = Array.from({ length: size }, (_, index) =>
				hiddenSearchInputDef(
					testUuid(`region-count-${index}`),
					`count_${index}`,
					`Regions ${index}`,
					total,
				),
			);
			const visible = simpleSearchInputDef(
				testUuid("visible-region-count"),
				"regions",
				"Regions",
				"text",
				"case_name",
				{ default: total },
			);
			const inputs = [visible, ...hidden];
			const lookup = previewLookupData({
				projectRevision,
				definitions: [...definitions, DESTINATIONS_LOOKUP.definition],
				rowsByTable: new Map(promptLookupRows).set(
					DESTINATIONS_LOOKUP.tableId,
					[],
				),
			});
			const environment = { ...searchEnvironment(inputs), lookup };
			const rows = vi.spyOn(lookup.rowsByTable, "get");
			try {
				const values = resolveSearchHiddenValues(inputs, SESSION, environment);
				expect([...values.values()]).toEqual(Array(size).fill("3"));
				expect(rows.mock.calls).toEqual([[tableId]]);

				// On Android the hidden prompts are editable. They start
				// alongside the visible prompt and share its rows.
				const android = previewSessionValues(WORKER, androidDevice());
				const defaults = resolveDefaults(inputs, android, environment);
				expect([...defaults.values()]).toEqual(Array(size + 1).fill("3"));
				expect(rows.mock.calls).toEqual([[tableId], [tableId]]);
			} finally {
				rows.mockRestore();
			}
		},
	);

	it("sends a seeded answer to the pattern worker without the table that supplied it", async () => {
		if (promptLookupContext.kind !== "available")
			throw new Error("The prompt fixture holds its lookup tables.");
		const { definitions, projectRevision } = promptLookupContext;
		const tableId = definitions[0].id;
		const hidden = hiddenSearchInputDef(
			testUuid("region-count"),
			"region_count",
			"Regions",
			count({ kind: "table-rows", tableId, where: [] }),
		);
		const when = matchesPattern(input(hidden.uuid), "^3$");
		const prompt = simpleSearchInputDef(
			testUuid("region-query"),
			"patient",
			"Name",
			"text",
			"case_name",
			{ required: { when } },
		);
		const inputs = [hidden, prompt];
		const environment = searchEnvironment(inputs);
		const types = slotContext(environment.doc, {
			entity: "module",
			uuid: environment.moduleUuid,
			slot: "search_input_required_when",
			member: { searchInputUuid: prompt.uuid },
		});
		if (!types) throw new Error("Missing the name prompt.");
		const runtime = new XPathRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		try {
			// Three regions supply the count. Without the rows the hidden
			// answer stays absent. Only the answer crosses either way.
			for (const available of [true, false]) {
				const lookup = previewLookupData({
					projectRevision,
					definitions,
					rowsByTable: available ? promptLookupRows : new Map(),
				});
				const xpath = emitPreviewSearchPredicate(
					when,
					types,
					{ ...environment, lookup },
					inputs,
					SESSION,
				);
				const instances = searchScreenWorkerInstances(xpath);
				const sent = instances.secondary?.map(({ id }) => id);
				const [table] = lookup.naming.tables;
				expect(sent).not.toContain(table.fixtureId);
				expect(sent).not.toContain(table.xformInstanceId);
				const result = await runtime.request({
					entryKey: `search:${environment.moduleUuid}`,
					revision: 0,
					profile: "search",
					source: xpath.source,
					instances,
					dayNumberEpoch: "utc",
				});
				expect(result).toMatchObject({ ok: true, value: available });
			}
		} finally {
			runtime.dispose();
		}
	});

	it("evaluates explicit quotient separately from real division of a numeric prompt", () => {
		for (const value of [10, -10]) {
			expect(
				evaluatePreviewSearchExpression(
					arith("quotient", term(literal(value)), term(literal(3))),
					SESSION,
				),
			).toBe(String(value > 0 ? 3 : -3));
			const inputDef = simpleSearchInputDef(
				testUuid("numeric-prompt"),
				"amount",
				"Amount",
				"text",
				"amount",
			);
			const expression = arith(
				"div",
				double(term(input(inputDef.uuid))),
				term(literal(3)),
			);
			expect(
				evaluatePreviewSearchExpression(
					expression,
					SESSION,
					new Map([["amount", String(value)]]),
					[inputDef],
				),
			).toBe(String(value / 3));
		}
	});
	it("evaluates literals, date functions, and session-backed terms", () => {
		expect(
			evaluatePreviewSearchExpression(term(literal("north")), SESSION),
		).toBe("north");
		expect(evaluatePreviewSearchExpression(today(), SESSION)).toBe(
			"2026-05-06",
		);
		expect(
			evaluatePreviewSearchExpression(term(sessionContext("userid")), SESSION),
		).toBe("worker-42");
		// `session/user/data` carries CommCare's `commcare_`-prefixed framework
		// keys, not the usercase's unprefixed ones — the two projections are
		// separate, and a device holds no node for an unprefixed name, so Core
		// refuses its read (`XPathNodeset.unpack`) rather than reading a blank.
		expect(
			evaluatePreviewSearchExpression(
				term(sessionUser("commcare_first_name")),
				SESSION,
			),
		).toBe("Amina");
		expect(() =>
			evaluatePreviewSearchExpression(term(sessionUser("first_name")), SESSION),
		).toThrow(XPathInvalidPathError);
	});

	it("orders a worker name numerically when evaluating the shared owner rule", () => {
		const worker = term(sessionContext("username"));
		const owners = (name: string, threshold: string) =>
			parseExcludedOwnerIds(
				evaluatePreviewSearchExpression(
					ifExpr(
						gt(worker, term(literal(threshold))),
						term(literal("owner-a")),
						term(literal("owner-b")),
					),
					{ ...SESSION, context: { ...SESSION.context, username: name } },
				),
			);
		expect(owners("zulu", "m")).toEqual(["owner-b"]);
		expect(owners("12", "2")).toEqual(["owner-a"]);
	});

	it("binds submitted search inputs before evaluating a dependent expression", () => {
		const clinicInput = simpleSearchInputDef(
			testUuid("clinic"),
			"clinic",
			"Clinic",
			"text",
			"clinic",
		);
		const values: SearchInputValues = new Map([["clinic", "Kolda"]]);
		expect(
			evaluatePreviewSearchExpression(
				concat(term(literal("owner-")), term(input(clinicInput.uuid))),
				SESSION,
				values,
				[clinicInput],
			),
		).toBe("owner-Kolda");
	});

	it("does not resolve session user data through an inherited prototype key", () => {
		const user = Object.create({ constructor: "poison" }) as Record<
			string,
			string
		>;
		expect(
			sessionInstancePathValue("/session/user/data/constructor", {
				context: {},
				user,
				userPropertySlugs: {},
			}),
		).toBeUndefined();
	});

	it("keeps a date widget typed while evaluating dependent date arithmetic", () => {
		const visitDay = simpleSearchInputDef(
			testUuid("00000000-0000-4000-8000-000000000104"),
			"visit_day",
			"Visit day",
			"date",
			"visit_day",
		);
		expect(
			evaluatePreviewSearchExpression(
				dateAdd(term(input(visitDay.uuid)), "days", term(literal(1))),
				SESSION,
				new Map([["visit_day", "2026-07-17"]]),
				[visitDay],
			),
		).toBe("2026-07-18");
	});

	it("evaluates search predicates against live inputs, session values, and an empty preselection case context", () => {
		const clinicInput = simpleSearchInputDef(
			testUuid("00000000-0000-4000-8000-000000000103"),
			"clinic",
			"Clinic",
			"text",
			"clinic",
		);
		const values: SearchInputValues = new Map([["clinic", "Kolda"]]);

		expect(
			evaluatePreviewSearchPredicate(
				eq(input(clinicInput.uuid), literal("Kolda")),
				[clinicInput],
				SESSION,
				values,
			),
		).toBe(true);
		expect(
			evaluatePreviewSearchPredicate(
				eq(sessionContext("userid"), literal("worker-42")),
				[clinicInput],
				SESSION,
				values,
			),
		).toBe(true);
		expect(
			evaluatePreviewSearchPredicate(
				eq(prop("patient", "case_name"), literal("Alice")),
				[clinicInput],
				SESSION,
				values,
			),
		).toBe(false);
	});

	it("reads the draft through the search-input instance, never from the text", () => {
		const clinicInput = simpleSearchInputDef(
			testUuid("00000000-0000-4000-8000-000000000105"),
			"clinic",
			"Clinic",
			"text",
			"clinic",
		);
		const environment = searchEnvironment([clinicInput]);
		const types = slotContext(
			environment.doc,
			{
				entity: "module",
				uuid: environment.moduleUuid,
				slot: "search_input_required_when",
				member: { searchInputUuid: clinicInput.uuid },
			},
			new Map(),
		);
		if (types === undefined)
			throw new Error("The search fixture has no prompt context.");
		const xpath = emitPreviewSearchPredicate(
			eq(input(clinicInput.uuid), literal("Kolda")),
			types,
			environment,
			[clinicInput],
			SESSION,
			new Map([["clinic", "Kolda"]]),
		);
		expect(xpath.source).toBe(
			"if(count(instance('search-input:results')/input/field) > 0, instance('search-input:results')/input/field[@name = 'clinic'], '') = 'Kolda'",
		);
		expect(
			xpath.instances
				.get("search-input:results")
				?.root()
				.children("input")[0]
				?.children("field")
				.map((field) => field.value()),
		).toEqual(["Kolda"]);
		// Core also serves the answers under the legacy id.
		expect(xpath.instances.has("search-input")).toBe(true);
	});

	it("reads an unanswered prompt as blank, the absent node Core leaves for it", () => {
		const clinicInput = simpleSearchInputDef(
			testUuid("00000000-0000-4000-8000-000000000106"),
			"clinic",
			"Clinic",
			"text",
			"clinic",
		);
		expect(
			evaluatePreviewSearchPredicate(
				isBlank(input(clinicInput.uuid)),
				[clinicInput],
				SESSION,
			),
		).toBe(true);
		expect(
			evaluatePreviewSearchExpression(
				concat(term(literal("owner-")), term(input(clinicInput.uuid))),
				SESSION,
				new Map(),
				[clinicInput],
			),
		).toBe("owner-");
	});

	it("reads scalar and paired defaults together in the worker session", () => {
		const defaults = resolveSearchInputDefaults(
			[
				simpleSearchInputDef(
					testUuid("00000000-0000-4000-8000-000000000101"),
					"worker",
					"Worker",
					"text",
					"owner_id",
					{ default: term(sessionContext("userid")) },
				),
				simpleSearchInputDef(
					testUuid("00000000-0000-4000-8000-000000000102"),
					"visit_date",
					"Visit date",
					"date-range",
					"visit_date",
					{
						default: concat(
							term(literal("__range__2024-03-10__")),
							term(literal("2024-03-11")),
						),
					},
				),
			],
			SESSION,
		);

		expect(Object.fromEntries(defaults)).toEqual({
			worker: "worker-42",
			"=from:visit_date": "2024-03-10",
			"=to:visit_date": "2024-03-11",
		});
	});

	it("orders the worker name numerically while starting a text Search", () => {
		const prompt = simpleSearchInputDef(
			testUuid("ordered-worker-search"),
			"village",
			"Village",
			"text",
			"village",
			{
				default: ifExpr(
					gt(sessionContext("username"), literal("20")),
					term(literal("north")),
					term(literal("south")),
				),
			},
		);
		for (const device of [webAppsDevice(), androidDevice()]) {
			for (const [username, expected] of [
				["7", "south"],
				["030", "north"],
				["proof-worker", "south"],
			]) {
				const worker = previewAsMe({
					id: "worker-42",
					name: username,
					email: "",
				});
				const session = previewSessionValues(worker, device);
				expect(
					resolveSearchInputDefaults([prompt], session).get("village"),
				).toBe(expected);
			}
		}
	});

	it("splits excluded owners on whitespace, deduplicating without splitting commas", () => {
		expect(
			parseExcludedOwnerIds(" \towner-a  owner-b\nowner-a id3,id4\t "),
		).toEqual(["owner-a", "owner-b", "id3,id4"]);
		expect(parseExcludedOwnerIds(" \t\n ")).toEqual([]);
		expect(parseExcludedOwnerIds("\u00a0north\u00a0south east")).toEqual([
			"\u00a0north\u00a0south",
			"east",
		]);
	});
});
