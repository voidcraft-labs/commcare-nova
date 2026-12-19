import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { w } from "@/lib/commcare/xpath/wire/builders";
import {
	caseDbInstance,
	resultsInstance,
	searchInputInstance,
	sessionInstance,
} from "@/lib/commcare/xpath/wire/instances";
import { caseNodes } from "@/lib/commcare/xpath/wire/rowScope";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { CaseType } from "@/lib/domain";
import {
	type CaseListConfig,
	calculatedColumn,
	NAMED_TILE_SLOTS,
	plainColumn,
	proseText,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	eq,
	ifExpr,
	input,
	literal,
	prop,
	term,
} from "@/lib/domain/expression";
import { keepsAndroidSearchTile } from "../../pinnedCaseTile";
import { evaluate } from "../../xpath/evaluator";
import {
	type XPathInstance,
	XPathInvalidPathError,
	type XPathNode,
} from "../../xpath/runtimeValues";
import { isXPathDate, type XPathResultSlot } from "../../xpath/types";
import {
	androidSearchResultColumns,
	planAndroidResultColumn,
} from "../androidSearchResultColumns";
import { readPreviewScreen } from "../dataRefusal";
import {
	caseDatabaseXPathInstance,
	commcareSessionXPathInstance,
	type SearchResultRow,
	searchResultsXPathInstance,
} from "../xpathInstances";

/**
 * The shape HQ gives the inline search's results instance
 * (`corehq/ex-submodules/casexml/apps/case/xml/generator.py::CaseDBXMLGenerator`),
 * held against Preview's builder over fixed rows. A device reads this
 * instance's text exactly as HQ wrote it, which is not how Core types a
 * casedb row (`DateData` days), so a casedb-shaped row standing in for a
 * results row would change what a form reads.
 */

it.each([true, false])(
	"runs only the inline Search fields kept on a named tile (placed %s)",
	(placed) => {
		const query = testUuid("tile-query");
		const status = calculatedColumn(
			testUuid("tile-status"),
			"Status",
			ifExpr(
				eq(prop("patient", "case_name"), literal("Ada")),
				term(input(query)),
				term(literal("Ready")),
			),
			{ visibleInDetail: false },
		);
		const names = NAMED_TILE_SLOTS.map((slot) =>
			plainColumn(testUuid(slot), "case_name", slot),
		);
		const columns = [...names, status];
		const order = columns.map(({ uuid }) => uuid);
		const namedSlots = Object.fromEntries(
			NAMED_TILE_SLOTS.map((slot, index) => [
				slot,
				placed && index === 1 ? status.uuid : names[index].uuid,
			]),
		) as NonNullable<NonNullable<CaseListConfig["tile"]>["namedSlots"]>;
		const fixture = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: {
						columns,
						listColumnOrder: order,
						detailColumnOrder: [...order],
						tile: { namedSlots, persistOnForms: true },
						searchInputs: [
							simpleSearchInputDef(query, "query", "Name", "text", "case_name"),
						],
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [{ id: "note", kind: "text" }],
						},
					],
				},
			],
		});
		const verdict = mutationCommitVerdict(
			fixture,
			[],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		const doc = verdict.nextDoc;
		const menu = doc.modules[doc.moduleOrder[0]];
		expect(
			androidSearchResultColumns(menu, "list", doc).map(({ uuid }) => uuid),
		).toEqual(placed ? [status.uuid] : []);
		expect(keepsAndroidSearchTile(doc, menu)).toBe(placed);
	},
);

const patient: CaseType = {
	name: "patient",
	properties: [
		{ name: "district", label: proseText("District") },
		{ name: "seen_at", label: proseText("Seen at"), data_type: "datetime" },
		{ name: "weight", label: proseText("Weight"), data_type: "decimal" },
	],
};

function result(overrides: Partial<SearchResultRow> = {}): SearchResultRow {
	return {
		case_id: "p-1",
		case_type: "patient",
		owner_id: "worker-1",
		case_name: "Ada",
		opened_on: "2026-08-01T23:30:00.000Z",
		modified_on: "2026-08-02T04:05:06.789Z",
		external_id: null,
		properties: {
			district: "north",
			seen_at: "2026-08-02T04:30:00+05:00",
			weight: 3,
		},
		indices: [],
		...overrides,
	};
}

const rows = [
	result(),
	result({
		case_id: "p-2",
		case_name: "  Grace ",
		external_id: "  EXT-2 ",
		properties: { district: "  south ", weight: "007" },
		indices: [
			{
				identifier: "parent",
				ancestor_id: " \th-1\n",
				target_case_type: "household",
				relationship: "child",
			},
			{
				identifier: "host",
				ancestor_id: "h-2",
				target_case_type: "household",
				relationship: "extension",
			},
		],
	}),
];

function context(instance: XPathInstance) {
	return {
		contextPath: "/data",
		position: undefined,
		getValue: () => undefined,
		mainInstance: instance,
		resolveXPathInstance: (id: string) =>
			id === instance.id ? instance : undefined,
	};
}

function caseNode(instance: XPathInstance, caseId: string): XPathNode {
	const node = instance
		.root()
		.children("results")[0]
		?.children("case")
		.find(
			(candidate) => candidate.attributes("case_id")[0]?.value() === caseId,
		);
	if (node === undefined) throw new Error(`No case ${caseId}.`);
	return node;
}

