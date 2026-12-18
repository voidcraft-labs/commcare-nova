/**
 * The hidden column Nova writes so CommCare HQ's build loads the session an
 * Android lookup sends (`suite/case-list/lookupSessionColumn.ts`), read back.
 *
 * Contract: Nova's export of a list whose lookup sends the worker's username,
 * where nothing else on the list loads the session, reads back as the
 * document it was (the generated column dropped, no finding), and the export
 * of the reading writes the same stored columns again. A column CommCare HQ
 * holds in the generated column's shape where Nova would write none (the
 * list already reads the session) stays a column of the list. When HQ's
 * list lacks the session, publishing adds the column and discloses the
 * change. A custom tile keeps its layout and offers only Web Apps.
 *
 * Plausible failures: a publish whose bring-in grows the list by a column on
 * every round, a column an author made in HQ lost on reading, or Nova's own
 * Web Apps app with a tiled lookup list refused on its next bring-in.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { type BlueprintDoc, calculatedColumn, plainColumn } from "@/lib/domain";
import { concat, literal, term } from "@/lib/domain/expression";
import { tileCell } from "@/lib/domain/modules";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { type ReaderInput, readHqApp } from "../../index";
import {
	lookupSessionApp as app,
	SESSION_LEFT_OUT,
	SESSION_LOADED,
	workerName,
} from "./lookupSessionApp";

const M = "menus-and-case-lists/";
const UNLOADED = `${M}lookup-extra-reads-unloaded-session`;
const CHANGE = "lookup-session-column-added";

type Short = {
	columns: Record<string, unknown>[];
	lookup_extras: { key: string; value: string }[];
	lookup_responses: { key: string }[];
};

function shortOf(body: Record<string, unknown>, menu = 0): Short {
	const modules = body.modules as {
		case_details: { short: Short };
	}[];
	const short = modules[menu]?.case_details.short;
	if (short === undefined) throw new Error("The export holds no list.");
	return short;
}

const GENERATED_FIELD =
	"substr(instance('commcaresession')/session/context/userid, 0, 0)";
const CONTEXT = "instance('commcaresession')/session/context";
const otherSessionFields = [
	"deviceid",
	"appversion",
	"drift",
	"window_width",
	"applanguage",
];

function listOf(doc: BlueprintDoc) {
	const config = doc.modules[doc.moduleOrder[0] ?? ""]?.caseListConfig;
	if (config === undefined) throw new Error("The reading holds no list.");
	return config;
}

function existing(doc: BlueprintDoc) {
	return {
		held: heldAppOf(doc),
		resolver: matchingResolver(
			doc.appId,
			externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
		),
	};
}

async function readList(
	body: Record<string, unknown>,
	input: Partial<ReaderInput> = {},
) {
	const outcome = readHqApp(await inputFor(body, input));
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	const { doc, declaration, facts } = outcome.draft;
	if (declaration.kind !== "choices")
		throw new Error("The reading offers no declaration.");
	return {
		doc,
		list: listOf(doc),
		choices: declaration.choices,
		platforms: declaration.choices.map((one) => one.runsOnlyOn ?? "both"),
		changes: facts.sameStateRewrites.filter((one) => one.register === CHANGE),
	};
}

const cell = { tile: tileCell(0, 0, 12, 1) };

describe("the hidden column that loads the session a lookup sends", () => {
	it("reads Nova's export back as the document, and the next export writes it again", async () => {
		const doc = app();
		const body = exportedBody(doc);
		const sent = shortOf(body).columns;
		expect(sent.at(-1)).toMatchObject({
			field: GENERATED_FIELD,
			format: "invisible",
			useXpathExpression: true,
		});
		const {
			doc: held,
			list: read,
			changes,
		} = await readList(body, {
			suiteDetails: SESSION_LOADED,
		});
		expect(changes).toEqual([]);
		expect(read.columns.map((column) => column.kind)).toEqual(["plain"]);
		expect(read.listColumnOrder).toHaveLength(1);
		expect(read.detailColumnOrder).toHaveLength(1);
		expect(shortOf(exportedBody(held)).columns).toEqual(sent);
	});

	it("reads it back where the case's detail holds a column the list does not", async () => {
		const doc = app([
			plainColumn(testUuid("lookup-column-name"), "case_name", "Name"),
			plainColumn(testUuid("lookup-column-notes"), "notes", "Notes", {
				visibleInList: false,
				notOnList: true,
			}),
		]);
		const body = exportedBody(doc);
		const sent = shortOf(body).columns;
		expect(sent.at(-1)).toMatchObject({ field: GENERATED_FIELD });
		const read = await readList(body);
		expect(read.changes).toEqual([]);
		expect(read.list.columns.map((column) => column.kind)).toEqual([
			"plain",
			"plain",
		]);
		expect(shortOf(exportedBody(read.doc)).columns).toEqual(sent);
	});

	it("keeps a column in its shape on a list that already loads the session", async () => {
		const doc = app([
			plainColumn(testUuid("lookup-column-name"), "case_name", "Name"),
			calculatedColumn(testUuid("lookup-column-worker"), "Worker", workerName),
		]);
		const body = exportedBody(doc, {
			modules: (modules) => {
				const short = (modules[0] as { case_details: { short: Short } })
					.case_details.short;
				short.columns.push({
					...(short.columns[0] as Record<string, unknown>),
					field: GENERATED_FIELD,
					format: "invisible",
					useXpathExpression: true,
					header: { en: "" },
				});
				return modules;
			},
		});
		const read = await readList(body, { suiteDetails: SESSION_LOADED });
		expect(read.list.columns).toHaveLength(3);
		expect(read.changes).toEqual([]);
	});

	it.each(["first bring-in", "HQ deleted the column"])(
		"keeps the lookup and discloses exactly one hidden column on publish (%s)",
		async (scenario) => {
			const doc = app();
			const body = exportedBody(doc);
			const source = shortOf(body);
			const removed = source.columns.pop();
			expect(removed).toMatchObject({ field: GENERATED_FIELD });
			const read = await readList(body, {
				suiteDetails: SESSION_LEFT_OUT,
				...(scenario === "first bring-in" ? {} : existing(doc)),
			});
			expect(read.platforms).toEqual(["both", "android", "web-apps"]);
			expect(read.list.deviceLookup).toEqual(listOf(doc).deviceLookup);
			expect(read.list.columns.map((one) => one.kind)).toEqual(["plain"]);
			const [name] = read.list.columns;
			expect(read.list.listColumnOrder).toEqual([name.uuid]);
			expect(read.list.detailColumnOrder).toEqual([name.uuid]);
			if (scenario === "HQ deleted the column") {
				expect(read.doc.moduleOrder).toEqual(doc.moduleOrder);
				expect(name.uuid).toBe(listOf(doc).columns[0].uuid);
			}
			expect(read.changes).toMatchObject([
				{
					entry: UNLOADED,
					path: "/modules/0/case_details/short/lookup_extras",
				},
			]);
			const emitted = shortOf(exportedBody(read.doc));
			expect(emitted.lookup_extras).toEqual(source.lookup_extras);
			expect(emitted.columns).toEqual([...source.columns, removed]);
		},
	);

	it("binds a calculated argument to the session loaded by the new column", async () => {
		const formula = concat(term(literal("Hi ")), workerName);
		const doc = app(undefined, {}, [
			{ name: "greeting", uuid: testUuid("greeting"), formula },
		]);
		const body = exportedBody(doc, {
			expand: { lookupSessionLists: new Set() },
		});
		const read = await readList(body, { suiteDetails: SESSION_LEFT_OUT });
		expect(read.list.deviceLookup?.extras).toEqual([
			{ name: "greeting", uuid: expect.any(String), formula },
		]);
		expect(read.changes).toHaveLength(1);
		const emitted = shortOf(exportedBody(read.doc));
		expect(emitted.lookup_extras).toEqual(shortOf(body).lookup_extras);
		expect(emitted.columns.at(-1)).toMatchObject({ field: GENERATED_FIELD });
	});

	it("keeps the two calculated arguments distinct beside a worker detail across publishes", async () => {
		const doc = app(undefined, {}, [
			{ name: "worker", expression: workerName },
			{
				name: "greeting",
				uuid: testUuid("greeting"),
				formula: concat(term(literal("Hi ")), workerName),
			},
			{
				name: "shout",
				uuid: testUuid("shout"),
				formula: {
					kind: "call",
					fn: "upper-case",
					args: [term(literal("hello"))],
				},
			},
		]);
		const body = exportedBody(doc, {
			expand: { lookupSessionLists: new Set() },
		});
		const source = shortOf(body);
		expect(source.lookup_extras[2]).toEqual({
			key: "shout",
			value: "upper-case('hello')",
		});
		const first = await readList(body, {
			suiteDetails: SESSION_LEFT_OUT,
			...existing(doc),
		});
		expect(first.list.deviceLookup).toEqual(listOf(doc).deviceLookup);
		expect(first.changes).toMatchObject([
			{
				entry: UNLOADED,
				path: "/modules/0/case_details/short/lookup_extras",
				alsoAt: [
					"/modules/0/case_details/short/lookup_action",
					"/modules/0/case_details/short/lookup_autolaunch",
				],
			},
		]);
		const published = exportedBody(first.doc);
		expect(shortOf(published).lookup_extras).toEqual(source.lookup_extras);
		expect(shortOf(published).columns).toEqual([
			...source.columns,
			expect.objectContaining({ field: GENERATED_FIELD, format: "invisible" }),
		]);
		const next = await readList(published, {
			suiteDetails: SESSION_LOADED,
			...existing(first.doc),
		});
		expect(next.list.deviceLookup).toEqual(listOf(doc).deviceLookup);
		expect(next.changes).toEqual([]);
		expect(shortOf(exportedBody(next.doc)).lookup_extras).toEqual(
			source.lookup_extras,
		);
	});

	it.each([
		`concat(${CONTEXT}/username, ' ', ${CONTEXT}/userid)`,
		`lower-case(${CONTEXT}/username)`,
		`if(1 = 1, ${CONTEXT}/username, 'guest')`,
		`if(-1 < 0, ${CONTEXT}/username, 'guest')`,
		`replace(replace(${CONTEXT}/username, '[ \\t\\r\\n]+', ' '), '^ | $', '')`,
		`if(${CONTEXT}/userid != '', ${CONTEXT}/username, 'guest')`,
		`cond(1 = 0, 'guest', 2 >= 1, ${CONTEXT}/username, ${CONTEXT}/userid)`,
	])("loads the session for a worker calculation (%s)", async (value) => {
		const body = exportedBody(app(), {
			expand: { lookupSessionLists: new Set() },
		});
		shortOf(body).lookup_extras[0].value = value;
		const read = await readList(body, { suiteDetails: SESSION_LEFT_OUT });
		expect(read.list.deviceLookup?.extras).toMatchObject([
			{ name: "worker", uuid: expect.any(String), formula: expect.any(Object) },
		]);
		expect(read.changes).toHaveLength(1);
		expect(shortOf(exportedBody(read.doc)).lookup_extras[0].value).toBe(value);
	});

	it.each(["1 = 0", "-1 > 0"])(
		"stops at the undeclared session in an unreachable worker read (%s)",
		async (test) => {
			const value = `if(${test}, ${CONTEXT}/username, 'guest')`;
			const body = exportedBody(app(), {
				expand: { lookupSessionLists: new Set() },
			});
			shortOf(body).lookup_extras[0].value = value;
			const outcome = readHqApp(
				await inputFor(body, { suiteDetails: SESSION_LEFT_OUT }),
				{ claims: "full" },
			);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "account")
				throw new Error("The unsupplied session was bound.");
			expect(
				[...outcome.claims.records()].filter(
					(row) =>
						row.key === "schema:Detail.lookup_extras" &&
						row.where === "/modules/0/case_details/short/lookup_extras",
				),
			).toMatchObject([
				{
					entry: `${M}lookup-extras-global-calculations`,
					standing: "held",
				},
			]);
			expect(outcome.findings.map((one) => one.code)).toEqual([
				"expressions-and-data/referenced-undeclared-instance-id-with-no-known-scheme-or-one",
			]);
			const loaded = exportedBody(
				app([calculatedColumn(testUuid("worker"), "Worker", workerName)]),
			);
			shortOf(loaded).lookup_extras[0].value = value;
			const read = await readList(loaded, { suiteDetails: SESSION_LOADED });
			expect(read.changes).toEqual([]);
			expect(shortOf(exportedBody(read.doc)).lookup_extras[0].value).toBe(
				value,
			);
			// A separate argument that always reads the worker supplies the
			// session for the entire lookup, even when it follows this one.
			const sibling = exportedBody(app(), {
				expand: { lookupSessionLists: new Set() },
			});
			shortOf(sibling).lookup_extras.unshift({ key: "fallback", value });
			const repaired = await readList(sibling, {
				suiteDetails: SESSION_LEFT_OUT,
			});
			expect(repaired.changes).toHaveLength(1);
			expect(shortOf(exportedBody(repaired.doc)).lookup_extras).toEqual(
				shortOf(sibling).lookup_extras,
			);
		},
	);

	it.each([
		...otherSessionFields.map((field) => ({
			list: "plain",
			values: [`${CONTEXT}/${field}`],
			held: false,
			noSuite: false,
		})),
		{
			list: "plain",
			values: [
				`concat(${CONTEXT}/username, concat(' ', ${CONTEXT}/appversion))`,
			],
		},
		{
			list: "plain",
			values: [`${CONTEXT}/username`, `${CONTEXT}/deviceid`],
			held: true,
		},
		{
			list: "plain",
			values: [
				`${CONTEXT}/username`,
				`if(false(), ${CONTEXT}/deviceid, 'guest')`,
			],
		},
		{
			list: "plain",
			values: [`${CONTEXT}/appversion`],
			noSuite: true,
		},
		{ list: "tile", values: [`${CONTEXT}/deviceid`] },
		{
			list: "tile",
			values: [`${CONTEXT}/userid`, `${CONTEXT}/appversion`],
			held: true,
			noSuite: true,
		},
	])(
		"keeps other session data refused on an unloaded $list list ($values)",
		async ({ list, values, held, noSuite }) => {
			const doc =
				list === "tile"
					? app([plainColumn(testUuid("name"), "case_name", "Name", cell)], {
							tile: true,
							webAppsOnly: true,
						})
					: app();
			const body = exportedBody(doc, {
				expand: { lookupSessionLists: new Set() },
			});
			const extras = shortOf(body).lookup_extras;
			extras[0].value = values[0];
			if (values[1]) extras.splice(1, 0, { key: "more", value: values[1] });
			const outcome = readHqApp(
				await inputFor(body, {
					...(!noSuite && { suiteDetails: SESSION_LEFT_OUT }),
					...(held && existing(doc)),
				}),
			);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "account")
				throw new Error("The lookup received other session details.");
			expect(outcome.findings.map((one) => one.code)).toEqual([
				`${M}lookup-extras-key-value`,
			]);
		},
	);

	it.each(otherSessionFields)(
		"checks %s in its own expression when the list already loads its session",
		async (field) => {
			const body = exportedBody(
				app([calculatedColumn(testUuid("worker"), "Worker", workerName)]),
			);
			const value = `${CONTEXT}/${field}`;
			shortOf(body).lookup_extras[0].value = value;
			if (field === "window_width") {
				const read = readHqApp(
					await inputFor(body, { suiteDetails: SESSION_LOADED }),
					{ claims: "full" },
				);
				if (read.kind !== "account")
					throw new Error("A device lookup cannot rely on a window width.");
				expect(read.defects).toEqual([]);
				expect(read.findings.map((one) => one.code)).toEqual([
					"expressions-and-data/session-context-window-width-in-form-logic",
				]);
				expect(
					[...read.claims.records()].filter(
						(row) =>
							row.key === "schema:Detail.lookup_extras" &&
							row.where === "/modules/0/case_details/short/lookup_extras",
					),
				).toMatchObject([
					{
						entry: `${M}lookup-extras-global-calculations`,
						standing: "held",
					},
				]);
				return;
			}
			const read = await readList(body, { suiteDetails: SESSION_LOADED });
			expect(read.changes).toEqual([]);
			const sent = exportedBody(read.doc);
			expect(shortOf(sent).lookup_extras[0].value).toBe(
				field === "applanguage"
					? `if(count(${value}) > 0, ${value}, '')`
					: value,
			);
			const again = await readList(sent, {
				suiteDetails: SESSION_LOADED,
				...existing(read.doc),
			});
			const [first] = read.list.deviceLookup?.extras ?? [];
			if (!first || !("formula" in first))
				throw new Error("Missing session calculation.");
			expect(again.list.deviceLookup?.extras).toMatchObject([
				{ name: first.name, uuid: first.uuid, formula: first.formula },
			]);
			expect(shortOf(exportedBody(again.doc)).lookup_extras).toEqual(
				shortOf(sent).lookup_extras,
			);
			expect(again.changes).toEqual([]);
		},
	);

	it.each(["first bring-in", "already on Web Apps"])(
		"keeps an unloaded custom tile and offers only Web Apps (%s)",
		async (scenario) => {
			const doc = app(
				[plainColumn(testUuid("name"), "case_name", "Name", cell)],
				{ tile: true, webAppsOnly: scenario === "already on Web Apps" },
			);
			const body = exportedBody(doc);
			const read = await readList(body, {
				suiteDetails: SESSION_LEFT_OUT,
				...(scenario === "first bring-in" ? {} : existing(doc)),
			});
			expect(read.platforms).toEqual(["web-apps"]);
			expect(read.changes).toEqual([]);
			expect(read.list.tile).toEqual(listOf(doc).tile);
			expect(read.list.deviceLookup).toEqual(listOf(doc).deviceLookup);
			const verdict = mutationCommitVerdict(
				read.doc,
				read.choices[0].mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok).toBe(true);
			expect(verdict.nextDoc.appSettings.runsOnlyOn).toBe("web-apps");
			const emitted = shortOf(exportedBody(verdict.nextDoc));
			expect(emitted.columns).toEqual(shortOf(body).columns);
			expect(emitted.lookup_extras).toEqual(shortOf(body).lookup_extras);
		},
	);

	it("limits the whole app to Web Apps and adds a column only to the plain list", async () => {
		const doc = app(
			[plainColumn(testUuid("name"), "case_name", "Name", cell)],
			{ tile: true, secondList: true },
		);
		const body = exportedBody(doc, {
			expand: { lookupSessionLists: new Set() },
		});
		const suiteDetails = new Map(SESSION_LEFT_OUT);
		suiteDetails.set(
			"lookup:m1_case_short",
			new Map([["commcaresession", null]]),
		);
		const read = await readList(body, { suiteDetails });
		expect(read.platforms).toEqual(["web-apps"]);
		expect(read.changes).toMatchObject([
			{ entry: UNLOADED, path: "/modules/1/case_details/short/lookup_extras" },
		]);
		const emitted = exportedBody(read.doc);
		expect(shortOf(emitted).columns).toEqual(shortOf(body).columns);
		expect(shortOf(emitted, 1).columns).toEqual([
			...shortOf(body, 1).columns,
			expect.objectContaining({ field: GENERATED_FIELD, format: "invisible" }),
		]);
	});

	it("keeps Android available when a tile's own cell loads the session", async () => {
		const doc = app(
			[calculatedColumn(testUuid("worker"), "Worker", workerName, cell)],
			{ tile: true },
		);
		const read = await readList(exportedBody(doc), {
			suiteDetails: SESSION_LOADED,
		});
		expect(read.platforms).toEqual(["both", "android", "web-apps"]);
		expect(read.list.deviceLookup).toEqual(listOf(doc).deviceLookup);
		expect(read.changes).toEqual([]);
	});

	it.each([
		["no response", "callout-with-no-extras-or-no-responses"],
		["relative argument", "lookup-extra-relative-without-case-context"],
	] as const)(
		"keeps a malformed lookup's own refusal when its session is missing (%s)",
		async (problem, code) => {
			const body = exportedBody(app(), {
				expand: { lookupSessionLists: new Set() },
			});
			const short = shortOf(body);
			if (problem === "no response") short.lookup_responses = [];
			else short.lookup_extras.push({ key: "mode", value: "properties/mode" });
			const outcome = readHqApp(
				await inputFor(body, { suiteDetails: SESSION_LEFT_OUT }),
			);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "account")
				throw new Error("The invalid lookup was accepted.");
			expect(outcome.findings.map((one) => one.code)).toEqual([`${M}${code}`]);
		},
	);

	it.each([true, false])(
		"uses the last control for worker and relative arguments together in legacy mode (forced %s)",
		async (forced) => {
			const body = exportedBody(app(), {
				expand: { lookupSessionLists: new Set() },
			});
			const list = shortOf(body);
			list.lookup_extras = [
				{ key: "worker", value: `${CONTEXT}/username` },
				{ key: "mode", value: "properties/mode" },
				{ key: "force_xpath_parsing", value: forced ? "'yes'" : "yes" },
				{ key: "force_xpath_parsing", value: forced ? "yes" : "'yes'" },
			];
			const base = await inputFor(body, { suiteDetails: SESSION_LEFT_OUT });
			const input = { ...base, target: { ...base.target, domain: "icds-cas" } };
			const result = readHqApp(input);
			expect(result.defects).toEqual([]);
			if (forced) {
				if (result.kind !== "account")
					throw new Error("The relative path has no selected row.");
				expect(result.findings.map((item) => item.code)).toEqual([
					`${M}lookup-extra-relative-without-case-context`,
				]);
			} else {
				if (result.kind !== "read")
					throw new Error(JSON.stringify(result.findings));
				expect(listOf(result.draft.doc).deviceLookup?.extras).toMatchObject([
					{
						name: "worker",
						legacyLiteral: true,
						legacyText: `${CONTEXT}/username`,
					},
					{ name: "mode", legacyLiteral: true, legacyText: "properties/mode" },
				]);
				expect(
					result.draft.facts.sameStateRewrites.some(
						(change) => change.register === CHANGE,
					),
				).toBe(false);
			}
		},
	);

	it("refuses a conflicting session source even with a valid list route", async () => {
		const body = exportedBody(app(), {
			expand: { lookupSessionLists: new Set() },
		});
		const suiteDetails = new Map(SESSION_LOADED);
		suiteDetails.set(
			"lookup:m0_search_short",
			new Map([["commcaresession", "jr://instance/casedb"]]),
		);
		const outcome = readHqApp(await inputFor(body, { suiteDetails }));
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "account")
			throw new Error("The conflicting lookup was accepted.");
		expect(outcome.findings.map((one) => one.code)).toEqual([
			`${M}lookup-extras-key-value`,
		]);
	});

	it("refuses a tile needing Web Apps beside an Android-only calculation", async () => {
		const doc = app(
			[calculatedColumn(testUuid("location"), "Here", { kind: "here" }, cell)],
			{ tile: true },
		);
		const outcome = readHqApp(
			await inputFor(exportedBody(doc), { suiteDetails: SESSION_LEFT_OUT }),
		);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "account")
			throw new Error("No platform runs this whole list.");
		expect(outcome.findings).toMatchObject([
			{
				code: "no-platform-runs-everything",
				place: { kind: "case-list", menu: 0 },
			},
			{
				code: "no-platform-runs-everything",
				place: { kind: "case-list", menu: 0 },
			},
		]);
		expect(outcome.findings.map((one) => one.detail.name)).toEqual(
			expect.arrayContaining([
				expect.stringContaining("lookup needs worker details"),
				"“here() in a case list”, which Web Apps can't run",
			]),
		);
	});
});
