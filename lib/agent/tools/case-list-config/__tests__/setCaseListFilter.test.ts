/** Real shared filter tool and workspace gate over admitted fixtures with a
 * controlled host. This proves document transitions, not query execution. */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { resolveCaseListConfig } from "@/lib/__tests__/docHelpers";
import {
	type BlueprintDocShape,
	plainColumn,
	simpleSearchInputDef,
} from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression";
import {
	ancestorPath,
	and,
	eq,
	literal,
	matchAll,
	or,
	prop,
	relationStep,
} from "@/lib/domain/expression";
import { settledCopyOf } from "@/lib/domain/settled";
import { setCaseListFilterTool } from "../setCaseListFilter";
import { MOD_A, makeCaseListDoc, makeCaseListFixture } from "./fixtures";

describe("setCaseListFilter", () => {
	/** A fixture whose module carries a real (non-empty) case-list config — the
	 *  shape every production case module is born with (`caseListConfigWithName`).
	 *  `setCaseListFilter` EDITS an existing config; a config-less module is a
	 *  concurrent-removal signal, not a first-configure path (see the
	 *  config-removed test below). */
	function fixtureWithConfig() {
		return makeCaseListFixture();
	}

	it("sets the case list filter to the supplied predicate", async () => {
		const h = fixtureWithConfig();
		const filter: Expression = eq(prop("patient", "status"), literal("open"));

		const result = await h.runTool(setCaseListFilterTool, {
			moduleUuid: MOD_A,
			filter,
		});

		expect(result.kind).toBe("mutate");
		const finalConfig = h.currentDoc().modules[MOD_A]?.caseListConfig;
		expect(finalConfig?.filter).toEqual(filter);
	});

	it("edits and clears just the chosen surface and enables a new search", async () => {
		const h = fixtureWithConfig();
		const filter = eq(prop("patient", "case_name"), literal("Ada"));
		const run = async (
			surface: "list" | "search",
			value: Expression | null,
		) => {
			const result = await h.runTool(setCaseListFilterTool, {
				moduleUuid: MOD_A,
				surface,
				filter: value,
			});
			if ("error" in result.result) throw new Error(result.result.error);
			return h.currentDoc().modules[MOD_A].caseListConfig;
		};
		expect(await run("search", filter)).toHaveProperty(
			"searchCondition",
			filter,
		);
		expect(h.currentDoc().modules[MOD_A].caseSearchConfig).toEqual({});
		expect(await run("list", filter)).not.toHaveProperty("searchCondition");
		expect(await run("search", null)).toMatchObject({
			filter,
			searchCondition: { kind: "match-all" },
		});
		expect(await run("list", null)).not.toHaveProperty("searchCondition");
	});

	it("edits the one condition of a menu with no search, storing no search condition", async () => {
		const h = fixtureWithConfig();
		const before = eq(prop("patient", "case_name"), literal("Ada"));
		const after = eq(prop("patient", "case_name"), literal("Bo"));
		for (const filter of [before, after]) {
			const result = await h.runTool(setCaseListFilterTool, {
				moduleUuid: MOD_A,
				surface: "list",
				filter,
			});
			if ("error" in result.result) throw new Error(result.result.error);
		}
		const mod = h.currentDoc().modules[MOD_A];
		expect(mod.caseSearchConfig).toBeUndefined();
		// Turning search on later projects the list's current condition.
		expect(mod.caseListConfig).toHaveProperty("filter", after);
		expect(mod.caseListConfig).not.toHaveProperty("searchCondition");
	});

	function hostTextCondition() {
		return eq(
			{
				...prop("patient", "village", ancestorPath(relationStep("host"))),
				readReached: true,
			},
			literal("north"),
		);
	}

	it("keeps a direct host text condition on the device list and rejects a move into Search", async () => {
		const h = fixtureWithConfig();
		const filter = hostTextCondition();
		const saved = await h.runTool(setCaseListFilterTool, {
			moduleUuid: MOD_A,
			surface: "list",
			filter,
		});
		expect(saved.result).toMatchObject({ ok: true, kind: "eq" });
		const before = h.currentDoc();
		expect(before.modules[MOD_A]).not.toHaveProperty("caseSearchConfig");
		expect(before.modules[MOD_A].caseListConfig).toHaveProperty(
			"filter",
			filter,
		);
		expect(before.modules[MOD_A].caseListConfig).not.toHaveProperty(
			"searchCondition",
		);

		for (const searchFilter of [
			filter,
			eq(prop("patient", "case_name"), literal("Jordan")),
		]) {
			const rejected = await h.runTool(setCaseListFilterTool, {
				moduleUuid: MOD_A,
				surface: "search",
				filter: searchFilter,
			});
			expect(rejected.mutations).toEqual([]);
			expect(rejected.result).toHaveProperty("error");
			expect(h.currentDoc()).toEqual(before);
		}
	});

	it.each([
		[
			"all",
			and(
				hostTextCondition(),
				eq(prop("patient", "case_name"), literal("Jordan")),
			),
		],
		[
			"any",
			or(
				hostTextCondition(),
				eq(prop("patient", "case_name"), literal("Jordan")),
			),
		],
	] as const)(
		// A top-level device list reads the host's restored record wherever the
		// condition compares it (`filterTypeCheck.ts::filterTypeCheck`).
		"keeps a host comparison inside a %s condition on the device list",
		async (_kind, filter) => {
			const h = fixtureWithConfig();
			const saved = await h.runTool(setCaseListFilterTool, {
				moduleUuid: MOD_A,
				surface: "list",
				filter,
			});
			expect(saved.result).toMatchObject({ ok: true, kind: filter.kind });
			expect(saved.mutations).toHaveLength(1);
			const after = h.currentDoc();
			expect(after.modules[MOD_A].caseListConfig).toHaveProperty(
				"filter",
				filter,
			);
			expect(after.modules[MOD_A]).not.toHaveProperty("caseSearchConfig");
		},
	);

	it("rejects the host comparison on a list whose forms appear on the menu above", async () => {
		const base = makeCaseListDoc();
		const h = makeCaseListFixture({
			...base,
			modules: { [MOD_A]: { ...base.modules[MOD_A], formsInMenuAbove: true } },
		});
		const before = h.currentDoc();
		const rejected = await h.runTool(setCaseListFilterTool, {
			moduleUuid: MOD_A,
			surface: "list",
			filter: hostTextCondition(),
		});
		expect(rejected.mutations).toEqual([]);
		expect(rejected.result).toHaveProperty("error");
		expect(h.currentDoc()).toEqual(before);
	});

	it("rejects a third value for the built-in case status", async () => {
		const h = fixtureWithConfig();
		const before = structuredClone(h.currentDoc());

		const result = await h.runTool(setCaseListFilterTool, {
			moduleUuid: MOD_A,
			filter: eq(prop("patient", "status"), literal("active")),
		});

		expect(result.mutations).toEqual([]);
		expect(h.currentDoc()).toEqual(before);
		if (!("error" in result.result)) throw new Error("expected rejection");
		expect(result.result.error).toMatch(
			/only be compared with 'open' or 'closed'/,
		);
	});

	it("persists Nova's canonical standard-property names", async () => {
		const h = fixtureWithConfig();
		const filter = eq(prop("patient", "case_name"), literal("Ada"));

		await h.runTool(setCaseListFilterTool, { moduleUuid: MOD_A, filter });

		expect(h.currentDoc().modules[MOD_A]?.caseListConfig?.filter).toEqual(
			eq(prop("patient", "case_name"), literal("Ada")),
		);
		// The canonical input is stored byte-for-byte; this tool owns no alias
		// or compatibility rewrite for standard property names.
		expect(filter).toEqual(eq(prop("patient", "case_name"), literal("Ada")));
	});

	it("surfaces the predicate kind in the structured result on a set", async () => {
		// Mirrors the atomic-op family's `{ message, uuid }` contract:
		// the SA reads the predicate's discriminator off `result.kind`
		// rather than parsing it back out of the prose message.
		const h = makeCaseListFixture();
		const filter: Expression = eq(prop("patient", "status"), literal("open"));

		const result = await h.runTool(setCaseListFilterTool, {
			moduleUuid: MOD_A,
			filter,
		});
		if ("error" in result.result) {
			throw new Error(`unexpected error: ${result.result.error}`);
		}
		expect(result.result.kind).toBe("eq");
	});

	it("clears the filter when null is passed", async () => {
		// Seed a filter, then null-clear it.
		const baseDoc = makeCaseListDoc();
		const seededDoc = {
			...baseDoc,
			modules: {
				[MOD_A]: {
					...baseDoc.modules[MOD_A],
					caseListConfig: resolveCaseListConfig({
						columns: baseDoc.modules[MOD_A].caseListConfig?.columns ?? [],
						filter: matchAll(),
						searchInputs: [],
					}),
				},
			},
		};

		const h = makeCaseListFixture(seededDoc);
		const result = await h.runTool(setCaseListFilterTool, {
			moduleUuid: MOD_A,
			filter: null,
		});

		const finalConfig = h.currentDoc().modules[MOD_A]?.caseListConfig;
		expect(finalConfig?.filter).toBeUndefined();
		// The schema treats absent as "no filter"; the persisted shape
		// must NOT carry an explicit `filter: undefined` key.
		expect(finalConfig && "filter" in finalConfig).toBe(false);
		// Structured success carries the literal `"cleared"` kind so
		// the SA branches on the outcome without parsing the message.
		if ("error" in result.result) {
			throw new Error(`unexpected error: ${result.result.error}`);
		}
		expect(result.result.kind).toBe("cleared");
	});

	it("keeps an intentional zero-input Search action when its availability rule is cleared", async () => {
		const baseDoc = makeCaseListDoc();
		const existingConfig = baseDoc.modules[MOD_A].caseListConfig;
		if (!existingConfig) throw new Error("fixture case list missing");
		const docShape: BlueprintDocShape = {
			...baseDoc,
			modules: {
				...baseDoc.modules,
				[MOD_A]: {
					...baseDoc.modules[MOD_A],
					caseListConfig: {
						...existingConfig,
						filter: eq(prop("patient", "status"), literal("open")),
					},
					caseSearchConfig: {},
				},
			},
		};
		const doc = settledCopyOf(docShape);

		const h = makeCaseListFixture(doc);
		const result = await h.runTool(setCaseListFilterTool, {
			moduleUuid: MOD_A,
			filter: null,
		});

		expect(result.mutations.map((mutation) => mutation.kind)).toEqual([
			"setCaseListMeta",
		]);
		expect(
			h.currentDoc().modules[MOD_A].caseListConfig?.filter,
		).toBeUndefined();
		expect(h.currentDoc().modules[MOD_A].caseSearchConfig).toEqual({});
		if ("error" in result.result) throw new Error(result.result.error);
		expect(result.result.kind).toBe("cleared");
	});

	it("preserves columns and search inputs when setting filter", async () => {
		const baseDoc = makeCaseListDoc();
		const seededColumn = plainColumn(
			testUuid("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"),
			"case_name",
			"Patient",
			{ sort: { direction: "asc", priority: 0 } },
		);
		const seededInput = simpleSearchInputDef(
			testUuid("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"),
			"name_search",
			"Name",
			"text",
			"case_name",
		);
		const seededDoc = {
			...baseDoc,
			modules: {
				[MOD_A]: {
					...baseDoc.modules[MOD_A],
					caseListConfig: resolveCaseListConfig({
						columns: [seededColumn],
						searchInputs: [seededInput],
					}),
				},
			},
		};

		const filter = matchAll();
		const h = makeCaseListFixture(seededDoc);
		await h.runTool(setCaseListFilterTool, { moduleUuid: MOD_A, filter });

		const finalConfig = h.currentDoc().modules[MOD_A]?.caseListConfig;
		expect(finalConfig?.filter).toEqual(filter);
		expect(finalConfig?.columns).toEqual([seededColumn]);
		expect(finalConfig?.searchInputs).toEqual([seededInput]);
	});

	it("is idempotent — two identical calls produce equivalent final state", async () => {
		const h = makeCaseListFixture();
		const filter = eq(prop("patient", "status"), literal("open"));

		await h.runTool(setCaseListFilterTool, { moduleUuid: MOD_A, filter });
		const afterFirst = structuredClone(h.currentDoc());
		await h.runTool(setCaseListFilterTool, { moduleUuid: MOD_A, filter });

		expect(h.currentDoc()).toEqual(afterFirst);
	});

	it("round-trips a recursive predicate (and/eq/literal/prop)", async () => {
		const h = fixtureWithConfig();
		const filter = and(
			eq(prop("patient", "status"), literal("open")),
			eq(prop("patient", "region"), literal("north")),
		);

		await h.runTool(setCaseListFilterTool, { moduleUuid: MOD_A, filter });

		expect(h.currentDoc().modules[MOD_A]?.caseListConfig?.filter).toEqual(
			filter,
		);
	});

	it("returns the canonical UUID-address error for an unknown module", async () => {
		const h = makeCaseListFixture();
		const result = await h.runTool(setCaseListFilterTool, {
			moduleUuid: testUuid("unknown-module"),
			filter: null,
		});

		expect(result.mutations).toEqual([]);
		if (!("error" in result.result)) {
			throw new Error("expected error result");
		}
		expect(result.result.error).toContain("No module with UUID");
	});
});
