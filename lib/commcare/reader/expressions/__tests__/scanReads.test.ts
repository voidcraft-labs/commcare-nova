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
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import {
	childCreate,
	OP,
	own,
	placementFixture,
	read,
	U,
} from "@/lib/commcare/__tests__/placementFixture";
import { parseFormExpression } from "@/lib/commcare/xpath/expressionAst";
import {
	count,
	eq,
	literal,
	prop,
	term,
} from "@/lib/domain/expression/builders";
import { slotContext } from "@/lib/domain/expression/context";
import { checkExpression, typeOf } from "@/lib/domain/expression/typeChecker";
import type { Expression, SlotContextRef } from "@/lib/domain/expression/types";
import { calculatedColumn } from "@/lib/domain/modules";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "../../index";
import { readExpressions } from "../index";
import { readingScope } from "../readExpression";
import { scanReads } from "../scanReads";
import {
	fieldNamed,
	onlyForm,
	readEnv,
	registration,
} from "./expressionReadFixture";

function doc(includeParentRepeat = false) {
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
							...(includeParentRepeat
								? [
										f({
											kind: "repeat",
											id: "homes",
											repeat_mode: "query_bound",
											data_source: { ids_query: PARENT_IDS },
											children: [
												f({ kind: "text", id: "address", label: "Address" }),
											],
										}),
									]
								: []),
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
const PARENT_IDS = `${CASES}[@case_type = 'patient']/index/parent`;

describe("the scan of an app's expressions", () => {
	async function selectedPatientQuery(predicates: string) {
		const app = buildDoc({
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						selection: { kind: "multiple", maximum: 10 },
					},
					forms: [
						{
							name: "Batch visit",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
			],
		});
		const source = exportedBody(app, {
			xml: (xml) =>
				xml
					.replace(
						"</instance>",
						'</instance><instance id="casedb" src="jr://instance/casedb"/>' +
							'<instance id="picked" src="jr://instance/selected-entities/selected_cases"/>',
					)
					.replace(
						'nodeset="/data/note"',
						`nodeset="/data/note" relevant="count(${CASES}${predicates}) > 0"`,
					),
		});
		return readHqApp(await inputFor(source));
	}

	it("imports a flag read from the second patient selected under a local instance name", async () => {
		// No form writes flag. The second selected ID supplies its type.
		const result = await selectedPatientQuery(
			"[instance('picked')/results/value[2] = @case_id][flag = 'yes']",
		);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(result.defects).toEqual([]);
		const read = result.draft.doc;
		const [module] = read.moduleOrder;
		expect(read.modules[module].caseType).toBe("patient");
		expect(
			read.caseTypes?.find((type) => type.name === "patient")?.properties,
		).toContainEqual(expect.objectContaining({ name: "flag" }));
		const second: Expression = {
			kind: "filtered-nodes",
			of: { kind: "selected-cases", module },
			where: [term(literal(2))],
		};
		expect(read.fields[fieldNamed(read, "note")]).toMatchObject({
			relevant: {
				kind: "gt",
				left: count({
					kind: "cases",
					source: "casedb",
					where: [
						eq(second, prop("patient", "case_id")),
						eq(prop("patient", "flag"), literal("yes")),
					],
				}),
			},
		});
	});

	it("keeps the chosen patient's children under count without declaring a wildcard property", async () => {
		const row = "[instance('picked')/results/value[2] = @case_id]";
		const reading = await selectedPatientQuery(`${row}[count(*) > 5]/*`);
		if (reading.kind !== "read")
			throw new Error(JSON.stringify(reading.findings));
		expect(reading.defects).toEqual([]);
		const app = reading.draft.doc;
		const children = { kind: "choice-row-node", detail: "children" };
		expect(app.fields[fieldNamed(app, "note")]).toMatchObject({
			relevant: {
				kind: "gt",
				left: {
					kind: "count",
					via: {
						kind: "project",
						of: {
							kind: "cases",
							source: "casedb",
							where: [
								{ kind: "eq" },
								{
									kind: "gt",
									left: {
										kind: "count",
										via: { kind: "term", term: children },
									},
								},
							],
						},
						value: children,
					},
				},
			},
		});
		expect(
			app.caseTypes?.flatMap((type) => type.properties.map((p) => p.name)),
		).not.toContain("*");
		expect(await selectedPatientQuery(`${row}[* = 'single']`)).toMatchObject({
			kind: "account",
			defects: [],
			findings: [{ detail: { reason: "parse:wildcard" } }],
		});
	});

	it("refuses the whole selected patient list as one case ID", async () => {
		const result = await selectedPatientQuery(
			"[@case_id = instance('picked')/results/value]",
		);
		expect(result).toMatchObject({
			kind: "account",
			defects: [],
			findings: [{ detail: { reason: "many-values:selected-cases" } }],
		});
	});

	it("imports a patient query of the household named by its parent ID", async () => {
		const app = buildDoc({
			caseTypes: [
				{ name: "household", properties: [] },
				{ name: "patient", parent_type: "household", properties: [] },
			],
			modules: [
				{
					uuid: "index-households",
					name: "Households",
					caseType: "household",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Check",
							type: "followup",
							fields: [f({ kind: "text", id: "summary", label: "Summary" })],
						},
					],
				},
				{
					name: "Patients",
					caseType: "patient",
					parentCaseModuleUuid: "index-households",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({
									kind: "hidden",
									id: "patient_name",
									calculate: {
										kind: "term",
										term: {
											kind: "form-case",
											caseType: "patient",
											property: "case_name",
										},
									},
								}),
								f({ kind: "hidden", id: "joined", calculate: "424242" }),
								f({ kind: "hidden", id: "separate", calculate: "424243" }),
								f({
									kind: "repeat",
									id: "homes",
									repeat_mode: "query_bound",
									data_source: { ids_query: PARENT_IDS },
									children: [
										f({ kind: "hidden", id: "in_area", calculate: "424244" }),
										f({ kind: "text", id: "address", label: "Address" }),
									],
								}),
								f({ kind: "text", id: "notes", label: "Notes" }),
							],
						},
					],
				},
			],
		});
		const key = `${OWN}/index/parent`;
		const source = exportedBody(app, {
			xml: (xml) =>
				xml
					.replace(
						'calculate="424242"',
						`calculate="count(${CASES}[@case_id = ${key} and village = 'north'])"`,
					)
					.replace(
						'calculate="424243"',
						`calculate="count(${CASES}[village = 'north'][(${key}) = (@case_id)]/village)"`,
					)
					.replace(
						'calculate="424244"',
						`calculate="count(${CASES}[@case_id = current()/../@id and district = 'east'])"`,
					),
		});
		const reading = readHqApp(await inputFor(source));
		if (reading.kind !== "read")
			throw new Error(JSON.stringify(reading.findings));
		expect(reading.defects).toEqual([]);
		const result = reading.draft.doc;
		const parent = {
			kind: "project",
			value: { kind: "case-index", caseType: "patient", identifier: "parent" },
		};
		const village = {
			kind: "prop",
			caseType: "household",
			property: "village",
		};
		expect(result.fields[fieldNamed(result, "joined")]).toMatchObject({
			calculate: {
				kind: "count",
				via: {
					kind: "cases",
					where: [
						{
							kind: "and",
							clauses: [{ right: parent }, { left: { term: village } }],
						},
					],
				},
			},
		});
		expect(result.fields[fieldNamed(result, "separate")]).toMatchObject({
			calculate: {
				kind: "count",
				via: {
					kind: "project",
					value: village,
					of: {
						where: [{ left: { term: village } }, { left: parent }],
					},
				},
			},
		});
		const homes = fieldNamed(result, "homes");
		expect(result.fields[homes]).toMatchObject({
			data_source: { ids_query: parent },
		});
		expect(result.fields[fieldNamed(result, "in_area")]).toMatchObject({
			calculate: {
				kind: "count",
				via: {
					kind: "cases",
					where: [
						{
							kind: "and",
							clauses: [
								{
									right: {
										term: {
											kind: "repeat-row",
											repeat: homes,
											attribute: "id",
										},
									},
								},
								{
									left: {
										term: {
											kind: "prop",
											caseType: "household",
											property: "district",
										},
									},
								},
							],
						},
					],
				},
			},
		});
		const patient = result.caseTypes?.find((type) => type.name === "patient");
		for (const name of ["village", "district"])
			expect(patient?.properties).not.toContainEqual(
				expect.objectContaining({ name }),
			);
	});

	it("keeps a standalone parent ID's owner and returns the ID of the reached type", () => {
		const app = doc();
		const slot: SlotContextRef = {
			entity: "field",
			uuid: fieldNamed(app, "total"),
			slot: "calculate",
		};
		const reading = readExpressions(
			app,
			[registration(app, slot, `${OWN}/index/parent`)],
			readEnv(),
		);
		const value = reading.bound[0];
		const context = slotContext(reading.doc, slot, new Map());
		if (!context || !value) throw new Error("Missing parent ID");
		expect(value).toMatchObject({
			kind: "project",
			value: { kind: "case-index", identifier: "parent", caseType: "patient" },
		});
		expect(typeOf(value, context)?.caseIdOf).toBe("household");
		expect(reading.declaredProperties).toEqual([]);
	});

	it.each(["unknown", "ambiguous"])(
		"reads the actual parent's village without assigning a type to an %s destination",
		(kind) => {
			const app = produce(doc(true), (draft) => {
				draft.caseTypes = [
					{ name: "household", properties: [] },
					{ name: "office", properties: [] },
					{
						name: "patient",
						properties: [],
						relations:
							kind === "unknown"
								? []
								: [
										{ identifier: "parent", targetType: "household" },
										{ identifier: "parent", targetType: "office" },
									],
					},
				];
			});
			const slot: SlotContextRef = {
				entity: "field",
				uuid: fieldNamed(app, "q1"),
				slot: "relevant",
			};
			const key = `${OWN}/index/parent`;
			const pending = registration(
				app,
				slot,
				`count(${CASES}[@case_id = ${key} and village = 'north']) > 0`,
			);
			expect(scanReads([pending], app, readEnv()).caseProperties).toEqual([]);
			const context = slotContext(app, slot, new Map());
			const parsed = parseFormExpression(key, {
				doc: app,
				slot,
				lookup: new Map(),
			});
			if (!context || !parsed.ok || !parsed.expression)
				throw new Error("Missing parent ID");
			expect(typeOf(parsed.expression, context)?.caseIdOf).toBeUndefined();
			const readsVillage = {
				kind: "gt",
				left: {
					kind: "count",
					via: {
						kind: "cases",
						source: "casedb",
						where: [
							{
								kind: "and",
								clauses: [
									{ left: { term: { kind: "prop", property: "case_id" } } },
									{
										left: {
											term: { kind: "restored-property", name: "village" },
										},
									},
								],
							},
						],
					},
				},
			};
			const direct = readExpressions(app, [pending], readEnv());
			expect(direct.declaredProperties).toEqual([]);
			expect(direct.bound[0]).toMatchObject(readsVillage);
			const child: SlotContextRef = {
				entity: "field",
				uuid: fieldNamed(app, "address"),
				slot: "relevant",
			};
			const rowId = "current()/../@id";
			const childContext = slotContext(app, child, new Map());
			const row = parseFormExpression(rowId, {
				doc: app,
				slot: child,
				lookup: new Map(),
			});
			if (!childContext || !row.ok || !row.expression)
				throw new Error("Missing repeat row ID");
			expect(typeOf(row.expression, childContext)?.caseIdOf).toBeUndefined();
			const repeated = [
				registration(
					app,
					child,
					`count(${CASES}[@case_id = ${rowId} and village = 'north']) > 0`,
				),
				registration(
					app,
					{
						entity: "field",
						uuid: fieldNamed(app, "homes"),
						slot: "ids_query",
					},
					PARENT_IDS,
				),
			];
			expect(scanReads(repeated, app, readEnv()).caseProperties).toEqual([]);
			const repeat = readExpressions(app, repeated, readEnv());
			expect(repeat.declaredProperties).toEqual([]);
			expect(repeat.bound[0]).toMatchObject(readsVillage);
		},
	);

	it("follows a named index from an explicitly typed query and declares the projected property at its destination", () => {
		const app = produce(doc(), (draft) => {
			draft.caseTypes = [
				{ name: "household", properties: [] },
				{
					name: "patient",
					properties: [],
					relations: [{ identifier: "home", targetType: "household" }],
				},
			];
		});
		const slot: SlotContextRef = {
			entity: "field",
			uuid: fieldNamed(app, "q1"),
			slot: "relevant",
		};
		const key = `${CASES}[@case_type = 'patient']/index/home`;
		const pending = registration(
			app,
			slot,
			`count(${CASES}[@case_id = ${key}]/village) > 0`,
		);
		const reading = readExpressions(app, [pending], readEnv());
		expect(reading.bound[0]).toBeDefined();
		expect(reading.declaredProperties).toEqual([
			{ caseType: "household", property: "village" },
		]);
	});
	it.each(["direct", "nested repeat", "projected ID"])(
		"reads a pending repeat's row ID in a calculation (%s)",
		async (shape) => {
			const answers = [
				f({ kind: "hidden", id: "flagged", calculate: "424242" }),
				f({ kind: "text", id: "note", label: "Note" }),
			];
			const filteredIds = (key: string) =>
				`${CASES}[@case_id = ${key} and zone = 'north']/@case_id`;
			const nested = shape === "nested repeat";
			const app = buildDoc({
				caseTypes: [
					{
						name: "patient",
						properties: [
							{ name: "flag", label: "Flag" },
							{ name: "zone", label: "Zone" },
						],
					},
					{ name: "asset", properties: [{ name: "flag", label: "Flag" }] },
				],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "flag", header: "Flag" },
							{ field: "zone", header: "Zone" },
						]),
						forms: [
							{
								name: "Visit",
								type: "followup",
								fields: [
									f({
										kind: "repeat",
										id: "assets",
										repeat_mode: "query_bound",
										data_source: {
											ids_query: `${CASES}[@case_type = 'asset']/@case_id`,
										},
										children: nested
											? [
													f({
														kind: "repeat",
														id: "matches",
														repeat_mode: "query_bound",
														data_source: { ids_query: "424243" },
														children: answers,
													}),
												]
											: answers,
									}),
								],
							},
						],
					},
					{
						name: "Assets",
						caseType: "asset",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								name: "Inspect",
								type: "followup",
								fields: [f({ kind: "text", id: "details" })],
							},
						],
					},
				],
			});
			// Nested repeats use the count placement's generated ID element.
			// The outer repeat uses model iteration's ID attribute.
			const rowId = nested
				? "current()/../nova_query_id_matches"
				: "current()/../@id";
			const key = shape === "projected ID" ? filteredIds(rowId) : rowId;
			const source = exportedBody(app, {
				xml: (xml) =>
					xml
						.replace("424243", filteredIds("current()/../../@id"))
						.replace(
							'calculate="424242"',
							`calculate="count(${CASES}[@case_id = ${key} and flag = 'yes'])"`,
						),
			});
			const reading = readHqApp(await inputFor(source));
			if (reading.kind !== "read")
				throw new Error(JSON.stringify(reading.findings));
			expect(reading.defects).toEqual([]);
			const result = reading.draft.doc;
			const repeatId = (id: string) => ({
				term: {
					kind: "repeat-row",
					repeat: fieldNamed(result, id),
					attribute: "id",
				},
			});
			const projected = {
				kind: "project",
				of: {
					kind: "cases",
					where: [
						{
							kind: "and",
							clauses: [
								{ right: repeatId("assets") },
								{
									left: {
										term: { kind: "prop", caseType: "asset", property: "zone" },
									},
								},
							],
						},
					],
				},
				value: { kind: "prop", caseType: "asset", property: "case_id" },
			};
			if (nested)
				expect(result.fields[fieldNamed(result, "matches")]).toMatchObject({
					data_source: { ids_query: projected },
				});
			expect(result.fields[fieldNamed(result, "flagged")]).toMatchObject({
				calculate: {
					kind: "count",
					via: {
						kind: "cases",
						where: [
							{
								kind: "and",
								clauses: [
									{
										right:
											shape === "projected ID"
												? projected
												: repeatId(nested ? "matches" : "assets"),
									},
									{
										left: {
											term: {
												kind: "prop",
												caseType: "asset",
												property: "flag",
											},
										},
									},
								],
							},
						],
					},
				},
			});
		},
	);

	it("bounds repeated binding and checking of nested case ID projections", () => {
		const app = doc();
		const slot: SlotContextRef = {
			entity: "field",
			uuid: fieldNamed(app, "q1"),
			slot: "relevant",
		};
		const context = slotContext(app, slot, new Map());
		if (!context) throw new Error("Missing question context");
		const visits = (depth: number) => {
			let key = `${CASES}[@case_type = 'household']/@case_id`;
			for (let index = 1; index < depth; index++)
				key = `${CASES}[(@case_id) = (${key})]/@case_id`;
			const text = `count(${key}) > 0`;
			const pending = registration(app, slot, text);
			let resolutions = 0;
			class Sources extends Map<string, string> {
				override get(id: string) {
					if (id === "casedb") resolutions++;
					return super.get(id);
				}
			}
			const env = readEnv({
				formReadSources: new Map([
					[onlyForm(app), new Sources([["casedb", "jr://instance/casedb"]])],
				]),
			});
			scanReads([pending], app, env);
			const scan = resolutions;
			const parsed = parseFormExpression(
				text,
				readingScope(app, pending, env, new Set()),
			);
			if (!parsed.ok || !parsed.expression)
				throw new Error("Missing nested query");
			let checks = 0;
			const checked = checkExpression(parsed.expression, {
				...context,
				facts: {
					...context.facts,
					get caseTypes() {
						checks++;
						return context.facts.caseTypes;
					},
				},
			});
			expect(checked.errors).toEqual([]);
			return { scan, bind: resolutions - scan, checks };
		};
		const short = visits(5);
		const deep = visits(10);
		// Doubling depth can quadruple the checks of nested projections,
		// but each instance should bind once within one syntax tree.
		expect(short.scan).toBeGreaterThan(0);
		expect(short.bind).toBeGreaterThan(0);
		expect(short.checks).toBeGreaterThan(0);
		expect(deep.scan).toBeLessThanOrEqual(4 * short.scan);
		expect(deep.bind).toBeLessThanOrEqual(2 * short.bind);
		expect(deep.checks).toBeLessThanOrEqual(4 * short.checks);
	});

	it("still checks every predicate inside the query supplying an ID", () => {
		const app = doc();
		const slot: SlotContextRef = {
			entity: "field",
			uuid: fieldNamed(app, "q1"),
			slot: "relevant",
		};
		const context = slotContext(app, slot, new Map());
		const key = `${CASES}[@case_type = 'household'][missing = 'yes']/@case_id`;
		const parsed = parseFormExpression(
			`count(${CASES}[(@case_id) = (${key})]) > 0`,
			{
				doc: app,
				slot,
				lookup: new Map(),
			},
		);
		if (!context || !parsed.ok || !parsed.expression)
			throw new Error("Missing nested query");
		expect(checkExpression(parsed.expression, context).errors).toContainEqual(
			expect.objectContaining({ code: "unknown-property" }),
		);
	});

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
				`[@case_id = ${SESSION}/case_id and @case_id = /data/group_choice]`,
				`[@case_id = ${CASES}[@case_id = ${SESSION}/case_id][/data/group_choice = @case_id]/@case_id]`,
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

	it("declares a property on a case keyed by its ID without assigning other restored rows to the form", () => {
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
		]);
		const reading = readExpressions(
			app,
			[
				registration(
					app,
					relevant,
					`count(${CASES}[travel_zone = 'north']) > 0`,
				),
			],
			readEnv(),
		);
		expect(reading.declaredProperties).toEqual([]);
		expect(reading.bound[0]).toMatchObject({
			kind: "gt",
			left: {
				kind: "count",
				via: {
					where: [
						{
							left: {
								term: { kind: "restored-property", name: "travel_zone" },
							},
						},
					],
				},
			},
		});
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
