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
import {
	advancedFixture,
	HOUSEHOLDS,
	MEMBERS,
	UNDER_TEST,
} from "@/lib/commcare/__tests__/advancedPlacementFixture";
import { tileFixture } from "@/lib/commcare/__tests__/tileFixture";
import { compileCcz } from "@/lib/commcare/compiler";
import { expandDoc } from "@/lib/commcare/expander";
import { calculatedColumnTypeCheck } from "@/lib/commcare/validator/rules/case-list/calculatedColumnTypeCheck";
import { caseFormContext } from "@/lib/commcare/validator/rules/case-list/caseFormContext";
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
	prop,
	term,
	whenInput,
} from "@/lib/domain/expression";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import {
	NAMED_TILE_SLOTS,
	namedTileSlotsSchema,
	orderedColumns,
	simpleSearchInputDef,
} from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import { searchResultCaseValue } from "@/lib/domain/searchResultCaseValue";
import type { Uuid } from "@/lib/domain/uuid";
import { findingLine } from "@/lib/publish/hqFindingCopy";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import type { AppJson } from "../../caseList/__tests__/listReading";
import { heldAppOf } from "../../held";
import { readHqApp } from "../../index";
import { sameXPathText } from "../../syntaxCompare";

type JsonObject = Record<string, unknown>;

const VILLAGE = "00000000-0000-4000-8000-0000000c2a01" as Uuid;
const COLUMN_UUID = "00000000-0000-4000-8000-0000000c2a02" as Uuid;
const CLIENT_NAME = "00000000-0000-4000-8000-0000000c2a03" as Uuid;
const INLINE_OWN_PROPERTY =
	"instance('results:inline')/results/case[not(commcare_is_related_case = true())][@case_id = current()/@case_id]/village";
const COLUMN =
	"menus-and-case-lists/usexpathexpression-field-xpath-outside-valueexpression";
const MISSING_QUERY = "menus-and-case-lists/search-calculation-without-query";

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

