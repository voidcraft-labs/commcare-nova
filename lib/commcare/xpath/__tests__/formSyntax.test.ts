import { describe, expect, it } from "vitest";
import {
	alwaysReadLookupInstances,
	evaluableInstances,
	type FormSyntax,
	formSyntaxKey,
	matchFormSyntax,
	readFormSyntax,
	staticBoolean,
	visitSyntax,
} from "../formSyntax";

function syntax(source: string): FormSyntax {
	const result = readFormSyntax(source);
	if (!result.ok || result.node === undefined)
		throw new Error(`Source refused: ${source}`);
	return result.node;
}
function matchingNames(before: string, after: string): number {
	let count = 0;
	matchFormSyntax(syntax(before), syntax(after), (left, right) => {
		if (
			left.kind === "name" &&
			right.kind === "name" &&
			formSyntaxKey(left) === formSyntaxKey(right)
		)
			count++;
	});
	return count;
}

describe("lookup instance walks", () => {
	it("uses fixed text for nested equality only when the caller supplies it", () => {
		const fixedText = (node: FormSyntax) =>
			node.kind === "string" ? node.value : undefined;
		const test = syntax("not(('a' != 'a') or ('b' = 'b' and 'c' = 'c'))");
		expect(staticBoolean(test, fixedText)).toBe(false);
		expect(staticBoolean(test)).toBeUndefined();
		expect(staticBoolean(syntax("'1' = 1"), fixedText)).toBeUndefined();
		expect(staticBoolean(syntax("'1' < '2'"), fixedText)).toBeUndefined();
	});

	for (const [route, walk] of [
		["required", alwaysReadLookupInstances],
		["possible", evaluableInstances],
	] as const) {
		it.each(["and", "or"])(
			`bounds prefix reads for %s on the ${route} route`,
			(op) => {
				const pass = op === "and" ? "true()" : "false()";
				for (const size of [10, 100]) {
					for (const first of [pass, "flag"]) {
						const chain = syntax(
							[first, ...Array(size - 1).fill(pass), "instance('last')"].join(
								` ${op} `,
							),
						);
						// Count visits to the left edges of the parser's own tree.
						// Rechecking every prefix would read n(n-1)/2 extra edges.
						let reads = 0;
						visitSyntax(chain, (part) => {
							if (part.kind !== "binary") return;
							const left = part.left;
							Object.defineProperty(part, "left", {
								get() {
									reads++;
									return left;
								},
							});
						});
						reads = 0;
						const reachesLast = first === pass || route === "possible";
						expect(walk(chain)).toEqual(new Set(reachesLast ? ["last"] : []));
						expect(reads).toBeGreaterThanOrEqual(size);
						expect(reads).toBeLessThanOrEqual(4 * size);
					}
				}
			},
		);
	}

	it("keeps eager arguments and distinguishes possible branches and predicates", () => {
		const expression = syntax(
			`concat(
				instance('eager') = 1,
				false() and instance('skipped-and'),
				true() or instance('skipped-or'),
				if(not((1 = 2)), instance('rows')/item[instance('check')], instance('skipped-if')),
				cond(false(), instance('skipped-cond'), flag,
					concat(instance('shared'), instance('chosen')),
					concat(instance('shared'), instance('fallback')))
			)`,
		);
		expect(alwaysReadLookupInstances(expression)).toEqual(
			new Set(["eager", "rows", "shared"]),
		);
		expect(evaluableInstances(expression)).toEqual(
			new Set(["eager", "rows", "check", "shared", "chosen", "fallback"]),
		);
	});

	it("reads a condition afresh on each walk", () => {
		const expression = syntax("if(1, instance('yes'), instance('no'))");
		if (expression.kind !== "call") throw new Error("Expected an if call.");
		let value = 1;
		Object.defineProperty(expression.args[0], "value", { get: () => value });
		for (const walk of [alwaysReadLookupInstances, evaluableInstances]) {
			value = 1;
			expect(walk(expression)).toEqual(new Set(["yes"]));
			value = 0;
			expect(walk(expression)).toEqual(new Set(["no"]));
		}
	});
});

