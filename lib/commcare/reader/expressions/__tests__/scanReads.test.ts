/**
 * What the expressions of an app read, from their syntax before any is
 * bound. The failures this holds: a case property declared twice or out of
 * code-unit order; one whose case type the syntax does not fix declared on
 * a guess; a property of the case a menu above chose, read in a form's own
 * slot, left undeclared; a `location_data` slug missing from the reads; a tag
 * the catalog lacks missing; a table a form only declares taken for a read; a
 * step of a path taken for a property of its own. And of the reading built on
 * the scan: a declared property no held slot reads left in the document; one
 * a held slot reads dropped from it; a tag the catalog lacks missing from
 * `unreadTables`, or a tag only declared listed there.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import {
	childCreate,
	OP,
	own,
	placementFixture,
	read,
	U,
} from "@/lib/commcare/__tests__/placementFixture";
import { slotContext } from "@/lib/domain/expression/context";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import type { Expression, SlotContextRef } from "@/lib/domain/expression/types";
import { calculatedColumn } from "@/lib/domain/modules";
import { readExpressions } from "../index";
import { scanReads } from "../scanReads";
import {
	fieldNamed,
	onlyForm,
	readEnv,
	registration,
} from "./expressionReadFixture";

function doc() {
	return buildDoc({
		caseTypes: [
			{ name: "household", properties: [] },
			{ name: "patient", parent_type: "household", properties: [] },
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: { columns: [], searchInputs: [] },
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [
							f({
								kind: "single_select",
								id: "group_choice",
								label: "Household",
								optionsSource: {
									kind: "cases",
									caseType: "household",
									labelProperty: "case_name",
								},
							}),
							f({ kind: "text", id: "q1", label: "Q1" }),
							f({ kind: "hidden", id: "total" }),
							f({ kind: "hidden", id: "matches" }),
						],
					},
				],
			},
		],
	});
}

const OWN =
	"instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/case_id]";
const CASES = "instance('casedb')/casedb/case";
const SESSION = "instance('commcaresession')/session/data";

describe("the scan of an app's expressions", () => {
	it("binds a question's conditions and calculations to the case identified across all predicates", () => {
		const app = doc();
		const question = (
			id: string,
			slot: "calculate" | "relevant",
			text: string,
		) =>
			registration(
				app,
				{ entity: "field", uuid: fieldNamed(app, id), slot },
				text,
			);
		const reading = readExpressions(
			app,
			[
				question("total", "calculate", `count(${OWN}[@status = 'open']/flag)`),
				question(
					"matches",
					"calculate",
					`count(${CASES}[('household') = (@case_type)][shade = 'amber'])`,
				),
				question(
					"q1",
					"relevant",
					`count(${CASES}[${SESSION}/case_id = (@case_id)][active = 'yes']) > 0`,
				),
			],
			readEnv(),
		);
		expect(reading.bound).not.toContain(undefined);
		expect(reading.declaredProperties).toEqual([
			{ caseType: "household", property: "shade" },
			{ caseType: "patient", property: "active" },
			{ caseType: "patient", property: "flag" },
		]);
	});

	it("scopes a nested query separately from the row identified by a conjoined, aliased session path", () => {
		const app = doc();
		const cases = "instance('cases')/casedb/case";
		const key = "instance('session')/session/data/case_id";
		const nested = `count(${cases}[@case_type = 'household'][zone = 'east']) > 0`;
		const relevant: SlotContextRef = {
			entity: "field",
			uuid: fieldNamed(app, "q1"),
			slot: "relevant",
		};
		const scanned = scanReads(
			[
				registration(
					app,
					relevant,
					`count(${cases}[active = 'yes' and ((@case_id) = (${key}) and (${nested}))]/score) > 0`,
				),
			],
			app,
			readEnv({
				instanceSources: new Map([
					[
						onlyForm(app),
						new Map([
							["cases", "jr://instance/casedb"],
							["session", "jr://instance/session"],
						]),
					],
				]),
			}),
		);
		expect(scanned.caseProperties).toEqual([
			{ caseType: "household", property: "zone" },
			{ caseType: "patient", property: "active" },
			{ caseType: "patient", property: "score" },
		]);
	});

	it("distinguishes a case choice from a property of the candidate with the same spelling", () => {
		const app = doc();
		const relevant: SlotContextRef = {
			entity: "field",
			uuid: fieldNamed(app, "q1"),
			slot: "relevant",
		};
		const byId = (value: string) =>
			registration(
				app,
				relevant,
				`count(${CASES}[zone = 'east' and (@case_id = ${value})]) > 0`,
			);
		const reading = readExpressions(
			app,
			[byId("/data/group_choice")],
			readEnv(),
		);
		expect(reading.bound[0]).toBeDefined();
		expect(reading.declaredProperties).toEqual([
			{ caseType: "household", property: "zone" },
		]);
		expect(
			scanReads([byId("group_choice")], app, readEnv()).caseProperties,
		).toEqual([]);
	});

	it("reads the ID a registration allocates as a key of its own type", () => {
		const { doc: app } = placementFixture("registration", {
			operations: () => [own({ name: read("name") })],
		});
		const relevant: SlotContextRef = {
			entity: "field",
			uuid: U("name"),
			slot: "relevant",
		};
		const reading = readExpressions(
			app,
			[
				registration(
					app,
					relevant,
					`count(${CASES}[(@case_id) = ${SESSION}/case_id_new_patient_0][token = 'ready']) > 0`,
				),
			],
			readEnv(),
		);
		expect(reading.bound[0]).toBeDefined();
		expect(reading.declaredProperties).toEqual([
			{ caseType: "patient", property: "token" },
		]);
	});

	it("keeps the exact child create as the key of a query without assuming it has a restored row", () => {
		const { doc: app } = placementFixture("followup", {
			operations: (form) => [
				own(),
				childCreate("first", form),
				childCreate("second", form),
			],
		});
		const relevant: SlotContextRef = {
			entity: "field",
			uuid: U("name"),
			slot: "relevant",
		};
		const reading = readExpressions(
			app,
			[
				registration(
					app,
					relevant,
					`count(${CASES}[@case_id = ${SESSION}/case_id_new_kid_1]/token) > 0`,
				),
			],
			readEnv(),
		);
		expect(reading.declaredProperties).toEqual([
			{ caseType: "kid", property: "token" },
		]);
		expect(reading.bound[0]).toMatchObject({
			kind: "gt",
			left: {
				kind: "count",
				via: {
					kind: "project",
					of: {
						where: [
							{
								right: {
									term: {
										kind: "session-datum",
										datum: {
											kind: "new-child-case",
											caseType: "kid",
											operation: OP("second"),
										},
									},
								},
							},
						],
					},
				},
			},
		});
	});

	it("does not assign an unknown ID or conflicting row types to the form's case", () => {
		const app = doc();
		const relevant: SlotContextRef = {
			entity: "field",
			uuid: fieldNamed(app, "q1"),
			slot: "relevant",
		};
		const scanned = scanReads(
			[
				"[(@case_id) = /data/q1 and active = 'yes']",
				`[${SESSION}/missing = @case_id][zone = 'east']`,
				"[@case_type = 'patient']['household' = @case_type]",
			].map((where) =>
				registration(app, relevant, `count(${CASES}${where}/score) > 0`),
			),
			app,
			readEnv(),
		);
		expect(scanned.caseProperties).toEqual([]);
	});

	it("keeps an undeclared case type outside the catalog", () => {
		const app = doc();
		const relevant: SlotContextRef = {
			entity: "field",
			uuid: fieldNamed(app, "q1"),
			slot: "relevant",
		};
		const reading = readExpressions(
			app,
			[
				registration(
					app,
					relevant,
					`count(${CASES}[('absent') = (@case_type)][token = 'ready']) > 0`,
				),
			],
			readEnv(),
		);
		expect(reading.bound[0]).toBeUndefined();
		expect(reading.doc.caseTypes).toEqual(app.caseTypes);
	});

	it("declares each property a fixed case type reads, once, in code-unit order", () => {
		const app = doc();
		const moduleUuid = app.moduleOrder[0] as (typeof app.moduleOrder)[number];
		const relevant: SlotContextRef = {
			entity: "field",
			uuid: fieldNamed(app, "q1"),
			slot: "relevant",
		};
		const filter: SlotContextRef = {
			entity: "module",
			uuid: moduleUuid,
			slot: "case_list_filter",
		};
		const scanned = scanReads(
			[
				registration(app, relevant, `${OWN}/zeta = 'a' and ${OWN}/alpha = 'b'`),
				registration(
					app,
					relevant,
					`count(instance('casedb')/casedb/case[@case_type = 'household'][Beta = 'x']/visits) > 0`,
				),
				registration(
					app,
					relevant,
					`instance('casedb')/casedb/case[@case_id = ${OWN}/index/parent]/village = 'x'`,
				),
				registration(app, filter, "gamma = 'y' and zeta = 'z'"),
				registration(app, relevant, `${OWN}/zeta = 'again'`),
				// No case type fixes this one: the case is another menu's.
				registration(
					app,
					relevant,
					"instance('casedb')/casedb/case[@case_id = /data/q1]/untyped = 'x'",
				),
			],
			app,
			readEnv(),
		);
		expect(scanned.caseProperties).toEqual([
			{ caseType: "household", property: "Beta" },
			{ caseType: "household", property: "village" },
			{ caseType: "household", property: "visits" },
			{ caseType: "patient", property: "alpha" },
			{ caseType: "patient", property: "gamma" },
			{ caseType: "patient", property: "zeta" },
		]);
	});

	it("declares a property a query of every case reads on the slot's own type, and a case keyed on the own case's id on that case's", () => {
		const app = doc();
		const relevant: SlotContextRef = {
			entity: "field",
			uuid: fieldNamed(app, "q1"),
			slot: "relevant",
		};
		const scanned = scanReads(
			[
				registration(
					app,
					relevant,
					"count(instance('casedb')/casedb/case[tag = 'x']) > 0",
				),
				registration(
					app,
					relevant,
					`instance('casedb')/casedb/case[@case_id = ${OWN}/@case_id]/score = 'y'`,
				),
				// Typed by a read above, so the query of every case names no
				// other type.
				registration(
					app,
					relevant,
					"count(instance('casedb')/casedb/case[score = 'z']) > 0",
				),
			],
			app,
			readEnv(),
		);
		expect(scanned.caseProperties).toEqual([
			{ caseType: "patient", property: "score" },
			{ caseType: "patient", property: "tag" },
		]);
	});

	it("declares a property of the case a menu above chose on its type, read in a form's display condition", () => {
		const app = buildDoc({
			caseTypes: [
				{ name: "household", properties: [] },
				{ name: "patient", parent_type: "household", properties: [] },
			],
			modules: [
				{
					uuid: "scan-households",
					name: "Households",
					caseType: "household",
					caseListConfig: { columns: [], searchInputs: [] },
					forms: [{ name: "Check", type: "followup", fields: [] }],
				},
				{
					name: "Patients",
					caseType: "patient",
					parentCaseModuleUuid: "scan-households",
					caseListConfig: { columns: [], searchInputs: [] },
					forms: [
						{
							uuid: "scan-visit",
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "q1", label: "Q1" })],
						},
					],
				},
			],
		});
		const display: SlotContextRef = {
			entity: "form",
			uuid: testUuid("scan-visit"),
			slot: "form_display_condition",
		};
		const scanned = scanReads(
			[
				registration(
					app,
					display,
					"instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/parent_id]/village = 'x'",
				),
			],
			app,
			readEnv(),
		);
		expect(scanned.caseProperties).toEqual([
			{ caseType: "household", property: "village" },
		]);
	});

	it.each([true, false])(
		"collects only the place properties of the actual source, flat=%s",
		(flatPlaces) => {
			const app = doc();
			const form = onlyForm(app);
			const relevant: SlotContextRef = {
				entity: "field",
				uuid: fieldNamed(app, "q1"),
				slot: "relevant",
			};
			const scanned = scanReads(
				[
					registration(
						app,
						relevant,
						"instance('locations')/locations/location[@id = /data/q1]/location_data/zone = 'x'",
					),
					registration(
						app,
						relevant,
						"instance('locations')/locations/location[location_data/area = 'n']/@id = /data/q1",
					),
				],
				app,
				readEnv({
					instanceSources: new Map([
						[
							form,
							new Map([
								["crops", "jr://fixture/item-list:crops"],
								[
									"locations",
									flatPlaces
										? "jr://fixture/locations"
										: "jr://instance/session",
								],
							]),
						],
					]),
				}),
			);
			expect(scanned.locationDataSlugs).toEqual(
				flatPlaces ? ["area", "zone"] : [],
			);
			// The form declares the table and nothing of it reads its id.
			expect(scanned.lookupTags).toEqual([]);
			expect(scanned.declaredLookupTags).toEqual(["crops"]);
		},
	);

	it("reads a table by the id its form declares it under, or by its item-list id", () => {
		const app = doc();
		const form = onlyForm(app);
		const relevant: SlotContextRef = {
			entity: "field",
			uuid: fieldNamed(app, "q1"),
			slot: "relevant",
		};
		const scanned = scanReads(
			[
				registration(
					app,
					relevant,
					"count(instance('item-list:shadow')/crops_list/crops) > 0",
				),
				registration(
					app,
					relevant,
					"count(instance('item-list:soils')/soils_list/soils) > 0",
				),
			],
			app,
			readEnv({
				instanceSources: new Map([
					[
						form,
						new Map([
							["item-list:shadow", "jr://fixture/item-list:crops"],
							["item-list:seeds", "jr://fixture/item-list:seeds"],
						]),
					],
				]),
			}),
		);
		expect(scanned.lookupTags).toEqual(["crops", "soils"]);
		expect(scanned.declaredLookupTags).toEqual(["seeds"]);
	});
});

describe("the reading built on the scan", () => {
	it("keeps a declared property a held slot reads and drops the rest", () => {
		const app = doc();
		const relevant: SlotContextRef = {
			entity: "field",
			uuid: fieldNamed(app, "q1"),
			slot: "relevant",
		};
		const reading = readExpressions(
			app,
			[
				registration(app, relevant, `${OWN}/alpha = 'b'`),
				// Core answers no `normalize-space`, so this slot is not held,
				// and nothing else reads `omega`.
				registration(
					app,
					relevant,
					`${OWN}/omega = 'a' and normalize-space(/data/q1) = ''`,
				),
			],
			readEnv(),
		);
		expect(reading.bound[0]).toBeDefined();
		expect(reading.bound[1]).toBeUndefined();
		expect(reading.declaredProperties).toEqual([
			{ caseType: "patient", property: "alpha" },
		]);
		const patient = reading.doc.caseTypes?.find(
			(type) => type.name === "patient",
		);
		const names = patient?.properties.map((property) => property.name) ?? [];
		expect(names).toContain("alpha");
		expect(names).not.toContain("omega");
	});

	it("keeps a declared property of the case a held relation read reaches", () => {
		const column = testUuid("scan-relation-column");
		const app = buildDoc({
			caseTypes: [
				{
					name: "household",
					properties: [{ name: "size", label: "Size", data_type: "int" }],
				},
				{ name: "patient", parent_type: "household", properties: [] },
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: {
						columns: [
							calculatedColumn(column, "Village", {
								kind: "term",
								term: { kind: "literal", value: "" },
							}),
						],
						searchInputs: [],
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "q1", label: "Q1" })],
						},
					],
				},
			],
		});
		const ref: SlotContextRef = {
			entity: "module",
			uuid: app.moduleOrder[0] as (typeof app.moduleOrder)[number],
			slot: "case_list_column_expression",
			member: { columnUuid: column },
		};
		const reading = readExpressions(
			app,
			[
				registration(
					app,
					ref,
					"instance('casedb')/casedb/case[@case_id = current()/index/parent and @case_type = 'household']/village",
				),
			],
			readEnv(),
		);
		// The read names the patient it walks from; the property is the
		// household's.
		expect(reading.bound[0]).toMatchObject({
			kind: "term",
			term: { kind: "prop", property: "village" },
		});
		expect(reading.declaredProperties).toEqual([
			{ caseType: "household", property: "village" },
		]);
		const household = reading.doc.caseTypes?.find(
			(type) => type.name === "household",
		);
		expect(household?.properties.map((property) => property.name)).toEqual([
			"size",
			"village",
		]);
		const context = slotContext(reading.doc, ref, new Map());
		if (context === undefined) throw new Error("The column is not held.");
		expect(
			checkExpression(reading.bound[0] as Expression, context).errors,
		).toEqual([]);
	});

	it("lists a table the form declares and the catalog lacks as declared until an expression reads it", () => {
		const app = doc();
		const relevant: SlotContextRef = {
			entity: "field",
			uuid: fieldNamed(app, "q1"),
			slot: "relevant",
		};
		const env = readEnv({
			instanceSources: new Map([
				[onlyForm(app), new Map([["crops", "jr://fixture/item-list:crops"]])],
			]),
		});
		const declared = readExpressions(
			app,
			[registration(app, relevant, "/data/q1 = 'x'")],
			env,
		);
		expect(declared.unreadTables).toEqual([]);
		expect(declared.declaredTables).toEqual(["crops"]);
		const read = readExpressions(
			app,
			[
				registration(
					app,
					relevant,
					"count(instance('crops')/crops_list/crops) > 0",
				),
			],
			env,
		);
		expect(read.unreadTables).toEqual(["crops"]);
		expect(read.declaredTables).toEqual([]);
	});
});