describe("expanded Details above a form", () => {
	const path =
		"instance('search-input:results')/input/field[@name = 'village']";
	const prompt = `if(count(current()/../../results) > 0, concat('Entered [', if(count(${path}) > 0, string(${path}), ''), ']'), 'Local')`;
	function tiled(
		layout: "own" | "borrowed" | "fallback",
		field: string,
		inline = false,
	) {
		const owner = layout === "borrowed" ? 1 : 0;
		const doc = editDoc(
			tileFixture(
				layout === "own" ? "persistent-inline" : "persistent-external",
			),
			(draft) => {
				draft.appSettings.runsOnlyOn = "web-apps";
				const menu = draft.modules[draft.moduleOrder[owner]];
				menu.caseSearchConfig = inline ? { formsReadSearch: true } : {};
				menu.caseListConfig?.searchInputs.push(
					simpleSearchInputDef(
						VILLAGE,
						"village",
						"Village",
						"text",
						"village",
					),
				);
				const context =
					draft.modules[draft.moduleOrder[0]].caseListConfig?.contextAboveForm;
				if (context?.kind === "menu-tile") delete context.expression;
			},
		);
		const body = exportedBody(doc, {
			root: { cloudcare_enabled: true },
		}) as AppJson;
		if (layout === "fallback") body.modules[1].case_details.long.columns = [];
		const detail = body.modules[owner].case_details.long;
		detail.columns.push({
			...detail.columns[0],
			field,
			useXpathExpression: true,
			header: { en: "Found in" },
		});
		return body;
	}

	it.each([
		["own", `string(${path})`, false],
		["own", prompt, false],
		["borrowed", prompt, false],
		["borrowed", `string(${village})`, true],
		[
			"borrowed",
			`if(count(current()/../../results) > 0, string(${village}), case_name)`,
			true,
		],
		["fallback", prompt, false],
	] as const)(
		"identifies the %s field without its query for %s",
		async (layout, field, inline) => {
			const stopped = await read(tiled(layout, field, inline));
			expect(stopped.findings).toMatchObject([
				{
					code: MISSING_QUERY,
					place: { kind: "case-detail", menu: layout === "borrowed" ? 1 : 0 },
					detail: { reason: "search-result-calculation-placement" },
				},
			]);
		},
	);

	it("keeps the owner's inline answer as a saved alternative across publication", async () => {
		const original = editDoc(tileFixture("persistent-external"), (draft) => {
			draft.appSettings.runsOnlyOn = "web-apps";
			const context =
				draft.modules[draft.moduleOrder[0]].caseListConfig?.contextAboveForm;
			if (context?.kind === "menu-tile") delete context.expression;
			const owner = draft.modules[draft.moduleOrder[1]];
			owner.caseSearchConfig = { formsReadSearch: true };
			const list = owner.caseListConfig;
			if (!list) throw new Error("Missing borrowed tile.");
			list.searchInputs.push(
				simpleSearchInputDef(VILLAGE, "village", "Village", "text", "village"),
			);
			list.columns.push({
				...calculatedColumn(COLUMN_UUID, "Found in", term(input(VILLAGE)), {
					notOnList: true,
					visibleInList: false,
				}),
				searchResultCalculation: {
					expression: term(prop("visit", "case_name")),
				},
			});
			list.listColumnOrder.push(COLUMN_UUID);
			list.detailColumnOrder.push(COLUMN_UUID);
		});
		assertAdmittedDoc(original);
		const body = exportedBody(original, {
			root: { cloudcare_enabled: true },
		}) as AppJson;
		const saved = body.modules[1].case_details.long.columns[1].field;
		expect(saved).toBe(
			`if(count(current()/../../results) > 0, case_name, ${guard(village)})`,
		);
		const result = readHqApp(
			await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			{ claims: "full" },
		);
		expect(result.defects).toEqual([]);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const { doc, facts } = result.draft;
		const owner = doc.modules[doc.moduleOrder[1]].caseListConfig;
		if (!owner) throw new Error("Missing answer owner.");
		expect(owner.columns).toContainEqual(
			expect.objectContaining({
				header: "Found in",
				expression: term(input(owner.searchInputs[0].uuid)),
				searchResultCalculation: {
					expression: term(prop("visit", "case_name")),
				},
			}),
		);
		expect([...result.claims.records()]).toContainEqual(
			expect.objectContaining({
				where: "/modules/1/case_details/long/columns/1/field",
				entry: "menus-and-case-lists/standalone-search-result-calculation",
			}),
		);
		expect(
			facts.rewrites.some(
				(rewrite) =>
					rewrite.pointer === "/modules/1/case_details/long/columns/1/field",
			),
		).toBe(false);
		expect(
			(exportedBody(doc) as AppJson).modules[1].case_details.long.columns[1]
				.field,
		).toBe(saved);
	});

	it.each([
		["own", true, `string(${village})`, true],
		[
			"own",
			false,
			"if(count(current()/../../results) > 0, 'Found', 'Local')",
			true,
		],
		[
			"own",
			false,
			`if(count(current()/../../results) > 0, if(false(), string(${path}), case_name), 'Local')`,
			false,
		],
		["borrowed", true, `if(false(), string(${village}), case_name)`, false],
	] as const)(
		"keeps an available %s calculation (inline %s) for %s",
		async (layout, inline, field, webOnly) => {
			const accepted = readHqApp(
				await inputFor(tiled(layout, field, inline), {
					recordDialect: recordDialectRoundTrip,
				}),
			);
			expect(accepted.defects).toEqual([]);
			if (accepted.kind !== "read")
				throw new Error(JSON.stringify(accepted.findings));
			// The raw reader leaves platform selection for review. An inline
			// answer or a separate Search requires Web Apps. A dead answer alone
			// leaves both devices available.
			const doc = webOnly
				? produce(accepted.draft.doc, (draft) => {
						draft.appSettings.runsOnlyOn = "web-apps";
					})
				: accepted.draft.doc;
			assertAdmittedDoc(doc);
			expect(
				doc.modules[doc.moduleOrder[0]].caseListConfig?.contextAboveForm,
			).toMatchObject({
				kind: layout === "own" ? "own-tile" : "menu-tile",
				expandDetails: true,
			});
			const owner = doc.modules[doc.moduleOrder[layout === "own" ? 0 : 1]];
			expect(owner.caseListConfig?.columns).toContainEqual(
				expect.objectContaining({ kind: "calculated", header: "Found in" }),
			);
		},
	);
});

