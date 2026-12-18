import { describe, expect, it, vi } from "vitest";
import { w } from "@/lib/commcare/xpath/wire/builders";
import {
	caseDbInstance,
	resultsInstance,
	searchInputInstance,
} from "@/lib/commcare/xpath/wire/instances";
import { caseNodes } from "@/lib/commcare/xpath/wire/rowScope";
import type { CaseType } from "@/lib/domain";
import { proseText } from "@/lib/domain";
import { evaluate } from "../../xpath/evaluator";
import {
	type XPathInstance,
	XPathInvalidPathError,
	type XPathNode,
} from "../../xpath/runtimeValues";
import { isXPathDate } from "../../xpath/types";
import { planAndroidResultColumn } from "../androidSearchResultColumns";
import {
	caseDatabaseXPathInstance,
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

	it("visits the roster in linear work with nested calls, a contextual row and an explicit whole roster", () => {
		const current = w.instance(resultsInstance(id), [
			...caseNodes(id).steps,
			w.step("case_name"),
		]);
		const all = w.call("count", [caseNodes(id, [w.call("true")])]);
		const plan = planAndroidResultColumn(
			w.call("concat", [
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
					case_name: `Case ${i}`,
					properties: i ? {} : { commcare_is_related_case: "true" },
				}),
			);
			const instance = searchResultsXPathInstance(records, [patient]);
			const nodes = instance.root().children("results")[0].children("case");
			const field = plan.bind(new Map(), (key) => ({
				...context(instance),
				contextNode: nodes[Number(key)],
			}));
			// Count actual row expansion, including templateChildren's
			// traversal. A current row must not open the complete roster.
			const prototype = Object.getPrototypeOf(instance.root()) as XPathNode;
			const children = prototype.children;
			let expanded = 0;
			const read = vi.spyOn(prototype, "children").mockImplementation(function (
				this: XPathNode,
				name,
			) {
				const selected = children.call(this, name);
				if (this.instanceId === id && this.name === "results")
					expanded += selected.length;
				return selected;
			});
			try {
				const ids = nodes.map((node) => String(node.multiplicity));
				const { cells } = field.sortValues(ids);
				for (const key of ids) {
					const expected = `Case ${key}:${size - 1}/${size}`;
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
			const device = caseDatabaseXPathInstance({
				rows: [
					{
						app_id: "app",
						case_id: "device",
						case_type: "patient",
						case_name: "Device case",
						status: "open",
						owner_id: "worker",
						external_id: null,
						opened_on: null,
						modified_on: null,
						closed_on: null,
						parent_case_id: null,
						properties: {},
					},
				],
				indices: [],
			});
			const field = plan.bind(new Map(), (key) => ({
				...context(instance),
				contextNode: caseNode(instance, key),
				resolveXPathInstance: (name) => (name === "casedb" ? device : instance),
			}));
			const value = sort
				? field.sortValues(["p-1"]).cells["p-1"]
				: field.read("p-1");
			expect(value).toBe("2:01");
		}
	});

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
			"sequence cannot be converted",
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
				hits,
				w.str("/"),
				w.call("random"),
			]),
			id,
		);
		let draws = 0;
		const { read, sortValues } = plan.bind(new Map(), (caseId) => ({
			...context(instance),
			contextNode: caseNode(instance, caseId),
			observeVolatile: () => ++draws / 4,
		}));
		expect(read("p-1")).toBe("Ada/Ada/2/0.25");
		expect(read("p-2")).toBe("Grace/Grace/2/0.5");
		draws = 0;
		expect(sortValues(["p-1", "p-2"]).cells).toEqual({
			"p-1": "Ada/Ada/2/0.25",
			"p-2": "Grace/Grace/2/0.5",
		});
		expect(draws).toBe(2);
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