describe("production XPath structural reading", () => {
	it("tokenizes a single worker-readable name, including qualified names, separators and variables", () => {
		for (const name of ["_é", "ζωνες", "a.b", "part.١", "Ა"]) {
			expect(syntax(name)).toMatchObject({ kind: "name", name });
			expect(syntax(`p:${name}`)).toMatchObject({
				kind: "name",
				name: `p:${name}`,
			});
			expect(syntax(`$${name}`)).toMatchObject({ kind: "variable", name });
		}
		for (const name of ["名前", "𐀀", "a·b", "ǅ", "a\u0308"]) {
			expect(readFormSyntax(name).ok, name).toBe(false);
			expect(readFormSyntax(name, "stored-xml")).toMatchObject({
				ok: true,
				node: { kind: "name", name },
			});
		}
	});

	it("retains grouping inside binary operands and function arguments", () => {
		expect(syntax("(1 + 2) * 3")).toMatchObject({
			kind: "binary",
			op: "*",
			left: { kind: "group", value: { kind: "binary", op: "+" } },
			right: { kind: "number", value: 3 },
		});
		expect(syntax("if((1 = 2), concat('a', 'b'), 4)")).toMatchObject({
			kind: "call",
			name: "if",
			args: [
				{ kind: "group", value: { kind: "binary", op: "=" } },
				{
					kind: "call",
					name: "concat",
					args: [
						{ kind: "string", value: "a" },
						{ kind: "string", value: "b" },
					],
				},
				{ kind: "number", value: 4 },
			],
		});
	});
	it("retains named attribute filters, current roots and multiple row predicates", () => {
		expect(syntax("current()/../@id[. = 'a']")).toMatchObject({
			kind: "filter",
			base: {
				kind: "child",
				left: {
					kind: "child",
					left: { kind: "call", name: "current" },
					step: { kind: "parent" },
				},
				step: {
					kind: "axis",
					axis: "attribute",
					value: { kind: "name", name: "id" },
				},
			},
		});
		expect(
			syntax(
				"instance('casedb')/casedb/case[@case_type = 'visit'][age > 5]/name",
			),
		).toMatchObject({
			kind: "child",
			left: { kind: "filter", base: { kind: "filter" } },
			step: { kind: "name", name: "name" },
		});
	});
	it("reports syntax failures and treats whitespace as an absent expression", () => {
		expect(readFormSyntax("if(1, ")).toMatchObject({
			ok: false,
			issues: [{ from: expect.any(Number), to: expect.any(Number) }],
		});
		expect(readFormSyntax(" \n\t")).toEqual({ ok: true, node: undefined });
	});
	it("pairs unchanged repeated occurrences and withholds repeated hints after an array edit", () => {
		expect(matchingNames("concat(age, age)", "concat(age, age)")).toBe(2);
		expect(matchingNames("if(1, age, age)", "if(2, age, age)")).toBe(2);
		expect(matchingNames("concat(age, age)", "concat(age, age, name)")).toBe(0);
		expect(matchingNames("concat(age, age, name)", "concat(age, name)")).toBe(
			1,
		);
		expect(matchingNames("concat(age, name)", "concat(name, age)")).toBe(1);
	});
	it("finds unchanged names inside edited arguments without borrowing a duplicate", () => {
		expect(matchingNames("if(1, age + 1, 0)", "if(1, age + 2, 3)")).toBe(1);
		expect(
			matchingNames("concat(age + 1, age + 2)", "concat(age + 3, age + 3)"),
		).toBe(0);
		expect(matchingNames("if(1, age + 1, 0)", "if(1, age + 2, 0)")).toBe(1);
		expect(
			matchingNames("concat(age + 1, age + 1)", "concat(age + 2, age + 1)"),
		).toBe(0);
		expect(
			matchingNames("concat(age + 2, age + 1)", "concat(age + 1, age + 1)"),
		).toBe(0);
	});
});
