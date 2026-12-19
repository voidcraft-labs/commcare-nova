import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { xformDataRootRuntimeAttributes } from "@/lib/commcare/xform/dataRootAttributes";
import { type Field, fieldSchema, type Uuid } from "@/lib/domain";
import { proseText } from "@/lib/domain/prose";
import { DataInstance } from "../../engine/dataInstance";
import { buildFieldTree } from "../../engine/fieldTree";
import {
	searchResultsXPathInstance,
	xpathNodeAtPath,
} from "../../engine/xpathInstances";
import { evaluateAsync } from "../asyncEvaluator";
import {
	evaluate,
	evaluateResultTextParts,
	evaluateRuntime,
	type XPathTextPart,
} from "../evaluator";
import { isXPathNodeSet, XPathInvalidPathError } from "../runtimeValues";
import type { EvalContext } from "../types";

function repeatedInstance() {
	const repeatUuid = testUuid("repeat");
	const valueUuid = testUuid("repeat.value");
	const rankUuid = testUuid("repeat.rank");
	const fields: Record<string, Field> = {
		[repeatUuid]: {
			uuid: repeatUuid,
			id: "items",
			kind: "repeat",
			label: proseText("Items"),
			repeat_mode: "user_controlled",
		},
		[valueUuid]: {
			uuid: valueUuid,
			id: "value",
			kind: "text",
			label: proseText("Value"),
		},
		[rankUuid]: {
			uuid: rankUuid,
			id: "rank",
			kind: "int",
			label: proseText("Rank"),
		},
	};
	const root = testUuid("form");
	const order: Record<string, Uuid[]> = {
		[root]: [repeatUuid],
		[repeatUuid]: [valueUuid, rankUuid],
	};
	for (const field of Object.values(fields)) fieldSchema.parse(field);
	const data = new DataInstance();
	data.initFromFields(buildFieldTree(root, fields, order));
	data.addRepeatInstance("/data/items");
	data.set("/data/items[0]/value", "a");
	data.set("/data/items[0]/rank", "10");
	data.set("/data/items[1]/value", "b");
	data.set("/data/items[1]/rank", "20");
	return data;
}

function nestedRepeatedInstance() {
	const orderUuid = testUuid("nested.orders");
	const lineUuid = testUuid("nested.lines");
	const valueUuid = testUuid("nested.value");
	const fields: Record<string, Field> = {
		[orderUuid]: {
			uuid: orderUuid,
			id: "orders",
			kind: "repeat",
			label: proseText("Orders"),
			repeat_mode: "user_controlled",
		},
		[lineUuid]: {
			uuid: lineUuid,
			id: "lines",
			kind: "repeat",
			label: proseText("Lines"),
			repeat_mode: "user_controlled",
		},
		[valueUuid]: {
			uuid: valueUuid,
			id: "value",
			kind: "text",
			label: proseText("Value"),
		},
	};
	const root = testUuid("nested.form");
	const order: Record<string, Uuid[]> = {
		[root]: [orderUuid],
		[orderUuid]: [lineUuid],
		[lineUuid]: [valueUuid],
	};
	for (const field of Object.values(fields)) fieldSchema.parse(field);
	const data = new DataInstance();
	data.initFromFields(buildFieldTree(root, fields, order));
	data.addRepeatInstance("/data/orders[0]/lines");
	data.addRepeatInstance("/data/orders");
	data.addRepeatInstance("/data/orders[1]/lines");
	data.set("/data/orders[0]/lines[0]/value", "first-order-first-line");
	data.set("/data/orders[0]/lines[1]/value", "first-order-second-line");
	data.set("/data/orders[1]/lines[0]/value", "second-order-first-line");
	data.set("/data/orders[1]/lines[1]/value", "second-order-second-line");
	return data;
}

function contextAt(data: DataInstance, contextPath: string): EvalContext {
	const mainInstance = data.asXPathInstance();
	const contextNode = xpathNodeAtPath(mainInstance, contextPath);
	if (contextNode === undefined)
		throw new Error("Fixture context node is missing.");
	return {
		mainInstance,
		contextNode,
		originalContextNode: contextNode,
		contextPath,
		position: undefined,
		getValue: (path) => data.get(path),
	};
}

