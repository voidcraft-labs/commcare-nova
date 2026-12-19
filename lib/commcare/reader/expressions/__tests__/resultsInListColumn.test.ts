/** One exact inline-own-row projection and the remaining scoped result-query holds. */
import AdmZip from "adm-zip";
import { isTag } from "domhandler";
import { findAll } from "domutils";
import { parseDocument } from "htmlparser2";
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { compileCcz } from "@/lib/commcare/compiler";
import { expandDoc } from "@/lib/commcare/expander";
import { calculatedColumnTypeCheck } from "@/lib/commcare/validator/rules/case-list/calculatedColumnTypeCheck";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import {
	parseFormExpressionForSlot,
	projectFormExpression,
} from "@/lib/doc/expressionText";
import { type BlueprintDoc, calculatedColumn, type Module } from "@/lib/domain";
import {
	concat,
	ifExpr,
	input,
	literal,
	matchNone,
	term,
	whenInput,
} from "@/lib/domain/expression";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { orderedColumns, simpleSearchInputDef } from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import type { Uuid } from "@/lib/domain/uuid";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import type { AppJson } from "../../caseList/__tests__/listReading";
import { readHqApp } from "../../index";

type JsonObject = Record<string, unknown>;

const VILLAGE = "00000000-0000-4000-8000-0000000c2a01" as Uuid;
const COLUMN_UUID = "00000000-0000-4000-8000-0000000c2a02" as Uuid;
const CLIENT_NAME = "00000000-0000-4000-8000-0000000c2a03" as Uuid;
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

const rows = "instance('search-input:results:inline')/input/field";
const village = `${rows}[@name = 'village']`;
const guard = (field: string) => `if(count(${rows}) > 0, ${field}, '')`;
const shortPath = "/modules/0/case_details/short/columns";
const longPath = "/modules/0/case_details/long/columns";

it.each(["short", "long"] as const)(
	"stops an inline %s answer when an Advanced form chooses local cases",
	async (screen) => {
		const written = editDoc(app(true), (draft) => {
			draft.modules[draft.moduleOrder[0]].heldKind = "advanced";
		});
		const body = withColumn(written, `string(${village})`, screen) as AppJson;
		body.cloudcare_enabled = true;
		const stopped = await read(body);
		expect(stopped.findings).toMatchObject([
			{
				code: COLUMN,
				detail: { reason: "search-result-calculation-placement" },
			},
		]);
	},
);

it.each(["short", "long"] as const)(
	"stops a guarded %s answer if the menu can hide the Search action",
	async (screen) => {
		const answer =
			"string(instance('search-input:results')/input/field[@name = 'village'])";
		const field = `if(count(current()/../../results) > 0, if(case_name = 'Ada', ${answer}, 2), case_name)`;
		const body = withColumn(app(false), field, screen) as AppJson;
		body.cloudcare_enabled = true;
		const menu = body.modules[0];
		menu.search_config.search_button_display_condition = "1 = 0";
		const stopped = await read(body);
		expect(stopped.findings).toMatchObject([
			{
				code: COLUMN,
				detail: { reason: "search-result-calculation-placement" },
			},
		]);
		menu.search_config.search_button_display_condition = "1 = 1";
		const accepted = readHqApp(
			await inputFor(body, { recordDialect: recordDialectRoundTrip }),
		);
		if (accepted.kind !== "read")
			throw new Error(JSON.stringify(accepted.findings));
		const doc = accepted.draft.doc;
		expect(
			doc.modules[doc.moduleOrder[0]].caseListConfig?.columns,
		).toContainEqual(
			expect.objectContaining({
				header: "Found in",
				searchResultCalculation: expect.objectContaining({
					expression: expect.objectContaining({ kind: "if" }),
				}),
			}),
		);
	},
);

