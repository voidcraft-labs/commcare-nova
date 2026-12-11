/**
 * The hidden column Nova writes so CommCare HQ's build loads the session an
 * Android lookup sends (`suite/case-list/lookupSessionColumn.ts`), read back.
 *
 * Contract: Nova's export of a list whose lookup sends the worker's username,
 * where nothing else on the list loads the session, reads back as the
 * document it was (the generated column dropped, no finding), and the export
 * of the reading writes the same stored columns again. A column CommCare HQ
 * holds in the generated column's shape where Nova would write none (the
 * list already reads the session) stays a column of the list. A list HQ's
 * build leaves without the session is refused, unless the app is one Nova
 * holds on Web Apps alone, which ignores the lookup: there the list is held
 * and the reading offers Web Apps only.
 *
 * Plausible failures: a publish whose bring-in grows the list by a column on
 * every round, a column an author made in HQ lost on reading, or Nova's own
 * Web Apps app with a tiled lookup list refused on its next bring-in.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import {
	type BlueprintDoc,
	type CaseListDeviceLookup,
	type Column,
	calculatedColumn,
	NEW_APP_SETTINGS,
	plainColumn,
	TILE_CELL_DEFAULTS,
} from "@/lib/domain";
import { term } from "@/lib/domain/expression";
import { expandDoc } from "../../../expander";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { heldAppOf } from "../../held";
import { readHqApp } from "../../index";

const M = "menus-and-case-lists/";

const workerName = {
	kind: "term",
	term: { kind: "session-context", field: "username" },
} as const;

function app(
	columns: Column[] = [
		plainColumn(testUuid("lookup-column-name"), "case_name", "Name"),
	],
	shape: { tile?: true; webAppsOnly?: true } = {},
	extras: CaseListDeviceLookup["extras"] = [
		{ name: "worker", expression: workerName },
	],
): BlueprintDoc {
	return buildDoc({
		...(shape.webAppsOnly && {
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" as const },
		}),
		modules: [
			{
				uuid: "lookup-column-menu",
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					columns,
					listColumnOrder: columns.map((column) => column.uuid),
					detailColumnOrder: columns.map((column) => column.uuid),
					...(shape.tile && { tile: {} }),
					deviceLookup: {
						action: "org.nova.proof.CASE_LOOKUP",
						label: "Find a patient",
						responses: ["first"],
						evaluateExtras: true,
						extras,
					},
				},
				forms: [
					{
						name: "Register",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "name",
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
						],
					},
					{
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note" })],
					},
				],
			},
		],
	});
}

type Short = { columns: Record<string, unknown>[] };

function shortOf(body: Record<string, unknown>): Short {
	const modules = body.modules as {
		case_details: { short: Short };
	}[];
	const short = modules[0]?.case_details.short;
	if (short === undefined) throw new Error("The export holds no list.");
	return short;
}

const GENERATED_FIELD =
	"substr(instance('commcaresession')/session/context/userid, 0, 0)";

function listOf(doc: BlueprintDoc) {
	const config = doc.modules[doc.moduleOrder[0] ?? ""]?.caseListConfig;
	if (config === undefined) throw new Error("The reading holds no list.");
	return config;
}

/** The routes into the list as HQ's built suite gives them to the reader,
 *  the session left out. */
/** A tile list's one column, placed. */
const tiled = (): Column[] => [
	{
		...plainColumn(testUuid("lookup-column-name"), "case_name", "Name"),
		tile: { x: 0, y: 0, width: 12, height: 1, ...TILE_CELL_DEFAULTS },
	},
];

const SESSION_LEFT_OUT = new Map([
	["lookup:m0_case_short", new Map([["commcaresession", null]])],
]);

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
		const outcome = readHqApp(await inputFor(body));
		if (outcome.kind !== "read")
			throw new Error(
				`The list read as a finding: ${outcome.findings.map((one) => one.code).join(", ")}`,
			);
		const read = listOf(outcome.draft.doc);
		expect(read.columns.map((column) => column.kind)).toEqual(["plain"]);
		expect(read.listColumnOrder).toHaveLength(1);
		expect(read.detailColumnOrder).toHaveLength(1);
		const again = expandDoc(outcome.draft.doc).modules[0] as unknown as {
			case_details: { short: Short };
		};
		expect(again.case_details.short.columns).toEqual(sent);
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
		const outcome = readHqApp(await inputFor(body));
		if (outcome.kind !== "read")
			throw new Error(
				`The list read as a finding: ${outcome.findings.map((one) => one.code).join(", ")}`,
			);
		const read = listOf(outcome.draft.doc);
		expect(read.columns.map((column) => column.kind)).toEqual([
			"plain",
			"plain",
		]);
		const again = expandDoc(outcome.draft.doc).modules[0] as unknown as {
			case_details: { short: Short };
		};
		expect(again.case_details.short.columns).toEqual(sent);
	});

	it("keeps a column in its shape on a list that already loads the session", async () => {
		const doc = app([
			plainColumn(testUuid("lookup-column-name"), "case_name", "Name"),
			calculatedColumn(
				testUuid("lookup-column-worker"),
				"Worker",
				term({ kind: "session-context", field: "username" }),
			),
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
		const outcome = readHqApp(await inputFor(body));
		if (outcome.kind !== "read")
			throw new Error(
				`The list read as a finding: ${outcome.findings.map((one) => one.code).join(", ")}`,
			);
		expect(listOf(outcome.draft.doc).columns).toHaveLength(3);
	});

	it("refuses a list HQ's build leaves without the session", async () => {
		const doc = app(tiled(), { tile: true });
		const outcome = readHqApp({
			...(await inputFor(exportedBody(doc))),
			suiteDetails: SESSION_LEFT_OUT,
		});
		expect(outcome.kind).toBe("account");
		if (outcome.kind !== "account") return;
		expect(outcome.findings.map((one) => one.code)).toEqual([
			`${M}lookup-extra-reads-unloaded-session`,
		]);
	});

	it("holds that list on an app Nova holds on Web Apps alone, and offers Web Apps only", async () => {
		const doc = app(tiled(), { tile: true, webAppsOnly: true });
		const outcome = readHqApp({
			...(await inputFor(exportedBody(doc))),
			suiteDetails: SESSION_LEFT_OUT,
			held: heldAppOf(doc),
		});
		if (outcome.kind !== "read")
			throw new Error(
				`The list read as a finding: ${outcome.findings.map((one) => one.code).join(", ")}`,
			);
		expect(listOf(outcome.draft.doc).deviceLookup?.extras).toEqual([
			{ name: "worker", expression: workerName },
		]);
		const declaration = outcome.draft.declaration;
		if (declaration.kind !== "choices")
			throw new Error("The reading offers no declaration.");
		expect(
			declaration.choices.map((choice) => choice.runsOnlyOn ?? "both"),
		).toEqual(["web-apps"]);
	});
});
