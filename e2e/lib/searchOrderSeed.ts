import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, type ModuleSpec } from "@/lib/__tests__/docHelpers";
import {
	type BlueprintDoc,
	calculatedColumn,
	columnSort,
	plainColumn,
	simpleSearchInputDef,
	tileCell,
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

// A deferred Code makes Quick Filter read sort text. The first case
// exposes a failed comparison on one list and an empty field on the other.
function deferredVisits(platform: "web" | "android"): ModuleSpec {
	const { caseType } = SEARCH_ORDER_SEED;
	const web = platform === "web";
	const name = prop(caseType, "case_name");
	const first = eq(name, literal("East 01"));
	return {
		name: web ? "Clinic visits" : "Clinic codes",
		caseType,
		caseListMenuItem: {},
		caseSearchConfig: {},
		caseListConfig: {
			optimizations: true,
			tile: {},
			columns: [
				plainColumn(testUuid(`${platform}-visit-name`), "case_name", "Name", {
					tile: tileCell(0, 0, 12, 1),
					...(web && { sort: columnSort("asc", 0) }),
				}),
				{
					...calculatedColumn(
						testUuid(`${platform}-visit-code`),
						"Code",
						term(prop(caseType, "clinic")),
						{ tile: tileCell(0, 1, 12, 1) },
					),
					loadBehavior: "defer",
				},
			],
			calculatedSorts: [
				{
					uuid: testUuid(`${platform}-visit-sort`),
					label: "Next visit",
					priority: web ? 1 : 0,
					direction: "asc",
					comparator: "text",
					expression: {
						kind: "call",
						fn: "sleep",
						args: [
							web
								? ifExpr(first, term(literal(-1)), term(literal(0)))
								: term(literal(0)),
							web ? term(name) : ifExpr(first, term(literal("")), term(name)),
						],
					},
				},
			],
			searchInputs: web
				? [
						// A distinct prompt key emits an explicit equality, so
						// this Search needs no destination's matching settings.
						simpleSearchInputDef(
							testUuid("visit-clinic"),
							"clinic_query",
							"Clinic",
							"text",
							"clinic",
						),
					]
				: [],
		},
	};
}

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
			deferredVisits("web"),
			deferredVisits("android"),
		],
	});
}
