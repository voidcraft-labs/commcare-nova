import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import {
	type BlueprintDoc,
	columnSort,
	plainColumn,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	concat,
	eq,
	ifExpr,
	literal,
	prop,
	term,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";

// Two pages within one Search response. The west clinic always comes
// first in Visit order and last by Name, whatever each patient draws.
export const SEARCH_ORDER_SEED = {
	appName: "Smoke search order",
	moduleName: "Patients",
	caseType: "patient",
	patients: ["East", "West"].flatMap((clinic) =>
		Array.from({ length: 32 }, (_, index) => ({
			name: `${clinic} ${String(index + 1).padStart(2, "0")}`,
			clinic,
		})),
	),
};

export function buildSearchOrderBlueprint(appId: string): BlueprintDoc {
	const { appName, moduleName, caseType } = SEARCH_ORDER_SEED;
	return buildDoc({
		appId,
		appName,
		caseTypes: [
			{
				name: caseType,
				properties: [
					{ name: "clinic", label: proseText("Clinic"), data_type: "text" },
				],
			},
		],
		modules: [
			{
				name: moduleName,
				caseType,
				caseListMenuItem: {},
				caseListConfig: {
					columns: [
						plainColumn(testUuid("search-order-name"), "case_name", "Name", {
							visibleInDetail: true,
							sort: columnSort("asc", 1),
						}),
					],
					calculatedSorts: [
						{
							uuid: testUuid("search-order-draw"),
							label: "Visit order",
							direction: "asc",
							priority: 0,
							comparator: "text",
							expression: ifExpr(
								eq(prop(caseType, "clinic"), literal("West")),
								concat(term(literal("A")), {
									kind: "call",
									fn: "random",
									args: [],
								}),
								concat(term(literal("B")), {
									kind: "call",
									fn: "uuid",
									args: [],
								}),
							),
						},
					],
					searchInputs: [
						simpleSearchInputDef(
							testUuid("search-order-input"),
							"patient_name",
							"Patient name",
							"text",
							"case_name",
						),
					],
				},
				caseSearchConfig: {},
			},
		],
	});
}
