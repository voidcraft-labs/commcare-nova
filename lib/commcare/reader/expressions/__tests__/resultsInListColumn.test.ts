/** One exact inline-own-row projection and the remaining scoped result-query holds. */
import AdmZip from "adm-zip";
import { isTag } from "domhandler";
import { findAll } from "domutils";
import { parseDocument } from "htmlparser2";
import { describe, expect, it } from "vitest";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { compileCcz } from "@/lib/commcare/compiler";
import { expandDoc } from "@/lib/commcare/expander";
import { calculatedColumnTypeCheck } from "@/lib/commcare/validator/rules/case-list/calculatedColumnTypeCheck";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import {
	parseFormExpressionForSlot,
	projectFormExpression,
} from "@/lib/doc/expressionText";
import { type BlueprintDoc, calculatedColumn, type Module } from "@/lib/domain";
import { input, term } from "@/lib/domain/expression";
import { simpleSearchInputDef } from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import type { Uuid } from "@/lib/domain/uuid";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "../../index";

type JsonObject = Record<string, unknown>;

const VILLAGE = "00000000-0000-4000-8000-0000000c2a01" as Uuid;
const COLUMN_UUID = "00000000-0000-4000-8000-0000000c2a02" as Uuid;
const INLINE_OWN_PROPERTY =
	"instance('results:inline')/results/case[not(commcare_is_related_case = true())][@case_id = current()/@case_id]/village";
const COLUMN =
	"menus-and-case-lists/usexpathexpression-field-xpath-outside-valueexpression";

/** A menu of clients that searches by village, its forms reading the search where `inline`. */
function app(
	inline: boolean,
	answerKind: "text" | "date" = "text",
): BlueprintDoc {
	const config = caseListConfig([{ field: "case_name", header: "Name" }]);
	const name = answerKind === "date" ? "dob" : "village";
	config.searchInputs = [
		simpleSearchInputDef(VILLAGE, name, "Search value", answerKind, name),
	];
	return buildDoc({
		appName: "Clients",
		caseTypes: [
			{
				name: "client",
				properties: [
					{ name: "village", label: proseText("Village"), data_type: "text" },
					{ name: "dob", label: proseText("Date of birth"), data_type: "date" },
				],
			},
		],
		modules: [
			{
				name: "Clients",
				caseType: "client",
				caseListConfig: config,
				caseSearchConfig: inline ? { formsReadSearch: true } : {},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
				],
			},
		],
	});
}

/** The export of `doc` with its list's first column calculated as `field`. */
function withColumn(
	doc: BlueprintDoc,
	field: string,
	screen: "short" | "long" = "short",
): JsonObject {
	return exportedBody(doc, {
		modules: (modules) => {
			const menu = modules[0] as JsonObject & {
				case_details: Record<"short" | "long", { columns: JsonObject[] }>;
			};
			const column = menu.case_details[screen].columns[0] as JsonObject;
			menu.case_details[screen].columns[0] = {
				...column,
				field,
				useXpathExpression: true,
				header: { en: "Found in" },
			};
			return modules;
		},
	});
}

async function read(body: JsonObject) {
	const outcome = readHqApp(
		await inputFor(body, { recordDialect: recordDialectRoundTrip }),
	);
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "account")
		throw new Error("The column read to a document, with no finding.");
	return outcome;
}

const promptPath =
	"instance('search-input:results:inline')/input/field[@name = 'village']";
it.each([
	["address", "concat(" + promptPath + ", ' [', " + promptPath + ", ']')"],
	[
		"checked",
		"if(if(count(" + promptPath + "), false(), true()), 'missing', 'present')",
	],
	["plain", "if(count(" + promptPath + "), 'present', 'missing')"],
	[
		"present",
		"if(if(count(" +
			promptPath +
			"), " +
			promptPath +
			" = 'north', true()), 'missing', 'present')",
	],
])(
	"compares sorted Search answers in both columns for %s",
	async (_name, field) => {
		const body = exportedBody(app(true), {
			modules: (modules) => {
				const details = (modules[0] as JsonObject).case_details as Record<
					string,
					{ columns: JsonObject[]; sort_elements?: JsonObject[] }
				>;
				for (const detail of [details.short, details.long]) {
					detail.columns = [
						{
							...details.short.columns[0],
							field,
							useXpathExpression: true,
							header: { en: "Area" },
						},
					];
				}
				details.short.sort_elements = [
					{
						field: "_cc_calculated_0",
						type: "plain",
						direction: "ascending",
						blanks: "first",
						display: { en: "" },
						sort_calculation: "",
						doc_type: "SortElement",
					},
				];
				return modules;
			},
		});
		body.cloudcare_enabled = true;
		const result = readHqApp(
			await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			{ claims: "full" },
		);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(result.kind).toBe("read");
	},
);