function context(
	data: DataInstance,
	contextPath = "/data/items[0]/value",
	relevant: (path: string) => boolean = () => true,
): EvalContext {
	const mainInstance = data.asXPathInstance(relevant);
	const dataNode = mainInstance.root().children("data")[0];
	const repeatIndex = Number.parseInt(
		/\/items\[(\d+)\]/.exec(contextPath)?.[1] ?? "0",
		10,
	);
	const item = dataNode?.children("items")[repeatIndex];
	const fieldName = contextPath.split("/").at(-1) ?? "value";
	const contextNode = item?.children(fieldName)[0];
	if (!contextNode) throw new Error("Fixture context node is missing.");
	return {
		mainInstance,
		contextNode,
		originalContextNode: contextNode,
		contextPath,
		position: undefined,
		getValue: (path) => data.get(path),
	};
}

function searchMatch(case_id: string, case_name = case_id) {
	return {
		case_id,
		case_type: "visit",
		case_name,
		owner_id: "worker",
		opened_on: null,
		modified_on: null,
		external_id: null,
		properties: {},
		indices: [],
	};
}

describe("Results text translation", () => {
	const roster =
		"join('', instance('results:districts')/results/case[true()]/case_name)";
	function contexts(names: string[], sharedCall = roster) {
		const frame = searchResultsXPathInstance(
			names.map((name, i) => searchMatch(String(i), name)),
			[],
			"results:districts",
		);
		const cache = new Map([[sharedCall, {}]]);
		return frame
			.root()
			.children("results")[0]
			.children("case")
			.map(
				(contextNode): EvalContext => ({
					contextNode,
					contextPath: contextNode.path,
					position: undefined,
					getValue: () => undefined,
					resolveXPathInstance: (id) => (id === frame.id ? frame : undefined),
					result: {
						cache,
						observations: 0,
						caseVersion: 0,
						observe() {
							this.observations++;
						},
					},
				}),
			);
	}
	const text = (part: XPathTextPart) =>
		typeof part === "string" ? part : part.shared;

	it("translates each shared roster once beside the current case name", () => {
		const expr = `translate(concat(case_name, ${roster}), 'Z', 'X')`;
		function retainedUnits(size: number) {
			const names = Array.from(
				{ length: size },
				(_, i) => `Zed Community Volunteer ${String(i).padStart(2, "0")}`,
			);
			const expected = names.map((name) => name.replace("Z", "X"));
			const joined = expected.join("");
			// Count the actual shared objects by identity. Returning a fresh
			// translated roster per row costs just as much as flattening it.
			const retained = new Set<XPathTextPart>();
			let units = 0;
			for (const [i, ctx] of contexts(names).entries()) {
				const parts = evaluateResultTextParts(expr, ctx);
				expect(parts.map(text).join("")).toBe(expected[i] + joined);
				for (const part of parts) {
					if (typeof part !== "string") {
						if (retained.has(part)) continue;
						retained.add(part);
					}
					units += text(part).length;
				}
			}
			return units;
		}
		expect(retainedUnits(32)).toBeLessThanOrEqual(4 * retainedUnits(8));
	});

	it("maps both halves of a split UTF-16 pair and lets deletion select a fallback", () => {
		const tail = `substr(${roster}, 1)`;
		const [ctx] = contexts(["😀", "A"], tail);
		const input = `concat(substr('😀', 0, 1), ${tail})`;
		const mapped = `translate(${input}, '😀AA', 'XYZ')`;
		const expr = `coalesce(translate(${input}, '😀A', ''), ${mapped})`;
		expect(evaluateResultTextParts(expr, ctx).map(text).join("")).toBe("XY");
	});

	it("reads calculated maps, fresh values and reached failures per row", () => {
		const [first, second] = contexts(["A", "B"]);
		const dynamic = `translate(${roster}, 'A', case_name)`;
		expect(evaluateResultTextParts(dynamic, first).map(text).join("")).toBe(
			"AB",
		);
		expect(evaluateResultTextParts(dynamic, second).map(text).join("")).toBe(
			"BB",
		);
		let draws = 0;
		const input =
			"if(case_name = 'A', random(), instance('search-input')/input/field)";
		const expr = `translate(concat(${roster}, ${input}), 'A', 'Z')`;
		first.observeVolatile = () => ++draws / 4;
		for (const expected of ["ZB0.25", "ZB0.5"])
			expect(evaluateResultTextParts(expr, first).map(text).join("")).toBe(
				expected,
			);
		expect(() => evaluateResultTextParts(expr, second)).toThrow(
			XPathInvalidPathError,
		);
	});
});