it.each(["short", "long"] as const)(
	"keeps a guarded %s formula when the hidden Search answer cannot run",
	async (screen) => {
		const answer =
			"string(instance('search-input:results')/input/field[@name = 'village'])";
		const field = `if(count(current()/../../results) > 0, if(1 = 0, ${answer}, case_name), 'Other')`;
		const body = withColumn(app(false), field, screen) as AppJson;
		body.cloudcare_enabled = true;
		body.modules[0].search_config.search_button_display_condition = "1 = 0";
		const accepted = readHqApp(
			await inputFor(body, { recordDialect: recordDialectRoundTrip }),
		);
		if (accepted.kind !== "read")
			throw new Error(JSON.stringify(accepted.findings));
		const doc = accepted.draft.doc;
		expect(
			doc.modules[doc.moduleOrder[0]].caseListConfig?.columns,
		).toContainEqual(
			expect.objectContaining({
				header: "Found in",
				searchResultCalculation: expect.objectContaining({
					expression: expect.objectContaining({ kind: "if" }),
				}),
			}),
		);
	},
);

type AnswerColumns = readonly (readonly [header: string, field: string])[];

/** Each screen has its own saved columns. Only Results carries the sort rules. */
function sortedBody(
	written: BlueprintDoc,
	results: AnswerColumns,
	details: AnswerColumns,
) {
	const body = exportedBody(written, {
		root: { cloudcare_enabled: true },
	}) as AppJson;
	const { short, long } = body.modules[0].case_details;
	for (const [screen, fields] of [
		[short, results],
		[long, details],
	] as const)
		for (const [header, field] of fields)
			screen.columns.push({
				...screen.columns[0],
				header: { en: header },
				useXpathExpression: true,
				field,
			});
	short.sort_elements = results.map((_, i) => ({
		field: `_cc_calculated_${i + 1}`,
		type: "plain",
		direction: "ascending",
		blanks: "first",
		display: { en: "" },
		sort_calculation: "",
	}));
	return body;
}