describe("a list column that reads a search's results", () => {
	it("records both the inline Search answer and the column that holds it", async () => {
		const body = withColumn(
			app(true),
			"instance('search-input:results:inline')/input/field[@name = 'village']",
		);
		body.cloudcare_enabled = true;
		const outcome = readHqApp(
			await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			{ claims: "full" },
		);
		expect(outcome.kind).toBe("read");
		expect([...outcome.claims.records()]).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					key: "instance-scheme:search-input",
					entry:
						"expressions-and-data/search-input-results-read-in-the-case-list-of-an-inline-search",
					standing: "held",
				}),
				expect.objectContaining({
					key: "schema:DetailColumn.field",
					entry: "menus-and-case-lists/standalone-search-result-calculation",
					standing: "held",
				}),
			]),
		);
	});

	it("reads one search-only column where both details of an inline Search show its answer", async () => {
		const field =
			"instance('search-input:results:inline')/input/field[@name = 'village']";
		const body = withColumn(app(true), field);
		const both = withColumn(app(true), field, "long");
		const short = (body.modules as JsonObject[])[0] as JsonObject & {
			case_details: Record<"short" | "long", { columns: JsonObject[] }>;
		};
		short.case_details.long = (
			(both.modules as JsonObject[])[0] as typeof short
		).case_details.long;
		body.cloudcare_enabled = true;
		const outcome = readHqApp(
			await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			{ claims: "full" },
		);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const doc = outcome.draft.doc;
		const columns =
			doc.modules[doc.moduleOrder[0]]?.caseListConfig?.columns ?? [];
		expect(columns).toHaveLength(1);
		expect(columns[0]).toMatchObject({
			kind: "calculated",
			expression: { kind: "term", term: { kind: "literal", value: "" } },
			searchResultCalculation: {
				expression: { kind: "term", term: { kind: "input" } },
				searchOnly: true,
			},
		});
		expect(columns[0]).not.toHaveProperty("visibleInDetail");
		expect(columns[0]).not.toHaveProperty("visibleInList");
		const emitted = exportedBody(doc).modules as Array<{
			case_details: Record<
				"short" | "long",
				{ columns: Array<{ field: string }> }
			>;
		}>;
		// Both details print the one calculation Nova holds.
		expect(emitted[0].case_details.long.columns[0].field).toBe(
			emitted[0].case_details.short.columns[0].field,
		);
	});

	it.each([
		[false, "its search-only calculation"],
		[true, "its ordinary calculation"],
	])(
		"reads a column over an inline Search's answer, sorted %s, back as %s",
		async (sorted) => {
			const written = app(true);
			const menu = written.modules[written.moduleOrder[0] as Uuid];
			const config = menu?.caseListConfig;
			if (!config) throw new Error("The menu lost its case list.");
			config.columns.push(
				calculatedColumn(
					COLUMN_UUID,
					"Found in",
					term(input(VILLAGE)),
					sorted ? { sort: { direction: "asc", priority: 0 } } : {},
				),
			);
			config.listColumnOrder.push(COLUMN_UUID);
			config.detailColumnOrder.push(COLUMN_UUID);
			const body = exportedBody(written);
			body.cloudcare_enabled = true;
			const outcome = readHqApp(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const doc = outcome.draft.doc;
			const columns =
				doc.modules[doc.moduleOrder[0]]?.caseListConfig?.columns ?? [];
			const column = columns.find((one) => one.header === "Found in");
			// The shape an edit stores on this menu (`canonicalSearchAnswerColumn`).
			expect(column).toMatchObject(
				sorted
					? {
							kind: "calculated",
							expression: { kind: "term", term: { kind: "input" } },
							sort: { direction: "asc" },
						}
					: {
							kind: "calculated",
							expression: {
								kind: "term",
								term: { kind: "literal", value: "" },
							},
							searchResultCalculation: {
								expression: { kind: "term", term: { kind: "input" } },
								searchOnly: true,
							},
						},
			);
			if (sorted) expect(column).not.toHaveProperty("searchResultCalculation");
			// Either shape prints the formula and its sort as written.
			const short = (one: JsonObject) =>
				(
					(one.modules as JsonObject[])[0] as {
						case_details: { short: JsonObject };
					}
				).case_details.short;
			const reprinted = short(exportedBody(doc));
			const printed = short(body);
			expect(reprinted.columns).toEqual(printed.columns);
			expect(reprinted.sort_elements).toEqual(printed.sort_elements);
		},
	);

	it.each([false, true])(
		"keeps the inline result column when the long detail has tabs (%s)",
		async (tabs) => {
			const body = withColumn(app(true), INLINE_OWN_PROPERTY);
			if (tabs) {
				const module = (body.modules as JsonObject[])[0];
				const details = module.case_details as { long: JsonObject };
				details.long.tabs = [
					{
						doc_type: "DetailTab",
						header: { en: "Case details" },
						starting_index: 0,
						isTab: true,
						has_nodeset: false,
					},
				];
			}
			const outcome = readHqApp(await inputFor(body));
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const doc: BlueprintDoc = {
				...outcome.draft.doc,
				appSettings: {
					...outcome.draft.doc.appSettings,
					runsOnlyOn: "web-apps",
				},
			};
			assertAdmittedDoc(doc);
			const menu = doc.modules[doc.moduleOrder[0]];
			if (tabs) expect(menu.caseListConfig?.detailTabs).toHaveLength(1);
			expect(menu.caseListConfig?.columns[0]).toMatchObject({
				kind: "calculated",
				inlineResultProperty: true,
				expression: {
					kind: "term",
					term: { kind: "prop", caseType: "client", property: "village" },
				},
			});
			const wire = exportedBody(doc);
			const menuWire = (
				wire.modules as Array<{
					case_details: { short: { columns: Array<{ field: string }> } };
				}>
			)[0];
			expect(menuWire.case_details.short.columns[0].field).toBe(
				INLINE_OWN_PROPERTY,
			);

			const options = {
				runtimeTarget: {
					server: "production",
					domain: "inline-result-test",
					appId: "inline-result-test",
				},
			} as const;
			const archive = new AdmZip(
				compileCcz(expandDoc(doc, options), doc.appName, doc, options),
			);
			const suite = parseDocument(archive.readAsText("suite.xml"), {
				xmlMode: true,
			});
			const detail = findAll(
				(node) => node.name === "detail" && node.attribs.id === "m0_case_short",
				suite.children,
			);
			expect(detail).toHaveLength(1);
			expect(
				findAll((node) => node.name === "xpath", detail[0].children).map(
					(variable) => variable.attribs.function,
				),
			).toContain(INLINE_OWN_PROPERTY);
			const selector = findAll(
				(node) =>
					node.name === "datum" &&
					node.attribs["detail-select"] === "m0_case_short",
				suite.children,
			);
			expect(selector).toHaveLength(1);
			let previous = selector[0].prev;
			while (previous !== null && !isTag(previous)) previous = previous.prev;
			expect(previous).toMatchObject({
				name: "query",
				attribs: { "storage-instance": "results:inline" },
			});

			const config = menu.caseListConfig;
			if (!config) throw new Error("The case list did not read.");
			const cases: Array<Partial<Module>> = [
				{ caseSearchConfig: {} },
				{ searchResultsName: "another" },
				{
					caseListConfig: {
						...config,
						columns: config.columns.map((column) =>
							column.kind === "calculated"
								? { ...column, visibleInDetail: true }
								: column,
						),
					},
				},
			];
			for (const change of cases) {
				const changed = { ...menu, ...change };
				const candidate = {
					...doc,
					modules: { ...doc.modules, [menu.uuid]: changed },
				};
				expect(
					calculatedColumnTypeCheck(changed, menu.uuid, candidate),
				).toContainEqual(
					expect.objectContaining({
						code: "CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
					}),
				);
			}
		},
	);

	it("keeps the inline case identity and status filter in the same calculation", async () => {
		const formula =
			"instance('results:inline')/results/case[not(commcare_is_related_case = true())][@case_id = current()/@case_id][@status = 'open']/village";
		const outcome = readHqApp(
			await inputFor(withColumn(app(true), formula), {
				recordDialect: recordDialectRoundTrip,
			}),
		);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const emitted = exportedBody(outcome.draft.doc).modules as Array<{
			case_details: { short: { columns: Array<{ field: string }> } };
		}>;
		expect(emitted[0].case_details.short.columns[0].field).toBe(formula);
		expect(
			outcome.claims.counts[
				"menus-and-case-lists/standalone-search-result-calculation"
			],
		).toBeGreaterThan(0);
	});

	it.each(["text", "date"] as const)(
		"preserves the wrapped standalone %s answer on Web Apps and explains why Android cannot read it",
		async (answerKind) => {
			const name = answerKind === "date" ? "dob" : "village";
			const expression = `string(instance('search-input:results')/input/field[@name = '${name}'])`;
			const body = withColumn(app(false, answerKind), expression);
			body.cloudcare_enabled = true;
			const outcome = readHqApp(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const doc = {
				...outcome.draft.doc,
				appSettings: {
					...outcome.draft.doc.appSettings,
					runsOnlyOn: "web-apps" as const,
				},
			};
			assertAdmittedDoc(doc);
			expect(
				doc.modules[doc.moduleOrder[0]]?.caseListConfig?.columns[0],
			).toMatchObject({
				searchResultDetail: {
					inputUuid: expect.any(String),
					onList: true,
					explicitString: true,
				},
			});
			const emitted = exportedBody(doc).modules as Array<{
				case_details: { short: { columns: Array<{ field: string }> } };
			}>;
			expect(emitted[0].case_details.short.columns[0].field).toBe(expression);

			body.cloudcare_enabled = false;
			const android = await read(body);
			expect(
				android.findings.map(({ code, place }) => ({ code, place })),
			).toEqual([
				{
					code: "menus-and-case-lists/standalone-search-result-list-answer-without-web-apps",
					place: { kind: "case-list", menu: 0, name: "Clients" },
				},
			]);
		},
	);

	it("keeps an explicit text conversion of the listed case property", async () => {
		const outcome = readHqApp(
			await inputFor(withColumn(app(false), "string(village)")),
		);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const doc = outcome.draft.doc;
		const menu = doc.modules[doc.moduleOrder[0]];
		expect(menu.caseListConfig?.columns[0]).toMatchObject({
			kind: "calculated",
			expression: { kind: "call", fn: "string" },
		});
		const wire = exportedBody(doc).modules as Array<{
			case_details: { short: { columns: Array<{ field: string }> } };
		}>;
		expect(wire[0].case_details.short.columns[0].field).toBe("string(village)");
	});

	it("keeps a Long expression held because an ordinary Details route can open without Search", async () => {
		const outcome = await read(
			withColumn(app(true), INLINE_OWN_PROPERTY, "long"),
		);
		expect(
			outcome.findings.map((finding) => [finding.code, finding.detail?.reason]),
		).toEqual([[COLUMN, "listed-case-in-query"]]);
	});

	it("counts the displayed row when the native case path has no predicate", async () => {
		const formula = "count(instance('results')/results/case)";
		const body = withColumn(app(false), formula, "long");
		body.cloudcare_enabled = true;
		const outcome = readHqApp(
			await inputFor(body, { recordDialect: recordDialectRoundTrip }),
		);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const doc = outcome.draft.doc;
		expect(
			doc.modules[doc.moduleOrder[0]]?.caseListConfig?.columns,
		).toContainEqual(
			expect.objectContaining({
				header: "Found in",
				searchResultCalculation: {
					searchOnly: true,
					expression: {
						kind: "count",
						via: {
							kind: "cases",
							source: "search-results",
							where: [],
							includeRelatedSearchRows: true,
							currentSearchResultRow: true,
						},
					},
				},
			}),
		);
		const emitted = exportedBody(doc).modules as Array<{
			case_details: { long: { columns: Array<{ field: string }> } };
		}>;
		expect(emitted[0].case_details.long.columns[0].field).toBe(formula);
	});

	it.each([
		"count(instance('results')/results/case/village)",
		"count(instance('results')/results/case[true()]/village)",
		"sum(instance('results')/results/case/village)",
		"min(instance('results')/results/case/village)",
		"max(instance('results')/results/case/village)",
		"join(' / ', instance('results')/results/case/case_name)",
		"join(' / ', instance('results')/results/case[true()]/case_name)",
		"count(instance('results')/results/case[@status = 'open'])",
		"instance('results')/results/case[@case_id = 'known-id']/case_name",
		"instance('results')/results/case[1]/case_name",
		"instance('results')/results/case[@status = 'open'][2]/case_name",
		"count(instance('results')/results/case[2147483647])",
	])(
		"keeps the result roster expression %s through the production dialect",
		async (formula) => {
			const body = withColumn(app(false), formula, "long");
			body.cloudcare_enabled = true;
			const outcome = readHqApp(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const emitted = exportedBody(outcome.draft.doc).modules as Array<{
				case_details: { long: { columns: Array<{ field: string }> } };
			}>;
			expect(emitted[0].case_details.long.columns[0].field).toBe(formula);
		},
	);

	// The domain print is the text the builder shows and parses back: the
	// whole roster and the displayed row are two trees, so two texts.
	it.each([
		"count(instance('results')/results/case/village)",
		"count(instance('results')/results/case[true()]/village)",
	])(
		"prints the result roster %s as text that parses back to it",
		async (formula) => {
			const body = withColumn(app(false), formula, "long");
			body.cloudcare_enabled = true;
			const outcome = readHqApp(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const doc = outcome.draft.doc;
			const menu = doc.modules[doc.moduleOrder[0]];
			const column = menu?.caseListConfig?.columns.find(
				(entry) => entry.kind === "calculated" && entry.searchResultCalculation,
			);
			const stored =
				column?.kind === "calculated"
					? column.searchResultCalculation?.expression
					: undefined;
			if (menu === undefined || column === undefined || stored === undefined)
				throw new Error("The reading holds the Results calculation.");
			const slot = {
				entity: "module",
				uuid: menu.uuid,
				slot: "case_list_column_expression",
				member: { columnUuid: column.uuid, branch: "search-result" },
			} as const;
			const printed = projectFormExpression(doc, slot, stored, new Map());
			expect(printed.unresolved).toEqual([]);
			const parsed = parseFormExpressionForSlot(
				doc,
				slot,
				printed.text,
				new Map(),
			);
			expect(parsed.ok && parsed.expression).toEqual(stored);
		},
	);

	it("reads the selected result's property from the result roster", async () => {
		const formula =
			"instance('results')/results/case[@case_id = current()/@case_id]/village";
		const body = withColumn(app(false), formula);
		body.cloudcare_enabled = true;
		const outcome = readHqApp(
			await inputFor(body, { recordDialect: recordDialectRoundTrip }),
		);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const doc = outcome.draft.doc;
		expect(
			doc.modules[doc.moduleOrder[0]]?.caseListConfig?.columns[0],
		).toMatchObject({
			searchResultCalculation: {
				searchOnly: true,
				expression: {
					kind: "project",
					of: {
						source: "search-results",
						where: [
							{
								kind: "eq",
								right: {
									kind: "term",
									term: { kind: "prop", property: "case_id", listedCase: true },
								},
							},
						],
					},
				},
			},
		});
		const emitted = exportedBody(doc).modules as Array<{
			case_details: { short: { columns: Array<{ field: string }> } };
		}>;
		expect(emitted[0].case_details.short.columns[0].field).toBe(formula);
	});
});