describe("structural XPath evaluation", () => {
	it("projects the emitted primary-instance root attributes", () => {
		const data = new DataInstance(
			xformDataRootRuntimeAttributes("Household Follow-up"),
		);
		data.initFromFields([]);
		const ctx = contextForRoot(data);
		expect(evaluate("/data/@version", ctx)).toBe("1");
		expect(evaluate("/data/@uiVersion", ctx)).toBe("1");
		expect(evaluate("/data/@name", ctx)).toBe("Household Follow-up");
	});

	it("keeps separate positions and attributes on repeated physical siblings without a repeat control", async () => {
		const data = new DataInstance();
		const instance = data.asDeviceXPathInstance(
			["parent", "grandparent"].map((caseId) => ({
				name: "case",
				children: [],
				attributes: { case_id: caseId },
				answerType: "untyped" as const,
				repeat: false,
			})),
			() => true,
		);
		const root = instance.root().children("data")[0];
		const cases = root.children("case");
		expect(cases.map(({ path, multiplicity }) => [path, multiplicity])).toEqual(
			[
				["/data/case[0]", 0],
				["/data/case[1]", 1],
			],
		);
		expect(instance.contextAt("/data/case[1]/@case_id")?.value()).toBe(
			"grandparent",
		);
		const context = {
			mainInstance: instance,
			contextNode: root,
			originalContextNode: root,
			contextPath: root.path,
			position: undefined,
			getValue: (path: string) => data.get(path),
		};
		expect(evaluate("string(/data/*[1]/@case_id)", context)).toBe("parent");
		expect(await evaluateAsync("string(/data/case[2]/@case_id)", context)).toBe(
			"grandparent",
		);
	});

	it("starts expansion at the instance root and only applies predicates below it", async () => {
		const data = repeatedInstance();
		const context = contextForRoot(data);
		expect(evaluate("count(/data[0]/items)", context)).toBe(2);
		expect(evaluate("count(/*[false()][0]/items)", context)).toBe(2);
		expect(await evaluateAsync("count(/data[0]/items[0])", context)).toBe(0);
		expect(await evaluateAsync("count(/*[false()]/items[2])", context)).toBe(1);
	});

	it("unpacks selected coalesce nodesets after Core's eager argument pass", () => {
		const data = repeatedInstance();
		const ctx = contextForRoot(data);
		expect(
			evaluateRuntime(
				"coalesce(/data/items[1]/value, /data/items[2]/value)",
				ctx,
			),
		).toBe("a");
		expect(() =>
			evaluate(
				"count(coalesce(/data/items[1]/value, /data/items[2]/value))",
				ctx,
			),
		).toThrow("requires a nodeset");
	});

	it("does not scalar-coerce a calendar supplied as a path", () => {
		const data = repeatedInstance();
		data.set("/data/items[0]/value", "ethiopian");
		expect(() =>
			evaluate(
				"format-date-for-calendar(today(), /data/items[1]/value)",
				contextForRoot(data),
			),
		).toThrow("Unsupported calendar type");
	});

	it("retains ordered repeated nodes and refuses implicit many-node coercion", () => {
		const data = repeatedInstance();
		const result = evaluateRuntime("/data/items/value", contextForRoot(data));
		expect(isXPathNodeSet(result)).toBe(true);
		if (!isXPathNodeSet(result)) return;
		expect(result.nodes.map((node) => node.path)).toEqual([
			"/data/items[0]/value",
			"/data/items[1]/value",
		]);
		expect(() => evaluate("/data/items/value", contextForRoot(data))).toThrow(
			"more than one node",
		);
	});

	it("contextualizes an unbound absolute path to the active repeat", () => {
		const data = repeatedInstance();
		expect(
			evaluate("/data/items/value", context(data, "/data/items[1]/rank")),
		).toBe("b");
		expect(
			evaluate("/data/items/rank", context(data, "/data/items[1]/value")),
		).toBe(20);
	});

	it("anchors the named query to the active row unless that step has a predicate", async () => {
		const name = "results:districts";
		const rows = [searchMatch("cedar"), searchMatch("juniper")];
		const frame = searchResultsXPathInstance(rows, [], name);
		const outside = searchResultsXPathInstance(rows, [], "results:other");
		const node = frame.root().children("results")[0].children("case")[1];
		const ctx: EvalContext = {
			contextPath: node.path,
			contextNode: node,
			position: undefined,
			getValue: () => undefined,
			resolveXPathInstance: (id) => (id === name ? frame : outside),
		};
		for (const run of [evaluate, evaluateAsync]) {
			expect(
				await run("count(instance('results:districts')/results/case)", ctx),
			).toBe(1);
			expect(
				await run(
					"string(instance('results:districts')/results/case/@case_id)",
					ctx,
				),
			).toBe("juniper");
			expect(
				await run(
					"count(instance('results:districts')/results/case[true()])",
					ctx,
				),
			).toBe(2);
			expect(
				await run("count(instance('results:other')/results/case)", ctx),
			).toBe(2);
			expect(
				await run("count(instance('results:districts')/results/case)", {
					...ctx,
					contextNode: undefined,
				}),
			).toBe(2);
		}
	});

	it("keeps every filtered row when reading its scalar child from another row", async () => {
		const data = repeatedInstance();
		for (const index of [0, 1]) {
			const within = context(data, `/data/items[${index}]/value`);
			const all = "join('|', /data/items[true()]/value)";
			expect(evaluate(all, within)).toBe("a|b");
			expect(await evaluateAsync(all, within)).toBe("a|b");
			expect(
				evaluate("join('|', /data/items[value = 'a']/value)", within),
			).toBe("a");
		}
	});
	it("contextualizes a deeper repeat after an earlier step is explicitly bound", () => {
		const data = nestedRepeatedInstance();
		expect(
			evaluate(
				"/data/orders[1]/lines/value",
				contextAt(data, "/data/orders[0]/lines[1]/value"),
			),
		).toBe("first-order-second-line");
	});

	it("evaluates predicates relative to each candidate with Core positions", () => {
		const data = repeatedInstance();
		expect(evaluate("/data/items[value = 'b']/rank", context(data))).toBe(20);
		expect(evaluate("/data/items[2]/value", context(data))).toBe("b");
		expect(evaluate("/data/items[position() = 2]/value", context(data))).toBe(
			"b",
		);
	});

	it("preserves current() while a predicate changes the context node", () => {
		const data = repeatedInstance();
		expect(
			evaluate(
				"/data/items[value = current()]/rank",
				context(data, "/data/items[0]/value"),
			),
		).toBe(10);
	});

	it("uses zero-based node multiplicity for position(reference)", () => {
		const data = repeatedInstance();
		expect(evaluate("position(/data/items[2])", context(data))).toBe(1);
	});

	it("uses the context reference's zero-based multiplicity outside predicates", () => {
		const data = repeatedInstance();
		expect(evaluate("position()", context(data, "/data/items[1]/value"))).toBe(
			0,
		);
	});

	it("rebases index-free form paths onto the active repeat", () => {
		const data = repeatedInstance();
		const secondItem = context(data, "/data/items[1]/value");
		expect(evaluate("/data/items/value", secondItem)).toBe("b");
		expect(evaluate("/data/items/rank", secondItem)).toBe(20);
	});

	it("traverses wildcard, self, and parent steps without losing order", () => {
		const data = repeatedInstance();
		const children = evaluateRuntime("/data/items[2]/*", contextForRoot(data));
		expect(isXPathNodeSet(children)).toBe(true);
		if (!isXPathNodeSet(children)) return;
		expect(children.nodes.map((node) => node.name)).toEqual(["value", "rank"]);
		expect(evaluate("/data/items[2]/self::items/value", context(data))).toBe(
			"b",
		);
		expect(
			evaluate("/data/items[2]/value/parent::items/rank", context(data)),
		).toBe(20);
	});

	it("contextualizes a wildcard's name before positions and keeps explicit repeat selection", async () => {
		const data = repeatedInstance();
		const atValue = context(data);
		expect(evaluate("count(/data/*)", atValue)).toBe(1);
		expect(evaluate("string(/data/items[2]/*[1])", atValue)).toBe("b");
		expect(evaluate("count(/data/items[2]/child::*[2])", atValue)).toBe(0);
		expect(evaluate("count(../*[2])", atValue)).toBe(0);
		expect(evaluate("string(current()/../*[1])", atValue)).toBe("a");
		expect(
			await evaluateAsync(
				"count(/data/items[2]/*[if(sleep(0, true()), 2, 1)])",
				atValue,
				{ delay: async () => {} },
			),
		).toBe(0);
	});

	it("binds inner repeat positions after a relative or current wildcard selects another outer row", () => {
		const data = nestedRepeatedInstance();
		const atSecondLine = contextAt(data, "/data/orders[1]/lines[1]/value");
		for (const prefix of ["/data", "../../..", "current()/../../.."]) {
			expect(evaluate(`string(${prefix}/*[1]/lines/value)`, atSecondLine)).toBe(
				"first-order-second-line",
			);
		}
	});

	it("resets every predicate position independently for each repeated parent", async () => {
		const data = repeatedInstance();
		const ctx = contextForRoot(data);
		expect(evaluate("count(/data/items/*[1])", ctx)).toBe(2);
		expect(evaluate("join(',', /data/items/*[position() > 1][1])", ctx)).toBe(
			"10,20",
		);
		expect(
			await evaluateAsync(
				"count(/data/items/*[if(sleep(0, true()), 1, 2)])",
				ctx,
				{ delay: async () => {} },
			),
		).toBe(2);
	});

	it("contextualizes a child wildcard using an attribute's local name", () => {
		const data = repeatedInstance();
		data.setElementAttributes("/data/items[0]", { rank: "first" });
		data.setElementAttributes("/data/items[1]", { rank: "second" });
		expect(
			evaluate(
				"count(/data/items/@rank[count(../*) > 0])",
				contextForRoot(data),
			),
		).toBe(2);
	});

	it("filters irrelevant nodes during nodeset expansion", () => {
		const data = repeatedInstance();
		const result = evaluateRuntime(
			"/data/items/value",
			context(data, "/data/items[0]/value", (path) => !path.includes("[1]")),
		);
		expect(isXPathNodeSet(result)).toBe(true);
		if (!isXPathNodeSet(result)) return;
		expect(result.nodes.map((node) => node.value())).toEqual(["a"]);
	});

	it("assigns predicate positions before filtering irrelevant results", () => {
		const data = repeatedInstance();
		const secondOnly = context(
			data,
			"/data/items[1]/value",
			(path) => !path.includes("[0]"),
		);
		expect(evaluate("/data/items[position() = 2]/value", secondOnly)).toBe("b");
		expect(evaluate("/data/items[1]/value", secondOnly)).toBe("");
	});

	it("represents an authored repeat with zero live instances", () => {
		const data = repeatedInstance();
		data.setRepeatCount("/data/items", 0);
		const empty = evaluateRuntime("/data/items/value", contextForRoot(data));
		expect(isXPathNodeSet(empty)).toBe(true);
		if (!isXPathNodeSet(empty)) return;
		expect(empty.validPath).toBe(true);
		expect(empty.nodes).toHaveLength(0);
		const invalid = evaluateRuntime(
			"/data/items/not_authored",
			contextForRoot(data),
		);
		expect(isXPathNodeSet(invalid)).toBe(true);
		if (!isXPathNodeSet(invalid)) return;
		expect(invalid.validPath).toBe(false);
		expect(() =>
			evaluate("/data/items/not_authored", contextForRoot(data)),
		).toThrow("does not exist in the instance");

		data.setRepeatCount("/data/items", 1);
		expect(evaluate("/data/items/value", context(data))).toBe("");
	});
});

function contextForRoot(data: DataInstance): EvalContext {
	const mainInstance = data.asXPathInstance();
	return {
		mainInstance,
		contextNode: mainInstance.root(),
		originalContextNode: mainInstance.root(),
		contextPath: "/",
		position: undefined,
		getValue: (path) => data.get(path),
	};
}