async function readSortedAnswers(
	written: BlueprintDoc,
	results: AnswerColumns,
	details: AnswerColumns,
	changes: readonly (readonly [screen: "short" | "long", index: number])[],
) {
	const body = sortedBody(written, results, details);
	const { short } = body.modules[0].case_details;
	const reading = await inputFor(body, {
		recordDialect: recordDialectRoundTrip,
	});
	const first = readHqApp(reading);
	expect(first.defects).toEqual([]);
	if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
	const { doc, facts } = first.draft;
	const menu = doc.moduleOrder[0];
	const held = doc.modules[menu].caseListConfig;
	if (!held) throw new Error("The reading lost the case list.");

	// The review points to every original field that changes on publication.
	const saved = (reading.source.raw as AppJson).modules[0].case_details;
	for (const [screen, fields] of [
		[saved.short, results],
		[saved.long, details],
	] as const)
		expect(screen.columns.slice(1).map(({ field }) => field)).toEqual(
			fields.map(([, field]) => field),
		);
	expect(facts.rewrites).toHaveLength(changes.length);
	for (const [screen, index] of changes)
		expect(facts.rewrites).toContainEqual({
			id: "empty-rows-guard",
			key: "schema:DetailColumn.field",
			place: {
				kind: screen === "short" ? "case-list" : "case-detail",
				menu: 0,
				name: "Clients",
			},
			pointer: `/modules/0/case_details/${screen}/columns/${index}/field`,
		});
	const published = servedExport(doc, { root: { cloudcare_enabled: true } });
	const pair = (published.body as AppJson).modules[0].case_details;
	expect(pair.short.sort_elements).toEqual(short.sort_elements);
	const back = readHqApp(await readBackInput(doc, published));
	expect(back.defects).toEqual([]);
	if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
	expect(back.draft.facts.rewrites).toEqual([]);
	expect(back.draft.facts.detailColumnOwners).toEqual(facts.detailColumnOwners);
	expect(back.draft.doc.modules[menu].caseListConfig).toEqual(held);
	return { held, pair, owners: facts.detailColumnOwners };
}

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
			const written = editDoc(app(true), (doc) => {
				const menu = doc.modules[doc.moduleOrder[0] as Uuid];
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
			});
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

	function searchByVillageAndName() {
		const base = app(true);
		return editDoc(base, (draft) => {
			const config = draft.modules[base.moduleOrder[0]]?.caseListConfig;
			if (!config) throw new Error("The menu lost its case list.");
			config.searchInputs.push(
				simpleSearchInputDef(
					CLIENT_NAME,
					"name",
					"Client",
					"text",
					"case_name",
				),
			);
		});
	}

	it("keeps sorted Search answers on Results and Details and discloses only missing guards", async () => {
		const written = searchByVillageAndName();
		const name = `${rows}[@name = 'name']`;
		// HQ saved the first calculation bare and guarded one answer in the second.
		// The count needs the answer nodes themselves, even for a blank answer.
		const presence = `if(if(count(${village}), false(), true()), 'missing', 'present')`;
		const partial = `concat(${guard(name)}, ' / ', ${village})`;
		const placeColumn = ["Village", village] as const;
		const combined = ["Client and village", partial] as const;
		const supplied = ["Village supplied", presence] as const;
		const { held, pair, owners } = await readSortedAnswers(
			written,
			[placeColumn, combined, supplied],
			[supplied, placeColumn, combined],
			[
				["short", 1],
				["short", 2],
				["long", 2],
				["long", 3],
			],
		);
		const [title, area, label, status] = held.listColumnOrder;
		expect(held.detailColumnOrder).toEqual([title, status, area, label]);
		expect(owners).toEqual([
			{ uuid: title, short: `${shortPath}/0`, long: `${longPath}/0` },
			{ uuid: area, short: `${shortPath}/1`, long: `${longPath}/2` },
			{ uuid: label, short: `${shortPath}/2`, long: `${longPath}/3` },
			{ uuid: status, short: `${shortPath}/3`, long: `${longPath}/1` },
		]);
		const [place, client] = held.searchInputs;
		expect([place.name, client.name]).toEqual(["village", "name"]);
		const answer = term(input(place.uuid));
		expect(orderedColumns(held, "list").slice(1)).toMatchObject([
			{ expression: answer, sort: { priority: 0 } },
			{
				expression: concat(
					term(input(client.uuid)),
					term(literal(" / ")),
					answer,
				),
				sort: { priority: 1 },
			},
			{
				expression: ifExpr(
					whenInput(input(place.uuid), matchNone()),
					term(literal("missing")),
					term(literal("present")),
				),
				sort: { priority: 2 },
			},
		]);
		const full = `concat(${guard(name)}, ' / ', ${guard(village)})`;
		expect(pair.short.columns.slice(1).map(({ field }) => field)).toEqual([
			guard(village),
			full,
			presence,
		]);
		expect(pair.long.columns.slice(1).map(({ field }) => field)).toEqual([
			presence,
			guard(village),
			full,
		]);
	});

	it("keeps the refusal on each screen when both spellings read a missing prompt", async () => {
		const missing = `${rows}[@name = 'name']`;
		const body = sortedBody(
			app(true),
			[["Location", `concat(${guard(missing)}, ' / ', ${village})`]],
			[["Location", `concat(${missing}, ' / ', ${guard(village)})`]],
		);
		const result = await read(body);
		expect(result.findings).toMatchObject(
			["case-list", "case-detail"].map((kind) => ({
				code: "menus-and-case-lists/usexpathexpression-field-xpath-outside-valueexpression",
				place: { kind },
				detail: { name: "Location", reason: "parse:unknown-search-input" },
			})),
		);
	});

	it.each([1, 2])(
		"checks the sort on conditional column %i when a session guard joins the fields",
		async (position) => {
			const language =
				"instance('commcaresession')/session/context/applanguage";
			const args = `(case_name = 'Ada', ${language}, 'unknown')`;
			const body = sortedBody(
				app(false),
				[
					["First", `if${args}`],
					["Second", `cond${args}`],
				],
				[],
			);
			const short = body.modules[0].case_details.short;
			short.sort_elements = short.sort_elements.slice(position - 1, position);
			const result = readHqApp(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			);
			expect(result.defects).toEqual([]);
			if (position === 2) {
				expect(result).toMatchObject({
					kind: "account",
					findings: [
						{
							code: COLUMN,
							place: { kind: "case-list" },
							detail: { reason: "calculated-sort-placement" },
						},
					],
				});
				return;
			}
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			const published = (exportedBody(result.draft.doc) as AppJson).modules[0]
				.case_details.short;
			expect(published.columns[1].field).toEqual(published.columns[2].field);
			expect(published.sort_elements).toMatchObject([
				{ field: "_cc_calculated_1" },
			]);
		},
	);

	it("claims each screen's own spelling of a joined Search or ordinary calculation", async () => {
		const body = sortedBody(
			app(true),
			[
				["Village", `cond(case_name = 'Ada', ${village}, 'unknown')`],
				["Client", "cond(./case_name = 'Ada', 'yes', 'no')"],
			],
			[
				["Village", `if(./case_name = 'Ada', ${village}, 'unknown')`],
				["Client", "if(case_name = 'Ada', 'yes', 'no')"],
			],
		);
		body.modules[0].case_details.short.sort_elements = [];
		const result = readHqApp(
			await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			{ claims: "full" },
		);
		expect(result.defects).toEqual([]);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(result.draft.facts.detailColumnOwners.slice(1)).toMatchObject([
			{ short: `${shortPath}/1`, long: `${longPath}/1` },
			{ short: `${shortPath}/2`, long: `${longPath}/2` },
		]);
		const claims = [...result.claims.records()];
		const fields = (key: string) =>
			claims
				.filter((claim) => claim.key === key && claim.where.endsWith("/field"))
				.map((claim) => claim.where)
				.sort();
		expect(fields("jr-fn:cond")).toEqual([
			`${shortPath}/1/field`,
			`${shortPath}/2/field`,
		]);
		expect(fields("jr-fn:if")).toEqual([
			`${longPath}/1/field`,
			`${longPath}/2/field`,
		]);
		expect(fields("xpath-token:DOT")).toEqual([
			`${longPath}/1/field`,
			`${shortPath}/2/field`,
		]);
	});

	it.each([false, true])(
		"accounts for both screens when the Search branch and ordinary branch share a field (Details guarded %s)",
		async (guarded) => {
			const answer =
				"instance('search-input:results')/input/field[@name = 'village']";
			const source = `if(count(current()/../../results) > 0, concat(./case_name, ' / ', ${answer}), ./case_name)`;
			const columns = [["Location", source]] as const;
			const body = sortedBody(app(false), columns, columns);
			body.modules[0].case_details.short.sort_elements = [];
			if (guarded)
				body.modules[0].case_details.long.columns[1].field = source.replace(
					answer,
					`if(count(instance('search-input:results')/input/field) > 0, ${answer}, '')`,
				);
			const result = readHqApp(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
				{ claims: "full" },
			);
			expect(result.defects).toEqual([]);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			const fields = [`${longPath}/1/field`, `${shortPath}/1/field`];
			for (const key of [
				"schema:DetailColumn.field",
				"instance-scheme:search-input",
			]) {
				expect(
					[...result.claims.records()]
						.filter(
							(c) =>
								c.key === key &&
								fields.includes(c.where) &&
								c.standing === "held",
						)
						.map((c) => c.where)
						.sort(),
				).toEqual(fields);
			}
			const { doc, facts } = result.draft;
			expect(
				facts.rewrites
					.filter((r) => r.id === "empty-rows-guard")
					.map((r) => r.pointer)
					.sort(),
			).toEqual(guarded ? [fields[1]] : fields);
			const published = servedExport(doc, {
				root: { cloudcare_enabled: true },
			});
			const { short, long } = (published.body as AppJson).modules[0]
				.case_details;
			expect(short.columns[1].field).toEqual(long.columns[1].field);
			expect(short.columns[1].field).toContain(
				"if(count(instance('search-input:results')/input/field) > 0",
			);
			const back = readHqApp(await readBackInput(doc, published));
			if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
			expect(back.draft.facts.rewrites).toEqual([]);
			expect(back.draft.doc.modules[doc.moduleOrder[0]].caseListConfig).toEqual(
				doc.modules[doc.moduleOrder[0]].caseListConfig,
			);
		},
	);

	it.each(["home", "away"])(
		"checks the rest of a partly guarded calculation before sharing a column (%s)",
		async (suffix) => {
			const name = `${rows}[@name = 'name']`;
			const label = (left: string, right: string, text: string) =>
				`concat(${left}, ' / ', ${right}, ' ${text}')`;
			const { held, pair } = await readSortedAnswers(
				searchByVillageAndName(),
				[["Location", label(guard(name), village, "home")]],
				[["Location", label(name, guard(village), suffix)]],
				[
					["short", 1],
					["long", 1],
				],
			);
			const result = orderedColumns(held, "list")[1];
			const detail = orderedColumns(held, "detail")[1];
			expect(detail.uuid === result.uuid).toBe(suffix === "home");
			expect(pair.short.columns[1].field).toBe(
				label(guard(name), guard(village), "home"),
			);
			expect(pair.long.columns[1].field).toBe(
				label(guard(name), guard(village), suffix),
			);
		},
	);

	it.each([
		["short", "Village"],
		["long", "Village"],
		["long", "Village searched"],
	] as const)(
		"keeps the guard change on %s when the Details heading is %s",
		async (bare, heading) => {
			const guarded = guard(village);
			const { held, pair, owners } = await readSortedAnswers(
				app(true),
				[["Village", bare === "short" ? village : guarded]],
				[[heading, bare === "long" ? village : guarded]],
				[[bare, 1]],
			);
			const result = orderedColumns(held, "list")[1];
			const detail = orderedColumns(held, "detail")[1];
			expect(result).toMatchObject({
				header: "Village",
				expression: term(input(held.searchInputs[0].uuid)),
				sort: { direction: "asc", priority: 0 },
			});
			const short = `${shortPath}/1`;
			const long = `${longPath}/1`;
			if (heading === "Village") {
				expect(detail.uuid).toBe(result.uuid);
				expect(owners.slice(1)).toEqual([{ uuid: result.uuid, short, long }]);
			} else {
				expect(detail.uuid).not.toBe(result.uuid);
				expect(owners.slice(1)).toEqual([
					{ uuid: result.uuid, short },
					{ uuid: detail.uuid, long },
				]);
			}
			expect(pair.short.columns.slice(1)).toMatchObject([
				{ header: { en: "Village" }, field: guarded },
			]);
			expect(pair.long.columns.slice(1)).toMatchObject([
				{ header: { en: heading }, field: guarded },
			]);
		},
	);

	it.each([
		{ tabs: false, listed: false },
		{ tabs: true, listed: false },
		{ tabs: false, listed: true },
	])(
		"keeps the inline result column with tabs $tabs and listed forms $listed",
		async ({ tabs, listed }) => {
			const written = app(true);
			const source = listed
				? editDoc(written, (draft) => {
						const owner = draft.modules[draft.moduleOrder[0]];
						const uuid = testUuid("listing-clients");
						draft.modules[uuid] = {
							uuid,
							id: "clinic",
							name: "Clinic",
							formsFromMenu: { menuUuid: owner.uuid },
							caseListConfig: owner.caseListConfig,
							caseSearchConfig: { formsReadSearch: true },
						};
						draft.formOrder[uuid] = [];
						draft.moduleOrder.unshift(uuid);
						delete owner.caseSearchConfig;
						owner.caseListConfig = caseListConfig([
							{ field: "case_name", header: "Client" },
						]);
					})
				: written;
			const body = withColumn(source, INLINE_OWN_PROPERTY);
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
			const doc = produce(outcome.draft.doc, (draft) => {
				draft.appSettings.runsOnlyOn = "web-apps";
			});
			assertAdmittedDoc(doc);
			const menu = doc.modules[doc.moduleOrder[0]];
			if (listed) {
				expect(menu.caseType).toBeUndefined();
				expect(menu.formsFromMenu?.menuUuid).toBe(doc.moduleOrder[1]);
			}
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
				// A qualified property would take precedence over the new
				// Results expression on the device. Reject the stale marker.
				{
					caseListConfig: {
						...config,
						columns: config.columns.map((column) =>
							column.kind === "calculated"
								? {
										...column,
										searchResultCalculation: {
											expression: term(literal("Updated")),
										},
									}
								: column,
						),
					},
				},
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
				const candidate = produce(doc, (draft) => {
					draft.modules = { ...doc.modules, [menu.uuid]: changed };
				});
				expect(
					calculatedColumnTypeCheck(
						menuWithInheritedCaseSettings(candidate, menu.uuid) ?? changed,
						menu.uuid,
						candidate,
					),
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
			const doc = produce(outcome.draft.doc, (draft) => {
				draft.appSettings.runsOnlyOn = "web-apps";
			});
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