describe("Android Results calculations over one response", () => {
	const id = "results:inline";
	const name = w.context([w.step("case_name")]);
	const cases = caseNodes(id, [
		w.not(
			w.eq(w.context([w.step("commcare_is_related_case")]), w.call("true")),
		),
	]);
	const hits = w.call("count", [cases]);
	const names = w.instance(resultsInstance(id), [
		...cases.steps,
		w.step("case_name"),
	]);

	function restored(caseNames: string[]) {
		return caseDatabaseXPathInstance({
			rows: caseNames.map((case_name, index) => ({
				app_id: "app",
				case_id: `device-${index}`,
				case_type: "patient",
				case_name,
				status: "open" as const,
				owner_id: "worker",
				external_id: null,
				opened_on: null,
				modified_on: null,
				closed_on: null,
				parent_case_id: null,
				properties: {},
			})),
			indices: [],
		});
	}

	it.each(["all", "type", "type and name"])(
		"expands a restored case count once per snapshot across eligible rows, sorting and display (%s)",
		(filter) => {
			const predicates =
				filter === "all"
					? []
					: [w.eq(w.context([w.attr("case_type")]), w.str("patient"))];
			if (filter === "type and name") predicates.push(w.eq(name, w.str("Ada")));
			const count = w.call("count", [caseNodes("casedb", predicates)]);
			const display = planAndroidResultColumn(
				w.call("if", [w.eq(name, w.str("Skip")), w.str("-"), count]),
				id,
			);
			const sort = planAndroidResultColumn(
				w.call("concat", [name, w.str(":"), count]),
				id,
			);
			const instance = searchResultsXPathInstance(
				Array.from({ length: 16 }, (_, i) =>
					result({ case_id: `p-${i}`, case_name: i ? `Case ${i}` : "Skip" }),
				),
				[patient],
			);
			const nodes = instance.root().children("results")[0].children("case");
			const ids = nodes.map((_, i) => String(i));
			for (const size of [4, 12]) {
				const device = restored([...Array<string>(size).fill("Ada"), "Grace"]);
				const expected = String(filter === "type and name" ? size : size + 1);
				const slots = new Map<string, XPathResultSlot>();
				const row = (key: string) => ({
					...context(instance),
					contextNode: nodes[Number(key)],
					resolveXPathInstance: (requested: string) =>
						requested === "casedb"
							? device
							: requested === id
								? instance
								: undefined,
				});
				const prototype = Object.getPrototypeOf(device.root()) as XPathNode;
				const children = prototype.children;
				let expanded = 0;
				const read = vi
					.spyOn(prototype, "children")
					.mockImplementation(function (this: XPathNode, name) {
						const selected = children.call(this, name);
						if (this.instanceId === "casedb" && this.name === "casedb")
							expanded += selected.length;
						return selected;
					});
				try {
					const field = display.bind(slots, row);
					expect(field.read("0")).toBe("-");
					expect(expanded).toBe(0);
					expect(field.read("1")).toBe(expected);
					const once = expanded;
					expect(once).toBeGreaterThanOrEqual(size + 1);
					// Only one row is on screen. Android also checks the
					// off-page rows and can sort a second field by the count.
					for (const key of ids) field.check(key);
					const { cells } = sort.bind(slots, row).sortValues(ids);
					expect(cells["15"]).toBe(`Case 15:${expected}`);
					expect(expanded).toBe(once);
				} finally {
					read.mockRestore();
				}
			}
		},
	);

	it("reevaluates restored case counts that read the displayed case, clock, entropy or a missing property", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		const device = restored(["Ada"]);
		const blank = w.context([w.step("district")]);
		const matching = (predicate: WireExpr) =>
			w.call("count", [caseNodes("casedb", [predicate])]);
		const plan = planAndroidResultColumn(
			w.call("concat", [
				matching(w.eq(name, w.current([w.step("case_name")]))),
				w.str(":"),
				matching(w.gt(w.call("random"), w.num(0.5))),
				w.str(":"),
				matching(
					w.eq(w.call("string", [w.call("today")]), w.str("2026-08-01")),
				),
				w.str(":"),
				matching(w.eq(w.call("count", [blank]), w.num(1))),
				// Unpacking adds the blank node that the next count observes.
				w.call("string", [w.append(caseNodes("casedb"), [w.step("district")])]),
			]),
			id,
		);
		let draws = 0;
		let days = 0;
		const field = plan.bind(
			new Map(),
			(key) => ({
				...context(instance),
				contextNode: caseNode(instance, key),
				resolveXPathInstance: (requested) =>
					requested === "casedb"
						? device
						: requested === id
							? instance
							: undefined,
				observeVolatile: (fn) =>
					fn === "today" ? Date.UTC(2026, 7, ++days) : ++draws / 3,
			}),
			"UTC",
		);
		expect(field.read("p-1")).toBe("1:0:1:0");
		expect(field.read("p-2")).toBe("0:1:0:1");
		expect(draws).toBe(2);
		expect(days).toBe(2);
	});

	it("reports a failing restored case count only where its branch runs", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		const device = restored(["Ada"]);
		const bad = w.call("count", [
			caseNodes("casedb", [
				w.eq(w.call("selected-at", [name, w.num(1)]), w.str("second")),
			]),
		]);
		const field = planAndroidResultColumn(
			w.call("if", [w.eq(name, w.str("Ada")), bad, w.str("Ready")]),
			id,
		).bind(
			new Map(),
			(key) => ({
				...context(instance),
				contextNode: caseNode(instance, key),
				resolveXPathInstance: (requested) =>
					requested === "casedb"
						? device
						: requested === id
							? instance
							: undefined,
			}),
			"UTC",
			(key) => `Cell ${key}`,
		);
		const sorted = field.sortValues(["p-1", "p-2"]);
		expect(sorted.failedIds).toEqual(["p-1"]);
		expect(sorted.cells["p-1"]).toContain("Cell p-1");
		expect(field.read("p-1")).toContain("Attempting to select element 1");
		expect(field.read("p-2")).toBe("Ready");
	});

	it.each([
		"values",
		"a failure on the last row",
		"a bare positional projection",
		"a bare identity projection",
	])(
		"visits the roster in linear work for %s across sort and display",
		(scenario) => {
			const failing = scenario === "a failure on the last row";
			const projected = scenario.startsWith("a bare");
			const first = w.instance(resultsInstance(id), [
				...caseNodes(id, [
					scenario === "a bare positional projection"
						? w.num(1)
						: w.eq(w.context([w.attr("case_id")]), w.str("p-0")),
				]).steps,
				w.step("case_name"),
			]);
			const current = w.instance(resultsInstance(id), [
				...caseNodes(id).steps,
				w.step("case_name"),
			]);
			const all = w.call("count", [caseNodes(id, [w.call("true")])]);
			const plan = planAndroidResultColumn(
				projected
					? first
					: failing
						? w.call("count", [
								caseNodes(id, [
									w.eq(w.call("selected-at", [name, w.num(1)]), w.str("1")),
								]),
							])
						: w.call("concat", [
								w.call("string", [current]),
								w.str(":"),
								w.call("if", [w.eq(hits, w.num(0)), w.str("-"), hits]),
								w.str("/"),
								all,
							]),
				id,
			);
			function visits(size: number) {
				const records = Array.from({ length: size }, (_, i) =>
					result({
						case_id: `p-${i}`,
						case_name: failing && i === size - 1 ? "Ada" : `Case ${i}`,
						properties: i ? {} : { commcare_is_related_case: "true" },
					}),
				);
				const instance = searchResultsXPathInstance(records, [patient]);
				const nodes = instance.root().children("results")[0].children("case");
				const field = plan.bind(
					new Map(),
					(key) => ({
						...context(instance),
						contextNode: nodes[Number(key)],
					}),
					"UTC",
					(key) => `Cell ${key}`,
				);
				// Count actual row expansion, including templateChildren's
				// traversal. A current row must not open the complete roster.
				const prototype = Object.getPrototypeOf(instance.root()) as XPathNode;
				const children = prototype.children;
				let expanded = 0;
				const read = vi
					.spyOn(prototype, "children")
					.mockImplementation(function (this: XPathNode, name) {
						const selected = children.call(this, name);
						if (this.instanceId === id && this.name === "results")
							expanded += selected.length;
						return selected;
					});
				try {
					const ids = nodes.map((node) => String(node.multiplicity));
					const { cells, failedIds } = field.sortValues(ids);
					if (failing) expect(failedIds).toEqual(ids);
					for (const key of ids) {
						const expected = projected
							? "Case 0"
							: failing
								? `<invalid xpath: The problem was located in Cell ${key}:\nAttempting to select element 1 of a list with only 1 elements.>`
								: `Case ${key}:${size - 1}/${size}`;
						field.check(key);
						expect(cells[key]).toBe(expected);
						expect(field.read(key)).toBe(expected);
					}
					expect(expanded).toBeGreaterThanOrEqual(size);
					return expanded;
				} finally {
					read.mockRestore();
				}
			}
			expect(visits(32)).toBeLessThanOrEqual(4 * visits(8));
		},
	);

	it("compares a leading Results attribute with the displayed case before filtering each candidate", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		const key = w.context([w.attr("case_id")]);
		const different = w.ne(key, key);
		const others = w.instance(resultsInstance(id), [
			...caseNodes(id, [different]).steps,
			w.step("case_name"),
		]);
		const ordinary = caseNodes(id, [
			w.not(
				w.eq(w.context([w.step("commcare_is_related_case")]), w.call("true")),
			),
			different,
		]);
		const plan = planAndroidResultColumn(
			w.call("concat", [
				w.call("string", [others]),
				w.str(":"),
				w.call("count", [ordinary]),
			]),
			id,
		);
		const field = plan.bind(new Map(), (caseId) => ({
			...context(instance),
			contextNode: caseNode(instance, caseId),
		}));
		expect(field.sortValues(["p-1", "p-2"]).cells).toEqual({
			"p-1": "Grace:0",
			"p-2": "Ada:0",
		});
		expect(field.read("p-1")).toBe("Grace:0");
	});

	it("reuses the eager pass through nested deterministic fallbacks in both sort and display", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		let selected = w.call("string", [
			w.instance(resultsInstance(id), [
				...caseNodes(id).steps,
				w.step("case_name"),
			]),
		]);
		for (let i = 0; i < 12; i++)
			selected = w.call("coalesce", [w.str(""), selected]);
		const plan = planAndroidResultColumn(
			w.call("concat", [selected, w.str(":"), hits]),
			id,
		);
		let reads = 0;
		const field = plan.bind(new Map(), (key) => ({
			...context(instance),
			contextNode: caseNode(instance, key),
			resolveXPathInstance(requested) {
				if (requested !== id) return undefined;
				reads++;
				return instance;
			},
		}));
		expect(field.sortValues(["p-1", "p-2"]).cells).toEqual({
			"p-1": "Ada:2",
			"p-2": "Grace:2",
		});
		expect(field.read("p-2")).toBe("Grace:2");
		// One shared count and one current row lookup per evaluation.
		expect(reads).toBe(4);
	});

	it("expands deferred case arguments in function order and rechecks a fallback after a blank was added", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		const property = (key: string) =>
			w.instance(caseDbInstance(), [...caseNodes("casedb").steps, w.step(key)]);
		const first = property("first");
		const second = property("second");
		const plan = planAndroidResultColumn(
			w.call("concat", [
				hits,
				w.str(":"),
				w.call("if", [w.call("true"), first, w.str("unused")]),
				w.call("count", [first]),
				w.call("coalesce", [
					w.call("count", [second]),
					w.call("string", [second]),
				]),
			]),
			id,
		);
		for (const sort of [true, false]) {
			const device = restored(["Device case"]);
			const field = plan.bind(new Map(), (key) => ({
				...context(instance),
				contextNode: caseNode(instance, key),
				resolveXPathInstance: (name) =>
					name === "casedb" ? device : name === id ? instance : undefined,
			}));
			const value = sort
				? field.sortValues(["p-1"]).cells["p-1"]
				: field.read("p-1");
			expect(value).toBe("2:01");
		}
	});

	it.each(["now", "today"] as const)(
		"bounds actual %s observations per printed fallback and row, including optimized sorts",
		(clock) => {
			const instance = searchResultsXPathInstance(rows, [patient]);
			let reads = 0;
			function column(depth: number) {
				let value = w.call("string", [w.call(clock)]);
				for (let i = 0; i < depth; i++)
					value = w.call("coalesce", [w.str(""), value]);
				const plan = planAndroidResultColumn(
					w.call("concat", [hits, w.str(":"), value, w.str("/"), value]),
					id,
				);
				return plan.bind(
					new Map(),
					(key) => ({
						...context(instance),
						contextNode: caseNode(instance, key),
						observeVolatile: () => {
							reads++;
							return Date.UTC(2026, 7, reads % 64 === 0 ? 2 : 1);
						},
					}),
					"UTC",
					() => "Optimized",
				);
			}
			const expected = "2:2026-08-02/2026-08-02";
			expect(column(6).sortValues(["p-1", "p-2"]).cells).toEqual({
				"p-1": expected,
				"p-2": expected,
			});
			expect(reads).toBe(2 * 2 * 64);
			const limited = column(7);
			for (const run of [
				() => limited.read("p-1"),
				() => limited.sortValues(["p-1"]),
			]) {
				reads = 0;
				expect(run).toThrow(
					expect.objectContaining({ reason: { kind: "list-replay-limit" } }),
				);
				expect(reads).toBe(64);
			}
		},
	);

	it("evaluates a volatile coalesce candidate again at selection", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		const plan = planAndroidResultColumn(
			w.call("concat", [
				hits,
				w.str(":"),
				w.call("coalesce", [w.call("random"), w.num(0)]),
			]),
			id,
		);
		let draws = 0;
		const field = plan.bind(new Map(), (key) => ({
			...context(instance),
			contextNode: caseNode(instance, key),
			observeVolatile: () => ++draws / 8,
		}));
		expect(field.sortValues(["p-1"]).cells["p-1"]).toBe("2:0.25");
		expect(field.read("p-1")).toBe("2:0.5");
		expect(draws).toBe(4);
	});

	it.each(["concat", "join"] as const)(
		"keeps a selected scalar roster shared through single-value %s",
		(fn) => {
			const rowNames = [
				"Ada",
				...Array.from({ length: 32 }, (_, i) => `Case ${i}`),
			];
			const instance = searchResultsXPathInstance(
				rowNames.map((case_name, i) =>
					result({ case_id: `p-${i}`, case_name }),
				),
				[patient],
			);
			const nodes = instance.root().children("results")[0].children("case");
			const selected = w.call("if", [
				w.eq(name, w.str("Ada")),
				w.str("plain"),
				w.call("join", [w.str("|"), names]),
			]);
			const plan = planAndroidResultColumn(
				w.call(fn, fn === "concat" ? [selected] : [w.str(""), selected]),
				id,
			);
			const field = plan.bind(new Map(), (key) => ({
				...context(instance),
				contextNode: nodes[Number(key)],
			}));
			const { cells, shared } = field.sortValues(
				rowNames.map((_, i) => String(i)),
			);
			expect(shared).toEqual([rowNames.join("|")]);
			expect(cells["0"]).toBe("plain");
			for (let i = 1; i < rowNames.length; i++)
				expect(cells[String(i)]).toEqual([0]);
		},
	);

	it("keeps the sequence chosen by a fallback for join in both sort and display", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		const choice = w.call("coalesce", [
			w.call("distinct-values", [w.str("a b")]),
			w.str("fallback"),
		]);
		const field = planAndroidResultColumn(
			w.call("join", [w.str("|"), choice]),
			id,
		).bind(new Map(), (key) => ({
			...context(instance),
			contextNode: caseNode(instance, key),
		}));
		expect(field.read("p-1")).toBe("a|b");
		expect(field.sortValues(["p-1"]).cells).toEqual({ "p-1": "a|b" });
	});

	it("expands a selected nodeset in concat and join, and a sequence only in join", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		function column(fn: "concat" | "join", sequence: boolean) {
			const selected = w.call("if", [
				w.eq(name, w.str("Ada")),
				sequence ? w.call("distinct-values", [names]) : names,
				hits,
			]);
			return planAndroidResultColumn(
				w.call(fn, fn === "concat" ? [selected] : [w.str("|"), selected]),
				id,
			).bind(new Map(), (key) => ({
				...context(instance),
				contextNode: caseNode(instance, key),
			}));
		}
		const ids = ["p-1", "p-2"];
		for (const field of [column("join", false), column("join", true)]) {
			expect(field.sortValues(ids).cells).toEqual({
				"p-1": "Ada|Grace",
				"p-2": "2",
			});
			expect(field.read("p-1")).toBe("Ada|Grace");
		}
		expect(column("concat", false).sortValues(ids).cells).toEqual({
			"p-1": "AdaGrace",
			"p-2": "2",
		});
		expect(() => column("concat", true).sortValues(ids)).toThrow(
			expect.objectContaining({
				reason: { kind: "android-result-calculation" },
			}),
		);
	});

	it("reads the roster once for each invariant aggregate and binds fresh values to the next response", () => {
		const plan = planAndroidResultColumn(
			w.call("concat", [
				name,
				w.str(": "),
				hits,
				w.str(" / "),
				w.call("join", [w.str(", "), names]),
			]),
			id,
		);
		for (const size of [30, 3]) {
			const records = Array.from({ length: size }, (_, i) =>
				result({ case_id: `p-${i}`, case_name: `Case ${i}` }),
			);
			const instance = searchResultsXPathInstance(records, [patient]);
			const joined = records.map(({ case_name }) => case_name).join(", ");
			const nodes = instance.root().children("results")[0].children("case");
			let reads = 0;
			const field = plan.bind(new Map(), (key) => ({
				...context(instance),
				contextNode: nodes[Number(key)],
				resolveXPathInstance(requested) {
					if (requested !== instance.id) return undefined;
					reads++;
					return instance;
				},
			}));
			const values = field.sortValues(
				nodes.map((node) => String(node.multiplicity)),
			);
			if (size === 30) {
				// One joined string crosses to the store, even though the
				// prefix is different in every cell.
				expect(JSON.stringify(values).split(joined)).toHaveLength(2);
			}
			for (let i = 0; i < size; i++)
				expect(field.read(String(i))).toBe(`Case ${i}: ${size} / ${joined}`);
			expect(reads).toBe(2);
		}
	});

	it("keeps a long first result shared across scalar reads and every sort batch", () => {
		const note = "N".repeat(64 * 1024);
		const keys = Array.from({ length: 24 }, (_, i) => String(i));
		const instance = searchResultsXPathInstance(
			keys.map((key) =>
				result({
					case_id: key,
					case_name: `Case ${key}`,
					properties: key === "0" ? { notes: note } : {},
				}),
			),
			[patient],
		);
		const nodes = instance.root().children("results")[0].children("case");
		const first = w.instance(resultsInstance(id), [
			...caseNodes(id, [w.num(1)]).steps,
			w.step("notes"),
		]);
		const slots = new Map<string, XPathResultSlot>();
		const prototype = Object.getPrototypeOf(nodes[0]) as XPathNode;
		const value = prototype.value;
		let reads = 0;
		const spy = vi.spyOn(prototype, "value").mockImplementation(function (
			this: XPathNode,
		) {
			if (this.instanceId === id && this.name === "notes") reads++;
			return value.call(this);
		});
		try {
			for (const [expression, expected, display] of [
				[first, [0], note],
				[w.call("concat", [first, name]), [0, "Case 2"], `${note}Case 2`],
				[w.call("concat", [name, first]), ["Case 2", 0], `Case 2${note}`],
				[w.call("coalesce", [first, name]), [0], note],
				[w.call("join", [name, first]), [0], note],
			] as const) {
				const plan = planAndroidResultColumn(expression, id);
				const field = plan.bind(slots, (key) => ({
					...context(instance),
					contextNode: nodes[Number(key)],
				}));
				// A literal copy on each row fills several batches. Measuring
				// only the first would miss the cost of the rest of the response.
				let batch = field.sortValues(keys);
				let units = JSON.stringify(batch).length;
				const cells = { ...batch.cells };
				while (batch.next) {
					batch = batch.next();
					units += JSON.stringify(batch).length;
					Object.assign(cells, batch.cells);
				}
				expect(units).toBeLessThan(2 * note.length);
				expect(batch.shared).toEqual([note]);
				expect(Object.keys(cells)).toEqual(keys);
				expect(cells["2"]).toEqual(expected);
				for (const key of keys) field.check(key);
				expect(field.read("2")).toBe(display);
			}
			expect(reads).toBe(1);
		} finally {
			spy.mockRestore();
		}
	});

	it("keeps the sort payload linear when pure calls transform a roster", () => {
		const translated = w.call("translate", [
			w.call("join", [w.str(" | "), names]),
			w.str("Z"),
			w.str("X"),
		]);
		const plan = planAndroidResultColumn(
			w.call("concat", [
				translated,
				name,
				w.call("substr", [translated, w.num(1)]),
			]),
			id,
		);
		function payload(size: number) {
			const keys = Array.from({ length: size }, (_, i) =>
				String(i).padStart(2, "0"),
			);
			const records = keys.map((key) =>
				result({ case_id: key, case_name: `Zed Community Volunteer ${key}` }),
			);
			const instance = searchResultsXPathInstance(records, [patient]);
			const nodes = instance.root().children("results")[0].children("case");
			const field = plan.bind(new Map(), (key) => ({
				...context(instance),
				contextNode: nodes[Number(key)],
			}));
			const values = field.sortValues(keys);
			const roster = keys
				.map((key) => `Xed Community Volunteer ${key}`)
				.join(" | ");
			expect(values.shared).toEqual([roster, roster.slice(1)]);
			for (const key of keys)
				expect(values.cells[key]).toEqual([
					0,
					`Zed Community Volunteer ${key}`,
					1,
				]);
			expect(field.read("00")).toBe(
				`${roster}Zed Community Volunteer 00${roster.slice(1)}`,
			);
			return JSON.stringify(values).length;
		}
		expect(payload(32)).toBeLessThanOrEqual(4 * payload(8));
	});

	it("shares a failed sort diagnostic that quotes the entire roster", () => {
		const plan = planAndroidResultColumn(
			w.call("sort-by", [w.call("join", [w.str(" "), names]), w.str("one")]),
			id,
		);
		function payload(size: number) {
			const keys = Array.from({ length: size }, (_, i) =>
				String(i).padStart(2, "0"),
			);
			const records = keys.map((key) =>
				result({ case_id: key, case_name: `Community Volunteer ${key}` }),
			);
			const instance = searchResultsXPathInstance(records, [patient]);
			const nodes = instance.root().children("results")[0].children("case");
			const field = plan.bind(
				new Map(),
				(key) => ({
					...context(instance),
					contextNode: nodes[Number(key)],
				}),
				"UTC",
				(key) => `Cell ${key}`,
			);
			const values = field.sortValues(keys);
			const roster = records.map(({ case_name }) => case_name).join(" ");
			const body = `Length of lists passed to sort-by() must match, but received lists: ${roster} and one`;
			expect(values.shared).toEqual([body]);
			expect(values.failedIds).toEqual(keys);
			for (const key of keys) {
				const prefix = `<invalid xpath: The problem was located in Cell ${key}:\n`;
				expect(values.cells[key]).toEqual([prefix, 0, ">"]);
				expect(field.read(key)).toBe(`${prefix}${body}>`);
			}
			return JSON.stringify(values).length;
		}
		expect(payload(32)).toBeLessThanOrEqual(4 * payload(8));
	});

	it("keeps overlapping joins compact when a later row first reaches the full roster", () => {
		// The end of each row's own name and the beginning of the roster
		// together also spell the first name. Splitting there would repeat
		// nearly the entire roster in every remaining cell.
		const firstName = "A".repeat(150);
		const rowNames = Array.from({ length: 32 }, (_, i) =>
			i === 0 ? firstName : `Case ${i}${"A".repeat(140)}`,
		);
		const records = rowNames.map((case_name, i) =>
			result({ case_id: `p-${i}`, case_name }),
		);
		const first = w.eq(w.context([w.attr("case_id")]), w.str("p-0"));
		const firstNames = w.instance(resultsInstance(id), [
			...caseNodes(id, [first]).steps,
			w.step("case_name"),
		]);
		const plan = planAndroidResultColumn(
			w.call("concat", [
				w.call("join", [w.str("|"), firstNames]),
				name,
				w.call("if", [first, w.str("!"), w.call("join", [w.str("|"), names])]),
			]),
			id,
		);
		const instance = searchResultsXPathInstance(records, [patient]);
		const nodes = instance.root().children("results")[0].children("case");
		const field = plan.bind(new Map(), (key) => ({
			...context(instance),
			contextNode: nodes[Number(key)],
		}));
		const { cells, shared } = field.sortValues(
			records.map((_, i) => String(i)),
		);
		const roster = rowNames.join("|");
		expect(shared).toHaveLength(2);
		for (const [i, rowName] of rowNames.entries()) {
			const cell = cells[String(i)];
			if (typeof cell === "string") throw new Error("Expected shared text.");
			const text = cell
				.map((piece) => (typeof piece === "number" ? shared[piece] : piece))
				.join("");
			expect(text).toBe(`${firstName}${rowName}${i === 0 ? "!" : roster}`);
			const literals = cell
				.filter((piece) => typeof piece === "string")
				.join("");
			expect(literals.length).toBeLessThanOrEqual(rowName.length + 1);
		}
	});

	it.each(["crossing", "repetitive"])(
		"keeps primary and full roster boundaries for %s text",
		(pattern) => {
			const repetitive = pattern === "repetitive";
			const separator = repetitive ? "" : "|";
			const rowNames = Array.from({ length: 64 }, (_, i) =>
				repetitive ? "A".repeat(150) : i === 0 ? "Ada" : `Person ${i}`,
			);
			const records = rowNames.map((case_name, i) =>
				result({ case_id: `p-${i}`, case_name }),
			);
			records.push(
				result({
					case_id: "related",
					case_name: "A",
					properties: { commcare_is_related_case: "true" },
				}),
			);
			// The first occurrence of the full roster ends inside the
			// second join. With repeated A's it starts at every offset.
			const all = w.instance(resultsInstance(id), [
				...caseNodes(id, [w.call("true")]).steps,
				w.step("case_name"),
			]);
			const primary = w.call("join", [w.str(separator), names]);
			const full = w.call("join", [w.str(separator), all]);
			const plan = planAndroidResultColumn(
				repetitive
					? w.call("join", [w.str(""), w.call("string", [primary]), full, name])
					: w.call("concat", [primary, w.str("|"), full, w.str("|"), name]),
				id,
			);
			const instance = searchResultsXPathInstance(records, [patient]);
			const nodes = instance.root().children("results")[0].children("case");
			let reads = 0;
			const field = plan.bind(new Map(), (key) => ({
				...context(instance),
				contextNode: nodes[Number(key)],
				resolveXPathInstance(requested) {
					if (requested !== id) return undefined;
					reads++;
					return instance;
				},
			}));
			const { cells, shared } = field.sortValues(
				rowNames.map((_, i) => String(i)),
			);
			const primaryText = rowNames.join(separator);
			expect(reads).toBe(2);
			expect(shared).toEqual([primaryText, `${primaryText}${separator}A`]);
			for (const [i, rowName] of rowNames.entries())
				expect(cells[String(i)]).toEqual(
					repetitive ? [0, 1, rowName] : [0, "|", 1, `|${rowName}`],
				);
		},
	);

	it("keeps the current row, contextual paths and volatile calls distinct", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		const sameName = caseNodes(id, [
			w.eq(name, w.current([w.step("case_name")])),
		]);
		const plan = planAndroidResultColumn(
			w.call("concat", [
				w.call("join", [
					w.str("|"),
					w.instance(resultsInstance(id), [
						...sameName.steps,
						w.step("case_name"),
					]),
				]),
				w.str("/"),
				w.call("join", [
					w.str("|"),
					w.instance(resultsInstance(id), [
						...caseNodes(id).steps,
						w.step("case_name"),
					]),
				]),
				w.str("/"),
				w.call("substr", [
					w.call("join", [w.str("|"), names]),
					w.call("position"),
				]),
				w.str("/"),
				w.call("concat", [hits, w.str("/"), w.call("random")]),
			]),
			id,
		);
		let draws = 0;
		const { read, sortValues } = plan.bind(new Map(), (caseId) => ({
			...context(instance),
			contextNode: caseNode(instance, caseId),
			observeVolatile: () => ++draws / 4,
		}));
		expect(read("p-1")).toBe("Ada/Ada/Ada|Grace/2/0.25");
		expect(read("p-2")).toBe("Grace/Grace/da|Grace/2/0.5");
		draws = 0;
		expect(sortValues(["p-1", "p-2"]).cells).toEqual({
			"p-1": "Ada/Ada/Ada|Grace/2/0.25",
			"p-2": "Grace/Grace/da|Grace/2/0.5",
		});
		expect(draws).toBe(2);
	});

	it.each([
		[
			"selection past the end",
			w.call("selected-at", [name, w.num(1)]),
			"Attempting to select element 1 of a list with only 1 elements.",
		],
		[
			"selection count",
			w.call("count-selected", [hits]),
			"count-selected argument was not a select list",
		],
		[
			"sequence as a selection count",
			w.call("count-selected", [w.call("distinct-values", [w.str("a b")])]),
			"count-selected argument was not a select list",
		],
		[
			"null date as a selection count",
			w.call("count-selected", [w.call("date", [w.num(-682946)])]),
			"count-selected argument was not a select list",
		],
		[
			"sequence as a selection",
			w.call("selected", [w.call("distinct-values", [names]), name]),
			"Bad argument to function 'selected'. Argument #1 should be a multi-select question, but instead evaluated to: [Ljava.lang.Object;",
		],
		[
			"null date as a choice",
			w.call("is-selected", [name, w.call("date", [w.num(-682946)])]),
			"Bad argument to function 'selected'. Argument #2 should be a single potential value from the list of select options, but instead evaluated to: null",
		],
		[
			"numeric selection",
			w.call("is-selected", [hits, name]),
			"Bad argument to function 'selected'. Argument #1 should be a multi-select question, but instead evaluated to: 2.0",
		],
		[
			"date as a choice",
			w.call("is-selected", [name, w.call("date", [w.str("2026-08-01")])]),
			"Bad argument to function 'selected'. Argument #2 should be a single potential value from the list of select options, but instead evaluated to: Sat Aug 01 00:00:00 UTC 2026",
		],
		[
			"checksum algorithm",
			w.call("checksum", [name, w.str("1")]),
			"unsupported construct [Bad algorithm key Ada. We only support 'verhoeff' as algorithm key right now.]",
		],
		[
			"checksum digit",
			w.call("checksum", [w.str("verhoeff"), name]),
			"unsupported construct [Illegal character 'a' in input for Xpath function checksum()]",
		],
		[
			"empty ID alphabet",
			w.call("id-compress", [w.num(1), w.str(""), name, w.str("X"), w.num(1)]),
			"Invalid Symbol Space for ID Compression, growth and lead set must both contain at least one symbol\nG[] | L[Ada] | B[X]",
		],
		[
			"overlapping ID alphabets",
			w.call("id-compress", [w.num(1), name, w.str("d"), w.str("X"), w.num(1)]),
			"Illegal growth/lead symbol space. The character d was found in both spaces.",
		],
		[
			"empty sort",
			w.call("sort", [w.str("")]),
			"Called sort() on empty list with args ",
		],
		[
			"empty paired sort",
			w.call("sort-by", [w.str(""), w.str("")]),
			"Called sort-by() on empty list with args ",
		],
		[
			"unequal sort lists",
			w.call("sort-by", [name, w.str("a b")]),
			"Length of lists passed to sort-by() must match, but received lists: Ada and a b",
		],
		[
			"unequal checklist paths",
			w.call("weighted-checklist", [w.num(0), w.num(1), name, names]),
			"weighted-checklist: nodesets not same length",
		],
		[
			"unreadable date",
			w.call("date", [name]),
			"converting string Ada to date",
		],
		[
			"day outside the integer range",
			w.call("date", [w.num(2147483648)]),
			"converting out-of-range value to date",
		],
		[
			"null date on Julian 0100-02-29",
			w.call("date", [w.num(-682946)]),
			"attempt to cast null value to string",
		],
		[
			"null date compared with another date",
			w.call("if", [
				w.eq(w.call("date", [w.num(-682946)]), w.call("date", [w.num(0)])),
				hits,
				w.str("Ready"),
			]),
			"attempt to cast null value to string",
		],
		[
			"null date compared with a number",
			w.ne(hits, w.call("date", [w.num(-682946)])),
			"converting 'null' to numeric",
		],
		[
			"sequence compared with a boolean",
			w.eq(w.call("distinct-values", [names]), w.call("true")),
			"converting to boolean",
		],
		[
			"sequence compared with text",
			w.eq(name, w.call("distinct-values", [names])),
			"converting object of type class [Ljava.lang.Object; to string",
		],
		[
			"sequence read as text",
			w.call("distinct-values", [names]),
			"converting object of type class [Ljava.lang.Object; to string",
		],
		[
			"multiple case names read as one value",
			names,
			"XPath nodeset has more than one node [instance(results:inline)/results/case[1]/case_name[1];instance(results:inline)/results/case[2]/case_name[1]]; cannot convert multiple nodes to a raw value. Refine path expression to match only one node.",
		],
	] as const)(
		"shows Core's %s error only in the optimized field and its sort key",
		(_, value, message) => {
			const instance = searchResultsXPathInstance(rows, [patient]);
			const plan = planAndroidResultColumn(
				w.call("if", [w.eq(name, w.str("Ada")), value, w.str("Ready")]),
				id,
			);
			const row = (key: string) => ({
				...context(instance),
				contextNode: caseNode(instance, key),
			});
			const optimized = plan.bind(
				new Map(),
				row,
				"UTC",
				() => "$calculated_property",
			);
			const expected = `<invalid xpath: The problem was located in $calculated_property:\n${message}>`;
			expect(optimized.read("p-2")).toBe("Ready");
			expect(optimized.read("p-1")).toBe(expected);
			expect(optimized.sortValues(["p-2", "p-1"])).toEqual({
				cells: { "p-2": "Ready", "p-1": expected },
				shared: [],
				failedIds: ["p-1"],
			});
			const ordinary = plan.bind(new Map(), row, "UTC");
			expect(ordinary.read("p-2")).toBe("Ready");
			const refusal = expect.objectContaining({
				reason: { kind: "android-result-calculation" },
			});
			expect(() => ordinary.read("p-1")).toThrow(refusal);
			expect(() => ordinary.sortValues(["p-2", "p-1"])).toThrow(refusal);
		},
	);

	it.each([
		[w.call("selected-at", [name, w.num(-1)]), "select element -1"],
		[w.call("selected-at", [hits, w.num(0)]), "must be a string"],
		[w.call("index-of", [hits, name]), "requires a string or sequence"],
		[w.call("distinct-values", [hits]), "requires a string or sequence"],
		[w.call("join-chunked", [w.str("-"), w.num(0), name]), "zero chunk size"],
		[w.call("substr", [name, w.num(0), w.num(-4)]), "before the start"],
		[
			w.call("id-compress", [w.num(1), name, w.str("B"), w.str(""), w.num(1)]),
			"body symbols",
		],
	] as const)(
		"lets a Java runtime failure escape even with optimized loading (%s)",
		(value, message) => {
			const instance = searchResultsXPathInstance(rows, [patient]);
			const field = planAndroidResultColumn(value, id).bind(
				new Map(),
				(key) => ({
					...context(instance),
					contextNode: caseNode(instance, key),
				}),
				"UTC",
				() => "$calculated_property",
			);
			expect(() => field.read("p-1")).toThrow(message);
			expect(() => field.sortValues(["p-1"])).toThrow(message);
		},
	);

	it("keeps an absent worker location in the optimized cell that reads it", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		const location = w.instance(sessionInstance(), [
			w.step("session"),
			w.step("user"),
			w.step("data"),
			w.step("commcare_location_id"),
		]);
		const plan = planAndroidResultColumn(
			w.call("if", [
				w.eq(name, w.str("Ada")),
				location,
				w.call("concat", [hits, w.str("/"), w.call("count", [location])]),
			]),
			id,
		);
		const results = context(instance);
		const worker = (user: Record<string, string>) => {
			const session = commcareSessionXPathInstance({
				context: {},
				user,
				userPropertySlugs: {},
			});
			return (key: string) => ({
				...results,
				contextNode: caseNode(instance, key),
				resolveXPathInstance: (requested: string) =>
					requested === session.id
						? session
						: results.resolveXPathInstance(requested),
			});
		};
		const source = () => "$calculated_property";
		const assigned = worker({ commcare_location_id: "north" });
		expect(plan.bind(new Map(), assigned, "UTC", source).read("p-1")).toBe(
			"north",
		);
		const unassigned = worker({});
		const optimized = plan.bind(new Map(), unassigned, "UTC", source);
		const expected =
			"<invalid xpath: The problem was located in $calculated_property:\nLogic references instance(commcaresession)/session/user/data/commcare_location_id which is not a valid question or value.>";
		expect(optimized.read("p-1")).toBe(expected);
		expect(optimized.sortValues(["p-1", "p-2"])).toEqual({
			cells: { "p-1": expected, "p-2": "2/0" },
			shared: [],
			failedIds: ["p-1"],
		});
		const ordinary = plan.bind(new Map(), unassigned, "UTC");
		expect(ordinary.read("p-2")).toBe("2/0");
		expect(readPreviewScreen(() => ordinary.read("p-1"))).toMatchObject({
			kind: "refused",
			refusal: {
				reason: { kind: "empty-instance", instanceId: "commcaresession" },
			},
		});
	});

	it("marks only the failed sort when another cell spells the same diagnostic", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		const unloaded = "search-input:results:inline";
		const expected = `<invalid xpath: The problem was located in Étiquette:\nInstance referenced by instance(${unloaded})/input/field has not been loaded>`;
		const plan = planAndroidResultColumn(
			w.call("if", [
				w.eq(name, w.str("Ada")),
				w.str(expected),
				w.instance(searchInputInstance(unloaded), [
					w.step("input"),
					w.step("field"),
				]),
			]),
			id,
		);
		const field = plan.bind(
			new Map(),
			(key) => ({ ...context(instance), contextNode: caseNode(instance, key) }),
			undefined,
			() => "Étiquette",
		);
		expect(field.sortValues(["p-1", "p-2"])).toEqual({
			cells: { "p-1": expected, "p-2": expected },
			shared: [],
			failedIds: ["p-2"],
		});
	});

	it("defers a Results predicate in coalesce but checks a missing instance and forced paths eagerly", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		const prompt = w.instance(
			searchInputInstance("search-input:results:inline"),
			[w.step("input"), w.step("field")],
		);
		const projection = w.instance(resultsInstance(id), [
			...caseNodes(id, [w.eq(prompt, w.str("Ada")), w.num(1)]).steps,
			w.step("case_name"),
		]);
		const bind = (wire: Parameters<typeof planAndroidResultColumn>[0]) =>
			planAndroidResultColumn(wire, id).bind(new Map(), (key) => ({
				...context(instance),
				contextNode: caseNode(instance, key),
			}));
		const ready = w.str("Ready");
		const skipped = bind(w.call("coalesce", [ready, projection]));
		expect(skipped.read("p-1")).toBe("Ready");
		expect(skipped.sortValues(["p-1", "p-2"]).cells).toEqual({
			"p-1": "Ready",
			"p-2": "Ready",
		});
		for (const wire of [
			w.call("coalesce", [w.str(""), projection]),
			w.call("coalesce", [ready, prompt]),
			w.call("coalesce", [ready, w.call("count", [projection])]),
			w.call("coalesce", [ready, w.call("string", [projection])]),
		]) {
			const field = bind(wire);
			expect(() => field.read("p-1")).toThrow(XPathInvalidPathError);
			expect(() => field.sortValues(["p-2"])).toThrow(XPathInvalidPathError);
		}
	});

	it("caches a Results predicate failure only for rows that consume the selected path", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		const projection = w.instance(resultsInstance(id), [
			...caseNodes(id, [
				w.eq(w.call("selected-at", [name, w.num(1)]), w.str("second")),
				w.num(1),
			]).steps,
			w.step("case_name"),
		]);
		// The invariant if returns a reference. A row that already has
		// text must be able to skip it even after another row forced it.
		const plan = planAndroidResultColumn(
			w.call("coalesce", [
				w.call("if", [w.eq(name, w.str("Ada")), w.str(""), w.str("Ready")]),
				w.call("if", [w.call("true"), projection, w.str("unused")]),
			]),
			id,
		);
		let reads = 0;
		const field = plan.bind(
			new Map(),
			(key) => ({
				...context(instance),
				contextNode: caseNode(instance, key),
				resolveXPathInstance(requested) {
					if (requested !== id) return undefined;
					reads++;
					return instance;
				},
			}),
			"UTC",
			(key) => `Cell ${key}`,
		);
		expect(field.read("p-2")).toBe("Ready");
		expect(reads).toBe(0);
		const sorted = field.sortValues(["p-1", "p-2"]);
		expect(sorted.failedIds).toEqual(["p-1"]);
		expect(sorted.cells["p-2"]).toBe("Ready");
		expect(field.read("p-1")).toContain("Attempting to select element 1");
		expect(field.read("p-2")).toBe("Ready");
		expect(reads).toBe(1);
	});

	it("does not read missing answers until a row reaches that branch", () => {
		const instance = searchResultsXPathInstance(rows, [patient]);
		const plan = planAndroidResultColumn(
			w.call("if", [
				w.eq(name, w.str("Ada")),
				hits,
				w.call("count", [
					w.instance(searchInputInstance("search-input:results:inline"), [
						w.step("input"),
						w.step("field"),
					]),
				]),
			]),
			id,
		);
		const { read, sortValues } = plan.bind(new Map(), (caseId) => ({
			...context(instance),
			contextNode: caseNode(instance, caseId),
		}));
		expect(read("p-1")).toBe("2");
		expect(() => read("p-2")).toThrow(XPathInvalidPathError);
		expect(sortValues(["p-1"]).cells["p-1"]).toBe("2");
		expect(() => sortValues(["p-1", "p-2"])).toThrow(XPathInvalidPathError);
	});
});

