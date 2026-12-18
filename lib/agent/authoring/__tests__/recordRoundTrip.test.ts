import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import {
	ancestorPath,
	eq,
	ifExpr,
	input,
	literal,
	now,
	prop,
	relationStep,
	term,
	today,
} from "@/lib/domain/expression";
import {
	calculatedColumn,
	hiddenSearchInputDef,
	idMappingColumn,
	simpleSearchInputDef,
} from "@/lib/domain/modules";
import { expressionSlotValues } from "@/lib/domain/referenceSlots";
import { settledCopyOf } from "@/lib/domain/settled";
import { AuthoringScope } from "../bindings";
import { parseQueryValue } from "../queryExpressions";
import { recordDialectRoundTrip, recordSlotScope } from "../recordRoundTrip";

const menu = testUuid("visits");
const owner = { entity: "module", uuid: menu } as const;

it("keeps comparison hints on their own display branch and resolves Search by the current prompt name", () => {
	const hidden = hiddenSearchInputDef(
		testUuid("code"),
		"code",
		"Code",
		term(literal("x")),
	);
	const parent = simpleSearchInputDef(
		testUuid("clinic"),
		"clinic",
		"Clinic",
		"text",
		"village",
		{
			matching: "project-space",
			via: ancestorPath(relationStep("host", "visit")),
		},
	);
	const comparison = eq(now(), today());
	const ordinary = ifExpr(
		{ ...comparison, heldCoreComparison: true },
		term(input(hidden.uuid)),
		term(literal("other")),
	);
	const result = ifExpr(
		comparison,
		term(input(parent.uuid)),
		term(literal("other")),
	);
	const columnUuid = testUuid("where");
	const doc = buildDoc({
		modules: [
			{
				uuid: menu,
				name: "Visits",
				caseType: "visit",
				caseListConfig: {
					columns: [
						{
							...calculatedColumn(columnUuid, "Where", ordinary),
							searchResultCalculation: { expression: result },
						},
					],
					searchInputs: [hidden, parent],
				},
			},
		],
	});
	const ref = {
		...owner,
		slot: "case_list_column_expression",
		member: { columnUuid },
	} as const;
	const results = {
		...ref,
		member: { columnUuid, branch: "search-result" },
	} as const;
	const tables = new Map();
	expect(recordDialectRoundTrip(doc, ref, ordinary, tables)).toBeUndefined();
	expect(recordDialectRoundTrip(doc, results, result, tables)).toBeUndefined();
	expect(recordDialectRoundTrip(doc, results, ordinary, tables)).toBe(
		"round-trip",
	);
	const scope = recordSlotScope(doc, results, tables);
	if (!scope) throw new Error("Missing Results scope.");
	expect(parseQueryValue("#search/clinic", scope)).toEqual(
		term(input(parent.uuid)),
	);
	expect(scope.resolveSearchInput("host/village")).toBeUndefined();
	const edited = editDoc(doc, (draft) => {
		const list = draft.modules[menu].caseListConfig;
		if (!list) throw new Error("Missing visit list.");
		list.searchInputs[1].name = "area";
	});
	const renamed = recordSlotScope(edited, results, tables);
	expect(renamed?.resolveSearchInput("area")).toBe(parent.uuid);
	expect(renamed?.resolveSearchInput("clinic")).toBeUndefined();
	expect(scope.resolveSearchInput("clinic")).toBe(parent.uuid);
	expect(
		recordDialectRoundTrip(edited, results, result, tables),
	).toBeUndefined();
});

it("keeps IDs unambiguous and follows changes to the declarations prepared for an edit", () => {
	const first = testUuid("first");
	const second = testUuid("second");
	const inputs = [{ uuid: first, name: "district" }];
	const scope = new AuthoringScope({ doc: buildDoc({ modules: [] }), inputs });
	expect(scope.resolveSearchInput("district")).toBe(first);
	inputs.push({ uuid: second, name: "district" });
	expect(scope.resolveSearchInput("district")).toBeUndefined();
	expect(scope.resolveSearchInput(second)).toBe(second);
	inputs[1].name = "region";
	expect(scope.resolveSearchInput("district")).toBe(first);
	expect(scope.reference(input(second))).toBe("#search/region");
});

it("checks both display formulas, sorts, mapping rows and hidden fields without scanning the menu per slot", () => {
	function visits(size: number) {
		const searchInputs = Array.from({ length: size }, (_, index) =>
			hiddenSearchInputDef(
				testUuid(`prompt-${index}`),
				`code_${index}`,
				`Code ${index}`,
				term(literal("x")),
			),
		);
		const columns = searchInputs.map((prompt, index) => ({
			...calculatedColumn(
				testUuid(`column-${index}`),
				prompt.label,
				term(literal(index)),
			),
			searchResultCalculation: { expression: term(input(prompt.uuid)) },
		}));
		const mapping = idMappingColumn(
			testUuid("mapping"),
			"case_name",
			"Name",
			searchInputs.map((prompt, index) => ({
				uuid: testUuid(`row-${index}`),
				label: prompt.name,
				when: eq(prop("visit", "case_name"), literal(prompt.name)),
			})),
		);
		const calculatedSorts = searchInputs.map((_, priority) => ({
			uuid: testUuid(`order-${priority}`),
			expression: term(literal(priority)),
			direction: "asc" as const,
			priority,
		}));
		const doc = buildDoc({
			caseTypes: [{ name: "visit", properties: [] }],
			modules: [
				{
					uuid: menu,
					name: "Visits",
					caseType: "visit",
					caseListConfig: {
						columns: [...columns, mapping],
						searchInputs,
						calculatedSorts,
					},
				},
			],
		});
		const list = doc.modules[menu].caseListConfig;
		if (!list?.calculatedSorts) throw new Error("Missing visit list.");
		let reads = 0;
		function count<T>(rows: T[]) {
			return new Proxy(rows, {
				get(target, key, receiver) {
					if (typeof key === "string" && /^\d+$/.test(key)) reads++;
					return Reflect.get(target, key, receiver);
				},
			});
		}
		const measured = settledCopyOf({
			...doc,
			modules: {
				...doc.modules,
				[menu]: {
					...doc.modules[menu],
					caseListConfig: {
						...list,
						columns: count(list.columns),
						calculatedSorts: count(list.calculatedSorts),
						searchInputs: count(list.searchInputs),
					},
				},
			},
		});
		const slots = expressionSlotValues(doc, owner);
		expect(slots).toHaveLength(5 * size);
		const tables = new Map();
		reads = 0;
		for (const { ref, expression } of slots) {
			expect(
				recordSlotScope(measured, ref, tables)?.currentRecordExpression,
			).toBe(expression);
			expect(
				recordDialectRoundTrip(measured, ref, expression, tables),
			).toBeUndefined();
		}
		expect(reads).toBeGreaterThan(0);
		return reads;
	}
	expect(visits(32)).toBeLessThanOrEqual(5 * visits(8));
});