it.each([
	["short", `string(${village})`],
	["long", `string(${village})`],
	["short", INLINE_OWN_PROPERTY],
] as const)(
	"stops an inline %s calculation %s when an Advanced form chooses local cases",
	async (screen, field) => {
		const written = editDoc(app(true), (draft) => {
			draft.modules[draft.moduleOrder[0]].heldKind = "advanced";
		});
		const body = withColumn(written, field, screen) as AppJson;
		body.cloudcare_enabled = true;
		const stopped = await read(body);
		expect(stopped.findings).toMatchObject([
			{
				code: MISSING_QUERY,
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
				code: MISSING_QUERY,
				standing: "fix-in-hq",
				detail: {
					name: "Found in",
					reason: "search-result-calculation-placement",
				},
			},
		]);
		expect(findingLine(stopped.findings[0])).toMatchObject({
			named: "Found in",
			sentence: expect.stringContaining("without running the Search"),
		});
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

it.each([
	["short", "village"],
	["long", "village"],
	["long", "missing"],
] as const)(
	"reports an unavailable %s answer for %s when the forms appear in the menu above",
	async (screen, name) => {
		const path = `instance('search-input:results')/input/field[@name = '${name}']`;
		const field =
			screen === "short"
				? `string(${path})`
				: `if(count(current()/../../results) > 0, concat('Entered [', if(count(${path}) > 0, string(${path}), ''), ']'), 'Local')`;
		const body = withColumn(app(false), field, screen) as AppJson;
		body.cloudcare_enabled = true;
		const menu = body.modules[0];
		menu.put_in_root = true;
		expect(menu.search_config.auto_launch).toBe(true);
		expect(menu.search_config.inline_search).not.toBe(true);
		delete menu.search_config.search_button_display_condition;
		const stopped = await read(body);
		expect(stopped.findings).toMatchObject([
			{
				code: MISSING_QUERY,
				detail: { reason: "search-result-calculation-placement" },
			},
		]);
	},
);

it("keeps fixed Details text when the forms appear in the menu above", async () => {
	const body = withColumn(
		app(false),
		"if(count(current()/../../results) > 0, 'Found', 'Local')",
		"long",
	) as AppJson;
	body.cloudcare_enabled = true;
	body.modules[0].put_in_root = true;
	const accepted = readHqApp(
		await inputFor(body, { recordDialect: recordDialectRoundTrip }),
	);
	expect(accepted.defects).toEqual([]);
	if (accepted.kind !== "read")
		throw new Error(JSON.stringify(accepted.findings));
	const doc = accepted.draft.doc;
	expect(doc.modules[doc.moduleOrder[0]]).toMatchObject({
		formsInMenuAbove: true,
		caseListConfig: {
			columns: expect.arrayContaining([
				expect.objectContaining({
					searchResultDetail: { text: "Found" },
					expression: term(literal("Local")),
				}),
			]),
		},
	});
});

it.each([
	["short", true],
	["short", false],
	["long", true],
	["long", false],
] as const)(
	"keeps a %s formula when the hidden Search answer cannot run (saved alternative %s)",
	async (screen, guarded) => {
		const answer =
			"string(instance('search-input:results')/input/field[@name = 'village'])";
		const expression = `if(1 = 0, ${answer}, case_name)`;
		const field = guarded
			? `if(count(current()/../../results) > 0, ${expression}, 'Other')`
			: expression;
		const body = withColumn(app(false), field, screen) as AppJson;
		body.cloudcare_enabled = true;
		body.modules[0].search_config.search_button_display_condition = "1 = 0";
		const accepted = readHqApp(
			await inputFor(body, { recordDialect: recordDialectRoundTrip }),
		);
		if (accepted.kind !== "read")
			throw new Error(JSON.stringify(accepted.findings));
		const doc = produce(accepted.draft.doc, (draft) => {
			draft.appSettings.runsOnlyOn = "web-apps";
		});
		assertAdmittedDoc(doc);
		const column = doc.modules[doc.moduleOrder[0]].caseListConfig?.columns.find(
			(candidate) => candidate.header === "Found in",
		);
		if (column?.kind !== "calculated") throw new Error("Missing calculation");
		expect(column.searchResultCalculation?.searchOnly === true).toBe(!guarded);
		const remote = column.searchResultCalculation?.expression;
		expect(remote?.kind).toBe("if");
		expect(remote).toHaveProperty(
			"then",
			expect.objectContaining({ kind: "call", fn: "string" }),
		);
		const localValue = searchResultCaseValue(column);
		expect(localValue).toHaveProperty("then.term.value", "");
		expect(localValue).toMatchObject({
			kind: "if",
			else: { term: { property: "case_name" } },
		});
		const printed = (exportedBody(doc) as AppJson).modules[0].case_details;
		expect(sameXPathText(field, String(printed[screen].columns[0].field))).toBe(
			true,
		);
		if (guarded || screen !== "short") return;
		const options = {
			runtimeTarget: {
				server: "production",
				domain: "local-case-test",
				appId: "local-case-test",
			},
		} as const;
		const archive = new AdmZip(
			compileCcz(expandDoc(doc, options), doc.appName, doc, options),
		);
		const suite = parseDocument(archive.readAsText("suite.xml"), {
			xmlMode: true,
		});
		const local = findAll(
			(node) => node.name === "detail" && node.attribs.id === "m0_case_short",
			suite.children,
		);
		expect(local).toHaveLength(1);
		const formulas = findAll(
			(node) => node.name === "xpath" && !!node.attribs.function,
			local[0].children,
		);
		expect(
			formulas.some((node) => sameXPathText(field, node.attribs.function)),
		).toBe(true);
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

describe("Search placement by screen", () => {
	// The Basic menu runs its own query. A second entry chooses the same
	// household on the device. Narrowing the next list by that choice
	// suppresses just the parent's confirmation.
	function choices(
		narrow: boolean,
		named?: "implicit" | "explicit" | "duplicate",
		borrowed = false,
	) {
		const list = caseListConfig(
			named
				? NAMED_TILE_SLOTS.map((header) => ({ field: "case_name", header }))
				: [{ field: "case_name", header: "Name" }],
		);
		list.searchInputs.push(
			simpleSearchInputDef(VILLAGE, "village", "Village", "text", "village"),
		);
		if (named) {
			list.tile = {
				namedSlots: namedTileSlotsSchema.parse(
					Object.fromEntries(
						NAMED_TILE_SLOTS.map((slot, i) => [slot, list.columns[i].uuid]),
					),
				),
			};
			if (named === "explicit")
				list.columns[0].sort = { direction: "desc", priority: 0 };
			list.columns.unshift(
				calculatedColumn(COLUMN_UUID, "Village", term(input(VILLAGE)), {
					visibleInDetail: false,
				}),
			);
			list.listColumnOrder.unshift(COLUMN_UUID);
			list.detailColumnOrder.unshift(COLUMN_UUID);
			if (named === "duplicate") {
				const other = calculatedColumn(
					testUuid("other-village"),
					"Village again",
					term(input(VILLAGE)),
					{
						visibleInDetail: false,
						sort: { direction: "desc", priority: 0 },
					},
				);
				list.columns.splice(1, 0, other);
				list.listColumnOrder.splice(1, 0, other.uuid);
				list.detailColumnOrder.splice(1, 0, other.uuid);
			}
		}
		if (borrowed)
			return editDoc(tileFixture("persistent-external"), (doc) => {
				doc.appSettings.runsOnlyOn = "web-apps";
				const owner = doc.modules[doc.moduleOrder[1]];
				owner.caseSearchConfig = { formsReadSearch: true };
				owner.caseListConfig = list;
			});
		const parent = testUuid("village-household");
		return advancedFixture({
			menu: "members",
			formType: "followup",
			configure(doc) {
				doc.appSettings.runsOnlyOn = "web-apps";
				doc.modules[HOUSEHOLDS].caseSearchConfig = { formsReadSearch: true };
				doc.modules[HOUSEHOLDS].caseListConfig = list;
				doc.caseTypes
					?.find((type) => type.name === "household")
					?.properties.push({
						name: "village",
						label: proseText("Village"),
						data_type: "text",
					});
				doc.forms[UNDER_TEST].caseSelections = [
					{
						uuid: parent,
						name: "Household",
						tag: "household",
						caseType: "household",
						source: { kind: "choose", module: HOUSEHOLDS },
					},
					{
						uuid: testUuid("village-member"),
						name: "Member",
						tag: "member",
						caseType: "member",
						source: {
							kind: "choose",
							module: MEMBERS,
							...(narrow && {
								under: { selection: parent, identifier: "parent" },
							}),
						},
					},
				];
			},
		}).doc;
	}

	it.each([
		[true, false],
		[true, true],
		[false, false],
	] as const)(
		"checks each shared field (narrowed %s, separate answer guard %s)",
		async (narrow, guarded) => {
			const body = sortedBody(
				choices(narrow),
				[["Village", village]],
				[["Village", guarded ? guard(village) : village]],
			);
			body.modules[0].case_details.short.sort_elements = [];
			const result = readHqApp(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
				{ claims: "full" },
			);
			expect(result.defects).toEqual([]);
			expect(result.kind).toBe("account");
			const paths = [`${shortPath}/1/field`, `${longPath}/1/field`];
			const claims = [...result.claims.records()].filter(
				(claim) =>
					claim.key === "schema:DetailColumn.field" &&
					paths.includes(claim.where),
			);
			expect(claims).toHaveLength(2);
			expect(claims).toContainEqual(
				expect.objectContaining({ where: paths[0], entry: MISSING_QUERY }),
			);
			expect(claims).toContainEqual(
				expect.objectContaining({
					where: paths[1],
					entry: narrow
						? "menus-and-case-lists/standalone-search-result-calculation"
						: MISSING_QUERY,
				}),
			);
		},
	);

	it("reports both occurrences when the action itself is unavailable", async () => {
		const answer =
			"instance('search-input:results')/input/field[@name = 'village']";
		const field = `if(count(current()/../../results) > 0, string(${answer}), case_name)`;
		const fields = [["Village", field]] as const;
		const body = sortedBody(app(false), fields, fields);
		body.modules[0].case_details.short.sort_elements = [];
		body.modules[0].search_config.search_button_display_condition = "false()";
		const stopped = await read(body);
		expect(stopped.findings).toHaveLength(2);
		expect(stopped.findings).toEqual(
			expect.arrayContaining(
				["case-list", "case-detail"].map((kind) =>
					expect.objectContaining({
						code: MISSING_QUERY,
						place: expect.objectContaining({ kind }),
						detail: expect.objectContaining({
							reason: "search-result-calculation-placement",
						}),
					}),
				),
			),
		);
	});

	it.each([
		["implicit", false],
		["explicit", false],
		["duplicate", false],
		["implicit", true],
		["explicit", true],
		["duplicate", true],
	] as const)(
		"checks the sort field outside a named tile's slots (%s order, borrowed %s)",
		async (order, borrowed) => {
			const doc = choices(true, order, borrowed);
			const menu = doc.moduleOrder[0];
			const owner = borrowed ? 1 : 0;
			const errors = borrowed
				? caseFormContext(doc.modules[menu], menu, doc)
				: calculatedColumnTypeCheck(doc.modules[menu], menu, doc);
			const body = exportedBody(doc, {
				root: { cloudcare_enabled: true },
			}) as AppJson;
			const short = body.modules[owner].case_details.short;
			expect(short.case_tile_template).toBe("icon_text_grid");
			expect(short.columns[0].field).toContain("search-input:results:inline");
			expect(short.columns[0].case_tile_field).toBeFalsy();
			if (order === "duplicate") {
				expect(short.columns[1].field).toBe(short.columns[0].field);
				expect(short.columns[1].case_tile_field).toBeFalsy();
				expect(short.sort_elements[0].field).toBe("_cc_calculated_1");
			}
			const result = readHqApp(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
				{ claims: "full" },
			);
			expect(result.defects).toEqual([]);
			const fieldEntries = (index: number) =>
				[...result.claims.records()]
					.filter(
						(claim) =>
							claim.key === "schema:DetailColumn.field" &&
							claim.where ===
								`/modules/${owner}/case_details/short/columns/${index}/field`,
					)
					.map((claim) => claim.entry);
			const held = "menus-and-case-lists/standalone-search-result-calculation";
			expect(fieldEntries(0)).toEqual([
				order === "explicit" ? held : MISSING_QUERY,
			]);
			if (order === "duplicate") expect(fieldEntries(1)).toEqual([held]);
			if (order !== "explicit") {
				expect(errors).toMatchObject([
					{
						code: borrowed
							? "CASE_FORM_CONTEXT_INVALID"
							: "CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
						...(!borrowed && { details: { columnUuid: COLUMN_UUID } }),
					},
				]);
				expect(result.kind).toBe("account");
			} else {
				expect(errors).toEqual([]);
				if (result.kind !== "read")
					throw new Error(JSON.stringify(result.findings));
				const readDoc = result.draft.doc;
				const config =
					readDoc.modules[readDoc.moduleOrder[owner]].caseListConfig;
				expect(config?.columns).toContainEqual(
					expect.objectContaining({ kind: "calculated", header: "Village" }),
				);
			}
		},
	);
});

describe("a list column that reads a search's results", () => {
	const heldAnswer =
		"menus-and-case-lists/standalone-search-result-calculation";
	const roster = "count(current()/../../results)";
	const saved = (result: string, local = guard(village)) =>
		`if(${roster} > 0, ${result}, ${local})`;
	const ordinary = saved("case_name");
	const resultLabel = `concat(case_name, ${guard(village)})`;
	const savedLabel = saved(resultLabel, "case_name");
	const sortSite = {
		key: "schema:SortElement.sort_calculation",
		where: "/modules/0/case_details/short/sort_elements/0/sort_calculation",
	};
	const equalSort =
		"menus-and-case-lists/sort-calculation-equal-to-the-referenced-calculated-column";
	const differentSort =
		"menus-and-case-lists/field-and-a-differing-sort-calculation-on-any-other-column";
	const conditional = saved("if(case_name = 'Ada', 'A', 'B')");
	const alias = saved("cond(case_name = 'Ada', 'A', 'B')");

	// Results uses the source comparison and Details the print comparison.
	// A saved alternative belongs to its column, even when sorted.
	it.each([
		["same", ordinary, ordinary, ""],
		["space", ordinary, saved(" case_name"), ""],
		["self", ordinary, saved("./case_name"), ""],
		[
			"guard",
			saved(resultLabel, "'local'"),
			saved(resultLabel.replace(guard(village), village), "'local'"),
			"",
		],
		[
			"nonzero",
			`if(${roster} != 0, case_name, ${guard(village)})`,
			ordinary,
			"",
		],
		[
			"swapped",
			`if(${roster} = 0, ${guard(village)}, case_name)`,
			ordinary,
			"",
		],
		[
			"negated",
			`if(not(1 <= ${roster}), ${guard(village)}, case_name)`,
			ordinary,
			"",
		],
		["sort calculation", savedLabel, savedLabel, savedLabel],
		["if then cond", conditional, alias, ""],
		["cond then if", alias, conditional, ""],
		["exact cond", alias, alias, ""],
		[
			"different cond source",
			alias,
			alias.replace("case_name", "./case_name"),
			"",
		],
		["different cond spacing", alias, alias.replace("cond(", "cond( "), ""],
	] as const)(
		"keeps a sorted inline Search calculation and its saved alternative (%s)",
		async (_spelling, field, detail, calculation) => {
			const fields = (formula: string) =>
				[
					["Answer", guard(village)],
					["Selected case", formula],
				] as const;
			const body = sortedBody(app(true), fields(field), fields(detail));
			const short = body.modules[0].case_details.short;
			const sorted = short.sort_elements[1];
			short.sort_elements = [
				{ ...sorted, direction: "descending", sort_calculation: calculation },
			];
			const result = readHqApp(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
				{ claims: "full" },
			);
			expect(result.defects).toEqual([]);
			if (calculation) {
				expect(result.kind).toBe("account");
				expect([...result.claims.records()]).toContainEqual(
					expect.objectContaining({ ...sortSite, entry: differentSort }),
				);
			} else {
				if (result.kind !== "read")
					throw new Error(JSON.stringify(result.findings));
				const { doc } = result.draft;
				const list = doc.modules[doc.moduleOrder[0]].caseListConfig;
				expect(list?.columns).toContainEqual(
					expect.objectContaining({
						header: "Selected case",
						sort: expect.objectContaining({ direction: "desc", priority: 0 }),
						searchResultCalculation: expect.objectContaining({
							expression: expect.anything(),
						}),
					}),
				);
				const published = servedExport(doc, {
					root: { cloudcare_enabled: true },
				});
				const printed = (published.body as AppJson).modules[0].case_details;
				expect(printed.short.sort_elements).toMatchObject([
					{ field: "_cc_calculated_2", direction: "descending" },
				]);
			}
			const claims = [...result.claims.records()].filter(
				(claim) => claim.key === "schema:DetailColumn.field",
			);
			for (const base of [shortPath, longPath]) {
				const entries = (index: number) =>
					claims
						.filter((claim) => claim.where === `${base}/${index}/field`)
						.map((claim) => claim.entry);
				expect(entries(1)).toEqual([heldAnswer]);
				expect(entries(2)).toEqual([heldAnswer]);
			}
		},
	);

	// HQ uses a supplied sort calculation in place of the complete column.
	// A first-visible ascending sort could otherwise disappear as implicit.
	function firstVisibleAnswer(calculation: string) {
		const values = [["Village", ordinary]] as const;
		const body = sortedBody(app(true), values, values);
		const short = body.modules[0].case_details.short;
		short.columns[0].format = "invisible";
		short.sort_elements[0].sort_calculation = calculation;
		return body;
	}

	it.each([
		["saved answer", guard(village)],
		["Results", "case_name"],
		["entire formula", ordinary],
	])(
		"refuses an inline sort calculation replacing the projected value (%s)",
		async (_arm, calculation) => {
			const result = readHqApp(
				await inputFor(firstVisibleAnswer(calculation), {
					recordDialect: recordDialectRoundTrip,
				}),
				{ claims: "full" },
			);
			expect(result.defects).toEqual([]);
			if (result.kind !== "account")
				throw new Error("The sort override would be lost.");
			const entry = differentSort;
			expect(result.findings).toContainEqual(
				expect.objectContaining({ code: entry }),
			);
			expect([...result.claims.records()]).toContainEqual(
				expect.objectContaining({ ...sortSite, entry }),
			);
			for (const base of [shortPath, longPath])
				expect([...result.claims.records()]).toContainEqual(
					expect.objectContaining({
						where: `${base}/1/field`,
						entry: heldAnswer,
					}),
				);
		},
	);

	it.each([
		[guard(village), false],
		["if(case_name = 'Ada', ' ', 2)", false],
		["concat(if(case_name = 'Ada', ' ', '2'), '')", false],
		["concat(if(case_name = 'Ada', 'A', '2'), '')", true],
		["if(case_name = 'Ada', '2', 2)", true],
	] as const)(
		"checks whether a repeated sort calculation preserves the actual key (%s)",
		async (field, same) => {
			const values = [["Priority", field]] as const;
			const body = sortedBody(app(true), values, []);
			body.modules[0].case_details.short.sort_elements[0].sort_calculation =
				field;
			const result = readHqApp(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
				{ claims: "full" },
			);
			expect(result.defects).toEqual([]);
			expect([...result.claims.records()]).toContainEqual(
				expect.objectContaining({
					...sortSite,
					entry: same ? equalSort : differentSort,
				}),
			);
			if (!same) {
				expect(result.kind).toBe("account");
				return;
			}
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			const { doc } = result.draft;
			const menu = doc.moduleOrder[0];
			const list = doc.modules[menu].caseListConfig;
			expect(list?.columns).toContainEqual(
				expect.objectContaining({
					header: "Priority",
					sort: expect.objectContaining({ direction: "asc" }),
				}),
			);
			const published = servedExport(doc, {
				root: { cloudcare_enabled: true },
			});
			const short = (published.body as AppJson).modules[0].case_details.short;
			expect(short.sort_elements).toMatchObject([
				{
					field: "_cc_calculated_1",
					direction: "ascending",
					sort_calculation: "",
				},
			]);
			const again = readHqApp(await readBackInput(doc, published));
			if (again.kind !== "read")
				throw new Error(JSON.stringify(again.findings));
			expect(again.draft.doc.modules[menu].caseListConfig).toEqual(list);
		},
	);

	it.each(["no sort", "plain", "string"])(
		"keeps a saved alternative on both screens of an inline owner (default order %s)",
		async (order) => {
			const field = ordinary;
			const values = [["Village", field]] as const;
			const body =
				order === "no sort"
					? sortedBody(app(true), values, values)
					: firstVisibleAnswer("");
			const short = body.modules[0].case_details.short;
			if (order === "no sort") short.sort_elements = [];
			if (order === "string")
				Object.assign(short.sort_elements[0], { type: "string", blanks: "" });
			const result = readHqApp(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
				{ claims: "full" },
			);
			expect(result.defects).toEqual([]);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			const { doc, facts } = result.draft;
			const menu = doc.moduleOrder[0];
			const list = doc.modules[menu].caseListConfig;
			if (!list) throw new Error("Missing Search list.");
			expect(list.columns.every((column) => !column.sort)).toBe(true);
			expect(list.columns).toContainEqual(
				expect.objectContaining({
					header: "Village",
					expression: term(input(list.searchInputs[0].uuid)),
					searchResultCalculation: {
						expression: term(prop("client", "case_name")),
					},
				}),
			);
			const published = servedExport(doc, {
				root: { cloudcare_enabled: true },
			});
			for (const screen of ["short", "long"] as const) {
				const where = `/modules/0/case_details/${screen}/columns/1/field`;
				expect([...result.claims.records()]).toContainEqual(
					expect.objectContaining({
						where,
						entry: "menus-and-case-lists/standalone-search-result-calculation",
					}),
				);
				expect(
					facts.rewrites.some((rewrite) => rewrite.pointer === where),
				).toBe(false);
				expect(
					(published.body as AppJson).modules[0].case_details[screen].columns[1]
						.field,
				).toBe(field);
			}
			const again = readHqApp(await readBackInput(doc, published));
			if (again.kind !== "read")
				throw new Error(JSON.stringify(again.findings));
			expect(again.draft.doc.modules[menu].caseListConfig).toEqual(list);
		},
	);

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

	it.each(["short", "long"] as const)(
		"distinguishes a named answer count from a condition on the %s detail",
		async (screen) => {
			const count = `count(${village})`;
			const column = (test: string) => {
				const body = withColumn(
					app(true),
					`if(${test}, 'present', 'missing')`,
					screen,
				);
				body.cloudcare_enabled = true;
				return body;
			};
			const rejected = await read(column(count));
			expect(rejected.findings).toMatchObject([{ code: COLUMN }]);

			const accepted = readHqApp(
				await inputFor(column(`${count} > 0`), {
					recordDialect: recordDialectRoundTrip,
				}),
			);
			expect(accepted.defects).toEqual([]);
			if (accepted.kind !== "read")
				throw new Error(JSON.stringify(accepted.findings));
			const saved = exportedBody(accepted.draft.doc) as AppJson;
			expect(saved.modules[0].case_details[screen].columns[0].field).toContain(
				count,
			);
		},
	);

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

	it.each(["village", "dob"])(
		"sorts on the qualified inline result's %s",
		async (property) => {
			const source = app(true, property === "dob" ? "date" : "text");
			const field = INLINE_OWN_PROPERTY.replace("/village", `/${property}`);
			const body = withColumn(source, field) as AppJson;
			body.cloudcare_enabled = true;
			body.modules[0].case_details.short.sort_elements = [
				{
					field: "_cc_calculated_0",
					type: "plain",
					direction: "descending",
					blanks: "first",
					display: { en: "" },
					sort_calculation: "",
					doc_type: "SortElement",
				},
			];
			const outcome = readHqApp(
				await inputFor(body, {
					held: heldAppOf(source),
					recordDialect: recordDialectRoundTrip,
				}),
			);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const doc = produce(outcome.draft.doc, (draft) => {
				draft.appSettings.runsOnlyOn = "web-apps";
			});
			assertAdmittedDoc(doc);
			const config = doc.modules[doc.moduleOrder[0]].caseListConfig;
			expect(config?.columns[0]).toMatchObject({
				kind: "calculated",
				sort: { priority: 0, direction: "desc" },
				...(property === "village"
					? { inlineResultProperty: true }
					: {
							searchResultCalculation: {
								searchOnly: true,
								expression: {
									kind: "project",
									of: { source: "search-results" },
									value: { property },
								},
							},
						}),
			});
			const published = servedExport(doc, {
				root: { cloudcare_enabled: true },
			});
			const short = (published.body as AppJson).modules[0].case_details.short;
			expect(short.columns[0].field).toBe(field);
			expect(short.sort_elements[0]).toMatchObject({
				field: "_cc_calculated_0",
				direction: "descending",
			});
			const again = readHqApp(await readBackInput(doc, published));
			if (again.kind !== "read")
				throw new Error(JSON.stringify(again.findings));
			expect(
				again.draft.doc.modules[doc.moduleOrder[0]].caseListConfig,
			).toEqual(config);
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

	it.each([
		[
			"answer",
			"string(instance('search-input:results')/input/field[@name = 'village'])",
		],
		["returned cases", "count(instance('results')/results/case)"],
	] as const)(
		"preserves the standalone %s sort when publishing back to HQ",
		async (source, field) => {
			const body = sortedBody(app(false), [["Priority", field]], []);
			const { short } = body.modules[0].case_details;
			short.sort_elements[0].direction = "descending";
			const result = readHqApp(
				await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			const doc = produce(result.draft.doc, (draft) => {
				draft.appSettings.runsOnlyOn = "web-apps";
			});
			assertAdmittedDoc(doc);
			const menu = doc.moduleOrder[0];
			const list = doc.modules[menu].caseListConfig;
			expect(list?.columns[1]).toMatchObject({
				sort: { direction: "desc", priority: 0 },
				...(source === "answer"
					? { searchResultDetail: { onList: true } }
					: { searchResultCalculation: { searchOnly: true } }),
			});
			const published = servedExport(doc, {
				root: { cloudcare_enabled: true },
			});
			const printed = (published.body as AppJson).modules[0].case_details.short;
			expect(printed.columns[1].field).toBe(field);
			expect(printed.sort_elements).toMatchObject([
				{ field: "_cc_calculated_1", direction: "descending" },
			]);
			const again = readHqApp(await readBackInput(doc, published));
			if (again.kind !== "read")
				throw new Error(JSON.stringify(again.findings));
			expect(again.draft.doc.modules[menu].caseListConfig).toEqual(list);
		},
	);

	it("preserves mixed column text in the list and standalone Search Details across publish and reread", async () => {
		// The leading comparison reads the displayed case on its right.
		// Replacing the calculation with a constant label would hide that.
		const other =
			"if(count(instance('results')/results/case[@case_id != @case_id]) = 1, 'one other', 0)";
		const detail = saved(
			`concat('Found: ', ${other})`,
			"concat('Local: ', ./case_name)",
		);
		const flag = "if(case_name = 'Ada', case_name != 'Bo', 0)";
		const label = `concat('Status: ', string(if(case_name = 'Ada', outcome_note, 7)), ' / ', ${flag})`;
		const body = sortedBody(
			app(false),
			[["Status", label]],
			[["Submitted village", detail]],
		);
		body.modules[0].case_details.short.sort_elements = [];
		const result = readHqApp(
			await inputFor(body, { recordDialect: recordDialectRoundTrip }),
			{ claims: "full" },
		);
		expect(result.defects).toEqual([]);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const { doc, facts } = result.draft;
		const menu = doc.modules[doc.moduleOrder[0]];
		const list = menu.caseListConfig;
		const note = doc.caseTypes
			?.find((type) => type.name === menu.caseType)
			?.properties.find((property) => property.name === "outcome_note");
		expect(note).toBeDefined();
		expect(note?.data_type ?? "text").toBe("text");
		const status = list?.columns.find((column) => column.header === "Status");
		expect(status).toMatchObject({
			expression: {
				kind: "concat",
				parts: [
					{ term: { value: "Status: " } },
					{
						kind: "call",
						fn: "string",
						args: [{ kind: "if", else: { term: { value: 7 } } }],
					},
					{ term: { value: " / " } },
					{ kind: "if", else: { term: { value: 0 } } },
				],
			},
		});
		expect(status).toHaveProperty("expression.parts.3.then.kind", "neq");
		const id = { term: { kind: "prop", property: "case_id" } };
		const column = list?.columns.find(
			(one) => one.header === "Submitted village",
		);
		expect(column).toMatchObject({
			notOnList: true,
			expression: {
				kind: "concat",
				parts: [
					{ term: { value: "Local: " } },
					{ term: { property: "case_name" } },
				],
			},
			searchResultCalculation: {
				expression: {
					kind: "concat",
					parts: [
						{ term: { value: "Found: " } },
						{
							kind: "if",
							cond: {
								kind: "eq",
								left: {
									kind: "count",
									via: {
										source: "search-results",
										includeRelatedSearchRows: true,
										where: [{ kind: "neq", left: id, right: id }],
									},
								},
								right: { term: { value: 1 } },
							},
							else: { term: { value: 0 } },
						},
					],
				},
			},
		});
		expect(column).toHaveProperty(
			"searchResultCalculation.expression.parts.1.then.term.value",
			"one other",
		);
		const claims = [...result.claims.records()];
		for (const [base, entry] of [
			[
				shortPath,
				"menus-and-case-lists/usexpathexpression-field-xpath-lifting-into-valueexpression",
			],
			[longPath, heldAnswer],
		]) {
			const where = `${base}/1/field`;
			expect(claims).toContainEqual(
				expect.objectContaining({
					key: "schema:DetailColumn.field",
					where,
					entry,
					standing: "held",
				}),
			);
			expect(facts.rewrites.some((rewrite) => rewrite.pointer === where)).toBe(
				false,
			);
		}
		const published = servedExport(doc, { root: { cloudcare_enabled: true } });
		const { short, long } = (published.body as AppJson).modules[0].case_details;
		expect(sameXPathText(label, String(short.columns[1].field))).toBe(true);
		expect(sameXPathText(detail, String(long.columns[1].field))).toBe(true);
		const back = readHqApp(await readBackInput(doc, published));
		if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
		expect(back.draft.doc.modules[menu.uuid].caseListConfig).toEqual(list);
	});

	it.each([
		"concat('Total: ', if(case_name = 'Ada', 2, 'pending') + 1)",
		"if(string(if(case_name = 'Ada', 2, 'pending')) = '2', 'yes', 'no')",
	])(
		"keeps a converted selection in a calculation or guard in %s",
		async (field) => {
			const result = readHqApp(await inputFor(withColumn(app(false), field)));
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			const wire = exportedBody(result.draft.doc).modules as Array<{
				case_details: { short: { columns: Array<{ field: string }> } };
			}>;
			expect(
				sameXPathText(field, wire[0].case_details.short.columns[0].field),
			).toBe(true);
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