describe("searchResultsXPathInstance", () => {
	const instance = searchResultsXPathInstance(rows, [patient]);
	const ctx = context(instance);
	const read = (caseId: string, step: string) =>
		evaluate(
			`instance('results:inline')/results/case[not(commcare_is_related_case = true())][@case_id = '${caseId}']/${step}`,
			ctx,
		);

	it("is the results:inline instance with HQ's root", () => {
		expect(instance.id).toBe("results:inline");
		// HQ writes `<results id="case">`, but the suite's `template="case"`
		// has Core check paths against the casedb spec, which names no
		// attribute on the list: Core refuses this read.
		expect(() =>
			evaluate("instance('results:inline')/results/@id", ctx),
		).toThrow("does not exist in the instance");
		// The canonical print of the arm counts the cases the search found.
		expect(
			evaluate(
				"count(instance('results:inline')/results/case[not(commcare_is_related_case = true())])",
				ctx,
			),
		).toBe(2);
	});

	it("writes HQ's four attributes, every row open", () => {
		const node = caseNode(instance, "p-1");
		expect(node.attributes().map((attribute) => attribute.name)).toEqual([
			"case_id",
			"case_type",
			"owner_id",
			"status",
		]);
		expect(read("p-1", "@status")).toBe("open");
		expect(read("p-1", "@owner_id")).toBe("worker-1");
	});

	it("writes the children in HQ's order: name, last change, external id when set, opened day, properties, indices", () => {
		expect(
			caseNode(instance, "p-1")
				.children()
				.map((child) => child.name),
		).toEqual([
			"case_name",
			"last_modified",
			"date_opened",
			"district",
			"seen_at",
			"weight",
		]);
		expect(
			caseNode(instance, "p-2")
				.children()
				.map((child) => child.name),
		).toEqual([
			"case_name",
			"last_modified",
			"external_id",
			"date_opened",
			"district",
			"weight",
			"index",
		]);
	});

	it("prints last_modified as json_format_datetime: UTC, six fraction digits", () => {
		expect(read("p-1", "last_modified")).toBe("2026-08-02T04:05:06.789000Z");
	});

	it("prints date_opened as the UTC day of opened_on, as text", () => {
		// 23:30 UTC on the 1st is the 1st in UTC whatever the viewer's zone.
		expect(read("p-1", "date_opened")).toBe("2026-08-01");
		const value = caseNode(instance, "p-1").children("date_opened")[0]?.value();
		expect(isXPathDate(value)).toBe(false);
	});

	it("differs from a casedb row, whose system dates are device days", () => {
		const casedb = caseDatabaseXPathInstance(
			{
				rows: [
					{
						case_id: "p-1",
						app_id: "app",
						case_type: "patient",
						owner_id: "worker-1",
						status: "open",
						case_name: "Ada",
						external_id: null,
						opened_on: new Date("2026-08-01T23:30:00.000Z"),
						modified_on: new Date("2026-08-02T04:05:06.789Z"),
						closed_on: null,
						parent_case_id: null,
						properties: {},
					} as never,
				],
				indices: [],
			},
			[patient],
		);
		const value = casedb
			.root()
			.children("casedb")[0]
			?.children("case")[0]
			?.children("date_opened")[0]
			?.value();
		expect(isXPathDate(value)).toBe(true);
	});

	it("writes external_id only when the case has one", () => {
		expect(read("p-2", "external_id")).toBe("EXT-2");
		expect(
			evaluate(
				"count(instance('results:inline')/results/case[@case_id = 'p-1']/external_id)",
				ctx,
			),
		).toBe(0);
	});

	it("prints a datetime property as HQ stores it, the instant in UTC", () => {
		expect(read("p-1", "seen_at")).toBe("2026-08-01T23:30:00.000000Z");
		expect(read("p-1", "weight")).toBe("3.0");
		expect(read("p-2", "weight")).toBe("007");
		expect(read("p-1", "district")).toBe("north");
		expect(read("p-2", "district")).toBe("south");
	});

	it("reads the same Results paths using the indexed Formplayer case shape", () => {
		const indexed = context(
			searchResultsXPathInstance(rows, [patient], "results:inline", true),
		);
		const prefix = "instance('results:inline')/results/case[@case_id = 'p-2']";
		expect(evaluate(`concat('[', ${prefix}/last_modified, ']')`, indexed)).toBe(
			"[2026-08-02]",
		);
		expect(
			isXPathDate(
				caseNode(indexed.mainInstance, "p-2")
					.children("last_modified")[0]
					?.value(),
			),
		).toBe(true);
		expect(evaluate(`concat('[', ${prefix}/@external_id, ']')`, indexed)).toBe(
			"[EXT-2]",
		);
		expect(evaluate(`concat('[', ${prefix}/external_id, ']')`, indexed)).toBe(
			"[EXT-2]",
		);
		expect(
			evaluate(
				`concat('[', ${prefix}/index/parent/@relationship, ']')`,
				indexed,
			),
		).toBe("[child]");
		expect(
			evaluate(`concat('[', ${prefix}/index/host/@relationship, ']')`, indexed),
		).toBe("[extension]");
		expect(evaluate(`concat('[', ${prefix}/district, ']')`, indexed)).toBe(
			"[south]",
		);
		expect(evaluate(`concat('[', ${prefix}/weight, ']')`, indexed)).toBe(
			"[007]",
		);
	});

	it("sorts indices by identifier and marks only an extension's relationship", () => {
		expect(
			caseNode(instance, "p-2")
				.children("index")[0]
				?.children()
				.map((child) => child.name),
		).toEqual(["host", "parent"]);
		expect(read("p-2", "index/parent")).toBe("h-1");
		expect(read("p-2", "index/parent/@case_type")).toBe("household");
		expect(
			evaluate(
				"count(instance('results:inline')/results/case[@case_id = 'p-2']/index/parent/@relationship)",
				ctx,
			),
		).toBe(0);
		expect(read("p-2", "index/host/@relationship")).toBe("extension");
	});

	it("holds no index element for a case with none, and no related cases", () => {
		expect(
			evaluate(
				"count(instance('results:inline')/results/case[@case_id = 'p-1']/index)",
				ctx,
			),
		).toBe(0);
		expect(
			evaluate(
				"count(instance('results:inline')/results/case[commcare_is_related_case = 'true'])",
				ctx,
			),
		).toBe(0);
	});

	it("reads an empty search as no cases", () => {
		expect(
			evaluate(
				"count(instance('results:inline')/results/case)",
				context(searchResultsXPathInstance([], [patient])),
			),
		).toBe(0);
	});
});
