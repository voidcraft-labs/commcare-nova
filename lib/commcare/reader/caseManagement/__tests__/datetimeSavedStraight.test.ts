/**
 * A date-and-time question's answer saved straight to a case property.
 *
 * Contract: HQ's build binds a case block's leaf with no type, so Core keeps
 * the day of a date and time a basic update names straight
 * (`Recalculate.wrapData` wraps a `Date` under any bind but a date-and-time
 * one as `DateData`). Nova holds that as a date-and-time question saving to a
 * `date` property: its export names the question itself, with no
 * `nova_datetime_` sibling, its reading declares the property `date` and
 * holds the write, and the document read back exports the same update. A
 * moment still goes through its sibling into a `datetime` property. When
 * both write the same property, the leaf holds their text,
 * and a day saved as the external ID of its own basic follow-up remains
 * calendar text. Direct writes to the worker's record remain held.
 *
 * Plausible failures: the export keeping the sibling for a day (Nova then
 * saves the moment's text to a date property), the reading typing the
 * property `datetime` (the write then comes back through the sibling), a
 * calendar day and an instant becoming the same writer, and a day as an
 * external id or a worker property held as a write Nova exports as the
 * moment.
 */
import { readFileSync } from "node:fs";
import { findAll } from "domutils";
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	placementFixture,
	own as placementOwn,
	read as placementRead,
} from "@/lib/commcare/__tests__/placementFixture";
import { expandDoc } from "@/lib/commcare/expander";
import { wireTable } from "@/lib/commcare/lookup/__tests__/lookupWireCorpus";
import { planPlacements } from "@/lib/commcare/placement";
import { runValidation } from "@/lib/commcare/validator/runner";
import { parseXml } from "@/lib/commcare/xmlParse";
import {
	lookupContextOf,
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { planDatetimeSplit } from "@/lib/doc/datetimeSplit";
import {
	diffDocsToMutations,
	HQ_READING_DELTA,
} from "@/lib/doc/diffDocsToMutations";
import { planFieldCaseWrite } from "@/lib/doc/fieldCaseWriteMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch } from "@/lib/doc/mutations";
import type {
	BlueprintDoc,
	CaseOperation,
	CaseOperationWrite,
	CasePropertyDataType,
	Uuid,
} from "@/lib/domain";
import { NEW_APP_SETTINGS } from "@/lib/domain";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import {
	dateCoerce,
	eq,
	formatDate,
	formField,
	ifExpr,
	literal,
	matchAll,
	now,
	tableColumn,
	tableLookup,
	term,
	today,
} from "@/lib/domain/expression";
import { inferExpressionTypes } from "@/lib/domain/expression/inference";
import { proseText } from "@/lib/domain/prose";
import { parseLookupRevision } from "@/lib/lookup/schema";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { canonDocument } from "../../canon";
import { heldAppOf } from "../../held";
import { readHqApp as readWithLookup } from "../../index";
import { gateRefusal, readHqApp } from "./heldReading";

type Modules = {
	forms: {
		unique_id: string;
		actions: {
			update_case: { update: Record<string, Record<string, unknown>> };
			case_preload: { preload: Record<string, string> };
			usercase_update: {
				update: Record<string, Record<string, unknown>>;
				condition: Record<string, unknown>;
			};
		};
	}[];
}[];

/** One menu of patients whose follow-up forms each ask a date and time
 *  `seen`, saved to `seen_on`, declared `declared`. */
function visits(declared: CasePropertyDataType, forms = 1): BlueprintDoc {
	return buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "seen_on", label: proseText("Seen"), data_type: declared },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				forms: Array.from({ length: forms }, (_, index) => ({
					name: `Visit ${index + 1}`,
					type: "followup" as const,
					fields: [
						f({
							kind: "datetime",
							id: "seen",
							label: "Seen",
							caseWrite: { caseType: "patient", property: "seen_on" },
						}),
					],
				})),
			},
		],
	});
}

/** `doc` with its form's own write saving the day of the answer to `question`. */
function savedDay(doc: BlueprintDoc, formUuid: Uuid, question: Uuid) {
	return editDoc(doc, (doc) => {
		const write = doc.forms[formUuid].caseOperations?.[0]?.writes?.[0];
		if (!write) throw new Error("The form saves seen_on.");
		write.value = dateCoerce(term(formField(question)));
	});
}

/** `doc` with its form's own case change held at `placement`. */
function placed(
	doc: BlueprintDoc,
	formUuid: Uuid,
	placement: CaseOperation["placement"],
) {
	return editDoc(doc, (doc) => {
		const operation = doc.forms[formUuid].caseOperations?.[0];
		if (!operation) throw new Error("The form saves seen_on.");
		operation.placement = placement;
	});
}

function update(modules: unknown, form = 0) {
	const found = (modules as Modules)[0]?.forms[form]?.actions.update_case
		.update;
	if (found === undefined) throw new Error("The form keeps its own update.");
	return found;
}

function source(body: Record<string, unknown>, form = 0): string {
	const id = (body.modules as Modules)[0]?.forms[form]?.unique_id;
	const xml = (body._attachments as Record<string, string>)[`${id}.xml`];
	if (xml === undefined) throw new Error("The form has a source.");
	return xml;
}

async function read(body: Record<string, unknown>) {
	return readHqApp(await inputFor(body));
}

function hiddenClockBody(
	calculation: string,
	question = false,
	companion?: "child" | "day",
	blankSource: boolean | "relevant" | "conditional" | "name" = false,
) {
	const namesVisit = blankSource === "name";
	const doc = buildDoc({
		...(question && {
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
		}),
		caseTypes: [
			{
				name: "patient",
				properties: [
					...(blankSource
						? [
								{
									name: "empty_day",
									label: proseText("Empty day"),
									data_type: "date" as const,
								},
							]
						: []),
					{
						name: "seen_on",
						label: proseText("Visit day"),
						data_type: "date",
					},
				],
			},
			...(companion === "child" || namesVisit
				? [{ name: "visit", properties: [] }]
				: []),
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [
							...(blankSource
								? [
										f({
											kind: "hidden",
											id: "empty",
											answerType: "datetime",
											...(blankSource === "relevant"
												? {
														calculate: "concat('', '')",
														relevant: "#form/note != ''",
													}
												: {
														calculate: namesVisit
															? "if(1 = 1, now(), #form/note)"
															: blankSource === "conditional"
																? "if(#form/note = 'use', now(), '')"
																: term(literal("")),
													}),
											...(!namesVisit && {
												caseWrite: {
													caseType: "patient",
													property: "empty_day",
												},
											}),
										}),
									]
								: []),
							f({
								kind: "hidden",
								id: "seen",
								answerType: "datetime",
								calculate: { kind: "now" },
								caseWrite: { caseType: "patient", property: "seen_on" },
							}),
							f({ kind: "text", id: "note", label: "Visit note" }),
							...(question
								? [f({ kind: "datetime", id: "visit_at", label: "Visit at" })]
								: []),
						],
					},
					...(companion === "day"
						? [
								{
									name: "Set visit day",
									type: "followup" as const,
									fields: [
										f({
											kind: "datetime",
											id: "observed",
											caseWrite: { caseType: "patient", property: "seen_on" },
										}),
									],
								},
							]
						: []),
				],
			},
			...(companion === "child"
				? [
						{
							name: "Visits",
							caseType: "visit",
							forms: [
								{
									name: "Review the visit",
									type: "followup" as const,
									fields: [f({ kind: "text", id: "comment" })],
								},
							],
						},
					]
				: []),
		],
	});
	const withName = namesVisit
		? produce(doc, (draft) => {
				const helper = Object.values(draft.fields).find(
					({ id }) => id === "empty",
				);
				const form = draft.forms[draft.formOrder[draft.moduleOrder[0]][0]];
				if (!helper || !form.caseOperations)
					throw new Error("Missing visit calculation.");
				form.caseOperations.push({
					uuid: testUuid("clock-named-visit"),
					id: "new_visit",
					action: "create",
					target: { kind: "new" },
					caseType: "visit",
					name: term(formField(helper.uuid)),
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "new_visit"],
					},
				});
			})
		: doc;
	return exportedBody(withName, {
		xml: (xml) =>
			xml.replace(
				'calculate="now()"',
				`calculate="${calculation.replaceAll(">", "&gt;")}"`,
			),
	});
}

it.each([
	["date('2025-04-06T01:30:00.000Z')", false],
	[
		"if(string-length(/data/note) > 0, date('2025-04-06T01:30:00.000Z'), now())",
		false,
	],
	["coalesce('', now(), today())", false],
	["if(false(), date('2025-02-29'), now())", false],
	["cond(false(), date('2025-02-29'), true(), now(), date('soon'))", false],
	["coalesce('', now(), date('2025-04-06'))", false],
	[
		"date(if(substr('2025-04-05T23:00:00Z', 10, 11) = 'T', '2025-04-06T01:30:00Z', '2025-04-05T23:00:00Z'))",
		false,
	],
	["/data/visit_at", true],
])(
	"keeps a calculated Hidden Value's instant in %s and saves its day",
	async (calculation, question) => {
		const body = hiddenClockBody(calculation, question);
		expect(source(body)).not.toContain('calculate="now()"');
		const result = await read(body);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(result.draft.doc.caseTypes?.[0]?.properties).toContainEqual(
			expect.objectContaining({
				name: "seen_on",
				data_type: "date",
			}),
		);
		expect(Object.values(result.draft.doc.fields)).toContainEqual(
			expect.objectContaining({
				id: "seen",
				kind: "hidden",
				answerType: "datetime",
			}),
		);
		const again = exportedBody(result.draft.doc);
		expect(update(again.modules).seen_on?.question_path).toBe("/data/seen");
		expect(source(again)).not.toContain("nova_datetime_seen");
	},
);

it.each([
	"coalesce(now(), /data/note)",
	"coalesce(if(false(), /data/note, now()), /data/note)",
	"coalesce(cond(/data/note = 'now', now(), today()), /data/note)",
	"coalesce('', today(), /data/note)",
	"if(false(), /data/note, now())",
	"if(1 = 1, now(), /data/note)",
	"if('yes' = 'yes', now(), concat('unused', date('soon')))",
	"if('yes' != 'yes', /data/note, now())",
	"if(/data/note = 'clock', now(), date('soon'))",
	"coalesce(/data/empty, now())",
	"cond(0, /data/note, not(false()), now(), /data/note)",
])(
	"keeps %s intact when only a day reaches the shared case property",
	async (calculation) => {
		const blankSource = calculation.includes("/data/empty");
		let body = hiddenClockBody(calculation, false, "day", blankSource);
		if (blankSource) {
			expect(Object.keys(update(body.modules))[0]).toBe("empty_day");
			expect(update(body.modules).empty_day?.question_path).toBe("/data/empty");
		}
		for (let pass = 0; pass < 2; pass++) {
			const result = await read(body);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			const doc = result.draft.doc;
			const clock = Object.values(doc.fields).find(({ id }) => id === "seen");
			if (clock?.kind !== "hidden") throw new Error("Missing hidden clock.");
			expect(clock.answerType).toBe("datetime");
			const facts = inferExpressionTypes(doc);
			expect(facts.hiddenHeld.get(clock.uuid)).toBe("date");
			expect(facts.hiddenTypes.get(clock.uuid)).toBe("datetime");
			expect(facts.propertyTypes.get("patient")?.get("seen_on")?.type).toBe(
				"date",
			);
			body = exportedBody(doc);
			expect(source(body).replaceAll("&apos;", "'")).toContain(
				`calculate="${calculation}"`,
			);
			expect(update(body.modules).seen_on?.question_path).toBe("/data/seen");
			expect(update(body.modules, 1).seen_on?.question_path).toBe(
				"/data/observed",
			);
		}
	},
);

it.each([true, "conditional", "name"] as const)(
	"keeps the clock of an intermediate calculation with no case property write (%s)",
	async (helper) => {
		const calculation = "coalesce(/data/empty, today())";
		let body = hiddenClockBody(calculation, false, "day", helper);
		delete update(body.modules).empty_day;
		for (let pass = 0; pass < 2; pass++) {
			const result = await read(body);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			const doc = result.draft.doc;
			const empty = Object.values(doc.fields).find(({ id }) => id === "empty");
			const seen = Object.values(doc.fields).find(({ id }) => id === "seen");
			if (empty?.kind !== "hidden" || seen?.kind !== "hidden")
				throw new Error("Both calculated clocks must survive the reading.");
			expect(empty.answerType).toBe("datetime");
			if (helper === "name") {
				const operations = Object.values(doc.forms).flatMap(
					(form) => form.caseOperations ?? [],
				);
				expect(
					operations.find(({ action }) => action === "create"),
				).toMatchObject({
					name: term(formField(empty.uuid)),
					placement: { kind: "save-to-case" },
				});
			}
			const facts = inferExpressionTypes(doc);
			expect(facts.hiddenTypes.get(seen.uuid)).toBe("datetime");
			expect(facts.hiddenHeld.get(seen.uuid)).toBe("date");
			expect(facts.propertyTypes.get("patient")?.get("seen_on")?.type).toBe(
				"date",
			);
			body = exportedBody(doc);
			const xml = source(body).replaceAll("&apos;", "'");
			expect(xml).toContain(`calculate="${calculation}"`);
			expect(xml).toContain(
				helper === "name"
					? `calculate="if(1 = 1, now(), /data/note)"`
					: helper === "conditional"
						? `calculate="if(/data/note = 'use', now(), '')"`
						: `calculate="''"`,
			);
			expect(update(body.modules)).not.toHaveProperty("empty_day");
			expect(update(body.modules).seen_on?.question_path).toBe("/data/seen");
			expect(update(body.modules, 1).seen_on?.question_path).toBe(
				"/data/observed",
			);
		}
	},
);

it.each(["relevant", "default", "preload"])(
	"keeps a day read from a blank calculation with %s",
	async (start) => {
		const calculation = "coalesce(/data/empty, now())";
		let body = hiddenClockBody(
			calculation,
			false,
			"day",
			start === "relevant" ? "relevant" : true,
		);
		const first = (body.modules as Modules)[0].forms[0];
		if (start === "preload")
			first.actions.case_preload.preload["/data/empty"] = "prior_moment";
		if (start === "default")
			(body._attachments as Record<string, string>)[`${first.unique_id}.xml`] =
				source(body).replace(
					"</model>",
					'<setvalue event="xforms-ready" ref="/data/empty" value="now()"/></model>',
				);
		expect(Object.keys(update(body.modules))[0]).toBe("empty_day");
		for (let pass = 0; pass < 2; pass++) {
			const result = await read(body);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			const doc = result.draft.doc;
			const empty = Object.values(doc.fields).find(({ id }) => id === "empty");
			const seen = Object.values(doc.fields).find(({ id }) => id === "seen");
			if (empty?.kind !== "hidden" || seen?.kind !== "hidden")
				throw new Error("Both calculated clocks must survive the reading.");
			const facts = inferExpressionTypes(doc);
			if (start === "relevant") expect(empty.relevant).toBeDefined();
			else {
				expect(facts.hiddenHeld.get(empty.uuid)).toBe("date");
				if (start === "default")
					expect(empty.default_value).toMatchObject({ kind: "now" });
				else
					expect(
						doc.forms[doc.formOrder[doc.moduleOrder[0]][0]].openingAssignments,
					).toMatchObject([{ field: empty.uuid, property: "prior_moment" }]);
			}
			expect(facts.hiddenHeld.get(seen.uuid)).toBe("date");
			expect(facts.hiddenTypes.get(seen.uuid)).toBe("datetime");
			expect(facts.propertyTypes.get("patient")?.get("seen_on")?.type).toBe(
				"date",
			);
			body = exportedBody(doc);
			const xml = source(body).replaceAll("&apos;", "'");
			expect(xml).toContain(
				start === "relevant" ? `calculate="concat('', '')"` : `calculate="''"`,
			);
			expect(xml).toContain(`calculate="${calculation}"`);
			expect(update(body.modules)).toMatchObject({
				empty_day: { question_path: "/data/empty" },
				seen_on: { question_path: "/data/seen" },
			});
			expect(update(body.modules, 1).seen_on?.question_path).toBe(
				"/data/observed",
			);
		}
	},
);

function openingBlock(
	id: string,
	name: Uuid,
	write: CaseOperationWrite,
): CaseOperation {
	return {
		uuid: testUuid(id),
		id,
		action: "create",
		caseType: id,
		target: { kind: "new" },
		name: term(formField(name)),
		placement: { kind: "save-to-case", path: ["nova_operations", id] },
		writes: [write],
	};
}

function openingLookup(table: ReturnType<typeof wireTable> | undefined) {
	return {
		projectId: "project",
		projectRevision: parseLookupRevision("1"),
		definitions: table ? [table] : [],
		rowsByTable: new Map(table ? [[table.id, []]] : []),
	};
}

function publishedOpeningClock(
	doc: BlueprintDoc,
	table: ReturnType<typeof wireTable> | undefined,
	form: Uuid,
	clock: Uuid,
) {
	const lookup = openingLookup(table);
	expect(runValidation(doc, lookupContextOf(lookup))).toEqual([]);
	const sent = servedExport(doc, { lookup });
	const binds = findAll(
		(node) => node.name === "bind",
		parseXml(source(sent.body)).children,
	).map((node) => node.attribs);
	async function read() {
		const back = readWithLookup(await readBackInput(doc, sent, { lookup }));
		expect(back.defects).toEqual([]);
		if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
		expect(gateRefusal(back, lookupContextOf(lookup))).toEqual([]);
		const expected = canonDocument(doc);
		const result = back.draft.doc;
		const writes = (source: BlueprintDoc) =>
			source.forms[form].caseOperations?.flatMap((op) => op.writes ?? []);
		expect(result.fields[clock]).toEqual(expected.fields[clock]);
		expect(writes(result)).toEqual(writes(expected));
		return { result, writes: writes(result) };
	}
	return { binds, read };
}

// Both blocks read the same calculated answer. Its clock bind can be
// automatic only if the opening day supplies it through the earlier save.
it.each(["copy", "starting value", "typed note", "clock or text"] as const)(
	"settles a lookup shared by two Save to Case blocks (%s)",
	async (variant) => {
		const mixed = variant === "clock or text";
		const explicit = mixed || variant === "typed note";
		const table = wireTable("visits", [
			{ name: "arrival", type: mixed ? "text" : "date" },
		]);
		const form = testUuid("opening-visit");
		const name = testUuid("opening-name");
		const input = testUuid("opening-input");
		const seen = testUuid("opening-seen");
		const copy = term(formField(input));
		const value = term(formField(seen));
		const note = openingBlock("record", name, {
			property: "arrival_note",
			value,
			...(explicit && { untypedAnswer: true }),
		});
		const opening = openingBlock("visit", name, {
			property: "date_opened",
			value,
			...(mixed && { reservedName: "lookup" }),
		});
		const arrival = tableLookup(table.id, table.columns[0].id, matchAll());
		const fields = [
			f({ kind: "text", uuid: name, id: "case_name" }),
			f({
				kind: "hidden",
				uuid: input,
				id: "arrival",
				...(variant === "starting value"
					? { default_value: arrival }
					: { calculate: arrival }),
			}),
			f({
				kind: "hidden",
				uuid: seen,
				id: "seen",
				...(explicit && { answerType: "datetime" }),
				calculate: mixed
					? ifExpr(eq(formField(name), literal("now")), now(), copy)
					: copy,
			}),
		];
		const doc = buildDoc(
			{
				caseTypes: [
					{ name: "patient", properties: [] },
					{ name: "visit", properties: [] },
					{
						name: "record",
						properties: [
							{
								name: "arrival_note",
								label: "Arrival note",
								...(variant === "typed note" && { data_type: "text" as const }),
							},
						],
					},
				],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [{ uuid: form, name: "Arrival", type: "followup", fields }],
					},
				],
			},
			(built) => {
				built.forms[form].caseOperations = [note, opening];
			},
		);
		let current = doc;
		for (let pass = 0; pass < 2; pass++) {
			const { binds, read } = publishedOpeningClock(current, table, form, seen);
			expect(binds).toContainEqual(
				expect.objectContaining({
					nodeset: "/data/seen",
					type: "xsd:dateTime",
				}),
			);
			for (const path of [
				"record/case/update/arrival_note",
				"visit/case/update/date_opened",
			])
				expect(binds).toContainEqual(
					expect.objectContaining({
						nodeset: `/data/nova_operations/${path}`,
						calculate: "/data/seen",
					}),
				);
			const { result, writes } = await read();
			current = result;
			const field = current.fields[seen];
			if (field.kind !== "hidden") throw new Error("Missing hidden answer.");
			expect(field.answerType).toBe(explicit ? "datetime" : undefined);
			expect(writes).toEqual([
				...(note.writes ?? []),
				...(opening.writes ?? []),
			]);
		}
	},
);

// A question and a table can each choose a branch. Neither supplies the
// result's type. Mixed date and datetime outputs require a chosen bind.
it.each([
	["day", "lookup", "automatic"],
	["day", "lookup", "datetime"],
	["mixed", "lookup", "automatic"],
	["mixed", "lookup", "datetime"],
	["instant", "lookup", "automatic"],
	["instant", "lookup", "datetime"],
	["instant", "question", "automatic"],
	["instant", "question", "datetime"],
] as const)(
	"keeps the %s from a %s condition through two publishes (%s)",
	async (result, condition, binding) => {
		const table = wireTable("visits", [
			{ name: "code", type: "text" },
			{ name: "flag", type: "text" },
		]);
		const form = testUuid("conditional-visit");
		const name = testUuid("conditional-name");
		const stamp = testUuid("conditional-stamp");
		const answer = term(formField(stamp));
		const flag = tableLookup(
			table.id,
			table.columns[1].id,
			eq(tableColumn(table.id, table.columns[0].id), formField(name)),
		);
		const selected = condition === "lookup" ? table : undefined;
		const when = eq(selected ? flag : formField(name), literal("Y"));
		const calculate =
			result === "day"
				? ifExpr(when, today(), dateCoerce(term(literal("2025-01-02"))))
				: result === "mixed"
					? ifExpr(when, formatDate(today(), "%Y-%m-%d"), today())
					: ifExpr(when, now(), today());
		const explicit = binding === "datetime";
		const key = { property: "date_opened" };
		const mark = { reservedName: "lookup" as const };
		const opening = openingBlock("visit", name, {
			...key,
			value: answer,
			...(explicit && result === "mixed" && mark),
		});
		const fields = [
			f({ kind: "text", uuid: name, id: "case_name" }),
			f({
				kind: "hidden",
				uuid: stamp,
				id: "stamp",
				...(explicit && { answerType: "datetime" }),
				calculate,
			}),
		];
		let doc = buildDoc(
			{
				caseTypes: [
					{ name: "patient", properties: [] },
					{ name: "visit", properties: [] },
				],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [{ uuid: form, name: "Arrival", type: "followup", fields }],
					},
				],
			},
			(built) => {
				built.forms[form].caseOperations = [opening];
			},
		);
		if (result === "instant" && !explicit) {
			// An automatic now()/today() does not agree on a storage
			// type. Expanding it without validation would emit a bare day.
			const findings = runValidation(
				doc,
				lookupContextOf(openingLookup(selected)),
			);
			expect(findings).toContainEqual(
				expect.objectContaining({
					code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
					details: expect.objectContaining({ property: "date_opened" }),
				}),
			);
			doc = editDoc(doc, (draft) => {
				const field = draft.fields[stamp];
				if (field.kind !== "hidden") throw new Error("Missing the clock.");
				field.calculate = ifExpr(when, now(), now());
			});
		}
		const day = result === "day" && !explicit;
		let first: string | undefined;
		for (let pass = 0; pass < 2; pass++) {
			const { binds, read } = publishedOpeningClock(doc, selected, form, stamp);
			expect(binds).toContainEqual(
				expect.objectContaining({
					nodeset: "/data/stamp",
					type: "xsd:dateTime",
				}),
			);
			const path = "/data/nova_operations/visit/case/update/date_opened";
			const update = binds.find((bind) => bind.nodeset === path)?.calculate;
			if (day || result === "mixed") expect(update).toBe("/data/stamp");
			else expect(update).toContain("format-date(coalesce(/data/stamp, '')");
			if (pass === 0) first = update;
			else expect(update).toBe(first);
			const { result: next, writes } = await read();
			doc = next;
			expect(doc.fields[stamp]).toMatchObject({
				kind: "hidden",
				answerType: "datetime",
			});
			expect(writes).toEqual([
				{
					...key,
					value: day ? dateCoerce(answer) : answer,
					...(result === "mixed" && mark),
				},
			]);
		}
	},
);

it.each([
	["if(1 + 1 = 2, now(), concat('unused', date('soon')))", undefined],
	["if(1 + 1 = 2, now(), concat('unused', date('soon')))", "day"],
	["cond(/data/note = 'skip', concat('unused', date('soon')), now())", "day"],
	[
		"if(/data/note = 'skip' or string(date('soon')) = 'never', now(), /data/note)",
		"day",
	],
	[
		"cond(/data/note = 'skip' and string(date('soon')) = 'never', /data/note, now())",
		"day",
	],
] as const)(
	"keeps the untyped leaf for unresolved clock and text branches in %s with companion %s",
	async (calculation, companion) => {
		let body = hiddenClockBody(calculation, false, companion);
		for (let pass = 0; pass < 2; pass++) {
			const result = await read(body);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			const doc = result.draft.doc;
			const clock = Object.values(doc.fields).find(({ id }) => id === "seen");
			if (clock?.kind !== "hidden") throw new Error("Missing hidden clock.");
			expect(clock.answerType).toBe("datetime");
			const form = doc.forms[doc.formOrder[doc.moduleOrder[0]][0]];
			expect(form.caseOperations?.[0].writes).toEqual([
				{
					property: "seen_on",
					value: term(formField(clock.uuid)),
					untypedAnswer: true,
				},
			]);
			expect(effectiveCaseTypes(doc)[0]?.properties).toContainEqual(
				expect.objectContaining({ name: "seen_on", data_type: "text" }),
			);
			body = exportedBody(doc);
			expect(source(body).replaceAll("&apos;", "'")).toContain(
				`calculate="${calculation}"`,
			);
			expect(update(body.modules).seen_on?.question_path).toBe("/data/seen");
			if (companion)
				expect(update(body.modules, 1).seen_on?.question_path).toBe(
					"/data/observed",
				);
			expect(source(body)).not.toContain("nova_datetime_seen");
		}
	},
);

it.each([
	["now()", "now()"],
	["'2025-04-06T01:30:00.000Z'", "'2025-04-06T01:30:00.000Z'"],
	["'2025-04-05T23:24:47.125-07:00'", "'2025-04-05T23:24:47.125-07:00'"],
	[
		"if(/data/note != '', now(), '2025-04-06T01:30:00.000Z')",
		"if(current()/../note != '', now(), '2025-04-06T01:30:00.000Z')",
	],
])(
	"keeps a direct calendar write from a typed Hidden Value initialized with %s",
	async (expression, savedExpression) => {
		const body = hiddenClockBody("now()");
		const sourceForm = {
			...body,
			_attachments: Object.fromEntries(
				Object.entries(body._attachments as Record<string, string>).map(
					([file, xml]) => [
						file,
						xml
							.replace(' calculate="now()"', "")
							.replace(
								"</model>",
								`<setvalue event="xforms-ready" ref="/data/seen" value="${expression}"/></model>`,
							),
					],
				),
			),
		};
		const imported = await read(sourceForm);
		if (imported.kind !== "read")
			throw new Error(JSON.stringify(imported.findings));
		const doc = imported.draft.doc;
		const field = Object.values(doc.fields).find(({ id }) => id === "seen");
		expect(field).toMatchObject({ kind: "hidden", answerType: "datetime" });
		if (field?.kind !== "hidden")
			throw new Error("The Hidden Value should keep its identity.");
		expect(field.default_value).toMatchObject(
			expression === "now()"
				? { kind: "now" }
				: { kind: "call", fn: "device-datetime-default" },
		);
		expect(Object.values(doc.forms)[0]?.caseOperations?.[0]?.writes).toEqual([
			{ property: "seen_on", value: dateCoerce(term(formField(field.uuid))) },
		]);
		const exported = exportedBody(doc);
		expect(update(exported.modules).seen_on?.question_path).toBe("/data/seen");
		expect(source(exported).replaceAll("&apos;", "'")).toContain(
			`value="${savedExpression}"`,
		);
		const reopened = await read(exported);
		if (reopened.kind !== "read")
			throw new Error(JSON.stringify(reopened.findings));
		const exportedAgain = exportedBody(reopened.draft.doc);
		expect(source(exportedAgain).replaceAll("&apos;", "'")).toContain(
			`value="${savedExpression}"`,
		);
	},
);

it.each(["close", "child"] as const)(
	"keeps the day of a Hidden Value in a Basic %s action",
	async (target) => {
		let body = hiddenClockBody(
			"now()",
			false,
			target === "child" ? "child" : undefined,
		);
		const actions = (body.modules as Modules)[0].forms[0].actions;
		if (target === "close")
			Object.assign(actions, {
				close_case: { doc_type: "FormAction", condition: { type: "always" } },
			});
		else {
			const { seen_on } = actions.update_case.update;
			delete actions.update_case.update.seen_on;
			Object.assign(actions, {
				subcases: [
					{
						doc_type: "OpenSubCaseAction",
						case_type: "visit",
						name_update: { question_path: "/data/note" },
						case_properties: { seen_on },
						condition: { type: "always" },
						close_condition: { type: "never" },
						relationship: "child",
					},
				],
			});
		}
		for (let pass = 0; pass < 2; pass++) {
			const result = await read(body);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			const doc = result.draft.doc;
			const clock = Object.values(doc.fields).find(({ id }) => id === "seen");
			if (clock?.kind !== "hidden") throw new Error("Missing hidden clock.");
			expect(clock.answerType).toBe("datetime");
			const form = doc.forms[doc.formOrder[doc.moduleOrder[0]][0]];
			expect(form.type).toBe(target === "close" ? "close" : "followup");
			const operation = form.caseOperations?.find(
				(one) => one.action === (target === "child" ? "create" : "own"),
			);
			expect(operation?.writes).toEqual([
				{ property: "seen_on", value: dateCoerce(term(formField(clock.uuid))) },
			]);
			const type = target === "child" ? "visit" : "patient";
			expect(
				effectiveCaseTypes(doc)
					.find(({ name }) => name === type)
					?.properties.find(({ name }) => name === "seen_on")?.data_type,
			).toBe("date");
			body = exportedBody(doc);
			expect(source(body)).not.toContain("nova_datetime_seen");
		}
	},
);

it.each(["preload", "default"])(
	"keeps a hidden clock with a %s beside a Date and Time question saving the same day",
	async (start) => {
		let body = hiddenClockBody("now()", false, "day");
		const first = (body.modules as Modules)[0].forms[0];
		if (start === "preload") {
			first.actions.case_preload.preload["/data/seen"] = "prior_moment";
		} else {
			(body._attachments as Record<string, string>)[`${first.unique_id}.xml`] =
				source(body).replace(
					"</model>",
					'<setvalue event="xforms-ready" ref="/data/seen" value="now()"/></model>',
				);
		}
		for (let pass = 0; pass < 2; pass++) {
			const result = await read(body);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			const doc = result.draft.doc;
			const clock = Object.values(doc.fields).find(({ id }) => id === "seen");
			if (clock?.kind !== "hidden") throw new Error("Missing hidden clock.");
			expect(clock.answerType).toBe("datetime");
			const form = doc.forms[doc.formOrder[doc.moduleOrder[0]][0]];
			expect(clock.calculate).toMatchObject({ kind: "now" });
			if (start === "preload")
				expect(form.openingAssignments).toMatchObject([
					{ field: clock.uuid, property: "prior_moment" },
				]);
			else expect(clock.default_value).toMatchObject({ kind: "now" });
			expect(form.caseOperations?.[0].writes).toEqual([
				{ property: "seen_on", value: dateCoerce(term(formField(clock.uuid))) },
			]);
			expect(
				effectiveCaseTypes(doc)[0].properties.find(
					({ name }) => name === "seen_on",
				)?.data_type,
			).toBe("date");
			body = exportedBody(doc);
			expect(update(body.modules).seen_on?.question_path).toBe("/data/seen");
			expect(update(body.modules, 1).seen_on?.question_path).toBe(
				"/data/observed",
			);
		}
	},
);

it("retains every Basic case property that receives the day of one hidden clock", async () => {
	const body = hiddenClockBody("now()");
	const authored = {
		...body,
		modules: produce(body.modules as Modules, (draft) => {
			const writes = draft[0].forms[0].actions.update_case.update;
			writes.checked_on = { ...writes.seen_on };
		}),
	};
	const imported = await read(authored);
	if (imported.kind !== "read")
		throw new Error(JSON.stringify(imported.findings));
	const doc = imported.draft.doc;
	const field = Object.values(doc.fields).find(({ id }) => id === "seen");
	expect(field).toMatchObject({ kind: "hidden", answerType: "datetime" });
	expect(effectiveCaseTypes(doc)[0]?.properties).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ name: "seen_on", data_type: "date" }),
			expect.objectContaining({ name: "checked_on", data_type: "date" }),
		]),
	);
	const again = exportedBody(doc);
	expect(update(again.modules)).toMatchObject({
		seen_on: { question_path: "/data/seen" },
		checked_on: { question_path: "/data/seen" },
	});
});

it("keeps a direct typed Hidden Value whose calculation returns a clock or the worker's text", async () => {
	const expression = "if(/data/note = 'clock', now(), /data/note)";
	const result = await read(hiddenClockBody(expression));
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const doc = result.draft.doc;
	const hidden = Object.values(doc.fields).find(({ id }) => id === "seen");
	expect(hidden).toMatchObject({ answerType: "datetime" });
	if (!hidden) throw new Error("The Hidden Value should keep its identity.");
	expect(Object.values(doc.forms)[0]?.caseOperations?.[0]?.writes).toEqual([
		{
			property: "seen_on",
			value: term(formField(hidden.uuid)),
			untypedAnswer: true,
		},
	]);
	const exported = exportedBody(doc);
	expect(update(exported.modules).seen_on?.question_path).toBe("/data/seen");
	expect(source(exported)).not.toContain("nova_datetime_seen");
	const reopened = await read(exported);
	if (reopened.kind !== "read")
		throw new Error(JSON.stringify(reopened.findings));
	expect(
		Object.values(reopened.draft.doc.forms)[0]?.caseOperations?.[0]
			?.writes?.[0],
	).toMatchObject({ property: "seen_on", untypedAnswer: true });

	const operation = Object.values(doc.forms)[0]?.caseOperations?.[0];
	if (!operation) throw new Error("Case Management should keep its update.");
	const plan = planFieldCaseWrite(
		doc,
		hidden.uuid,
		{ caseType: "patient", property: "seen_on", onlyIfChanged: true },
		{
			replace: {
				slot: "write",
				operationUuid: operation.uuid,
				key: { property: "seen_on" },
			},
		},
	);
	if (!plan.ok) throw new Error(plan.message);
	const committed = mutationCommitVerdict(
		doc,
		plan.mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!committed.ok) throw new Error(JSON.stringify(committed.findings));
	const edited = exportedBody(committed.nextDoc);
	expect(update(edited.modules).seen_on).toMatchObject({
		question_path: "/data/seen",
		update_mode: "edit",
	});
	expect(source(edited)).not.toContain("nova_datetime_seen");
});

it("applies and reverses an HQ edit changing the class of a direct case answer", async () => {
	const authored = hiddenClockBody("now()");
	const hqEdited = {
		...authored,
		_attachments: Object.fromEntries(
			Object.entries(authored._attachments as Record<string, string>).map(
				([file, xml]) => [
					file,
					xml.replace(
						'calculate="now()"',
						`calculate="if(/data/note = 'clock', now(), /data/note)"`,
					),
				],
			),
		),
	};
	const before = await read(authored);
	const after = await read(hqEdited);
	if (before.kind !== "read" || after.kind !== "read")
		throw new Error("Both HQ revisions should be readable.");
	for (const [from, to, retained] of [
		[before.draft.doc, after.draft.doc, true],
		[after.draft.doc, before.draft.doc, null],
	] as const) {
		const delta = diffDocsToMutations(from, to, HQ_READING_DELTA);
		expect(delta).toContainEqual(
			expect.objectContaining({
				caseOperationPatch: expect.objectContaining({
					operation: "update-write",
					patch: expect.objectContaining({ untypedAnswer: retained }),
				}),
			}),
		);
		const result = mutationCommitVerdict(
			from,
			delta,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!result.ok) throw new Error(JSON.stringify(result.findings));
		const exported = exportedBody(result.nextDoc);
		expect(update(exported.modules).seen_on?.question_path).toBe("/data/seen");
		expect(source(exported)).not.toContain("nova_datetime_seen");
	}
});

it.each([
	"if(1, 'yes', date('soon'))",
	"if(0, date('soon'), 'yes')",
	"cond(false(), date('soon'), 'yes')",
])(
	"retains a direct saved answer when an invalid date sits in an unreachable branch of %s",
	async (expression) => {
		const result = await read(hiddenClockBody(expression));
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(
			update(exportedBody(result.draft.doc).modules).seen_on?.question_path,
		).toBe("/data/seen");
	},
);

it.each([
	"if((/data/note = 'clock' and false()) or string(date('soon')) = 'never', now(), today())",
	"if((/data/note = 'clock' or true()) and string(date('soon')) = 'never', now(), today())",
])(
	"refuses the mandatory invalid conversion in a chained test %s",
	async (expression) => {
		const result = await read(hiddenClockBody(expression, false, "day"));
		expect(result).toMatchObject({
			kind: "account",
			findings: expect.arrayContaining([
				expect.objectContaining({
					code: "forms-and-case-writes/typed-hidden-clock-cannot-convert-in-commcare",
				}),
			]),
		});
	},
);

it.each([
	"/data/note = 'clock' and false() and string(date('soon')) = 'never'",
	"/data/note = 'clock' or true() or string(date('soon')) = 'never'",
])("keeps a conversion skipped by the chained test %s", async (test) => {
	const calculation = `if(${test}, now(), today())`;
	const result = await read(hiddenClockBody(calculation, false, "day"));
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const exported = exportedBody(result.draft.doc);
	expect(source(exported).replaceAll("&apos;", "'")).toContain(
		`calculate="${calculation}"`,
	);
	expect(update(exported.modules).seen_on?.question_path).toBe("/data/seen");
});

it.each([
	"string(date('soon'))",
	"concat('clock: ', date('soon'))",
	"string(date(true()))",
	"coalesce(/data/note, 7, date('soon'))",
	"coalesce('pending', date('soon'))",
	"coalesce(false(), date('soon'))",
	"coalesce('', now(), date('soon'))",
	"if('yes' != 'yes', now(), concat('used', date('soon')))",
	"if(/data/note = 'clock', date('soon'), concat('used', date('soon')))",
	"cond(/data/note = 'clock', concat('used', date('soon')), date('soon'))",
	"coalesce(now(), concat('used', date('soon')))",
	"if(true() and string(date('soon')) = 'never', now(), /data/note)",
	"if(/data/note = 'skip' or string(date('soon')) = 'never', date('soon'), now())",
	"cond(/data/note = 'skip' and string(date('soon')) = 'never', now(), date('soon'))",
])(
	"keeps the native invalid-date finding when %s evaluates that argument",
	async (expression) => {
		const result = await read(hiddenClockBody(expression));
		expect(result).toMatchObject({
			kind: "account",
			findings: expect.arrayContaining([
				expect.objectContaining({
					code: "forms-and-case-writes/typed-hidden-clock-cannot-convert-in-commcare",
				}),
			]),
		});
	},
);

it.each([false, true])(
	"keeps a changed-only day from a typed Hidden Value with relevance %s",
	async (hasRelevance) => {
		const body = hiddenClockBody("now()");
		const changed = {
			...body,
			modules: produce(body.modules as Modules, (draft) => {
				const row = draft[0].forms[0].actions.update_case.update.seen_on;
				row.update_mode = "edit";
			}),
			...(hasRelevance && {
				_attachments: Object.fromEntries(
					Object.entries(body._attachments as Record<string, string>).map(
						([file, xml]) => [
							file,
							xml.replace(
								'calculate="now()"',
								`calculate="now()" relevant="/data/note != ''"`,
							),
						],
					),
				),
			}),
		};
		const read = await readHqApp(
			await inputFor(changed, { saveOnlyEditedApplied: true }),
		);
		if (read.kind !== "read") throw new Error(JSON.stringify(read.findings));
		const doc = read.draft.doc;
		const field = Object.values(doc.fields).find(({ id }) => id === "seen");
		if (field?.kind !== "hidden")
			throw new Error("The Hidden Value should keep its identity.");
		expect(field.relevant !== undefined).toBe(hasRelevance);
		expect(Object.values(doc.forms)[0]?.caseOperations?.[0]?.writes).toEqual([
			{
				property: "seen_on",
				onlyIfChanged: true,
				value: dateCoerce(term(formField(field.uuid))),
			},
		]);
		expect(update(exportedBody(doc).modules).seen_on).toMatchObject({
			question_path: "/data/seen",
			update_mode: "edit",
		});
	},
);

it.each([
	"date(true())",
	"date('soon')",
	"date('2025-02-29')",
	"date('2025-04-06T25:00Z')",
	"date(-2147483649)",
	"date(2147483648)",
])(
	"finds a direct date write whose calculation %s cannot return a calendar value",
	async (calculation) => {
		const response = await read(hiddenClockBody(calculation));
		expect(response.kind).toBe("account");
		if (response.kind === "account")
			expect(response.findings).toContainEqual(
				expect.objectContaining({
					code: "forms-and-case-writes/typed-hidden-clock-cannot-convert-in-commcare",
					standing: "fix-in-hq",
				}),
			);
	},
);

it.each([
	["name", "root"],
	["category", "group"],
	["state", "starting value"],
	["external_id", "group"],
] as const)(
	"keeps a changed-only calendar-day write to %s with a %s question",
	async (property, variant) => {
		const field = f({
			kind: "datetime",
			id: "seen",
			label: "When was the visit?",
			...(variant === "starting value" && { default_value: { kind: "now" } }),
		});
		const grouped = variant === "group";
		const doc = buildDoc({
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: grouped
								? [
										f({
											kind: "group",
											id: "visit_details",
											label: "Visit details",
											children: [field],
										}),
									]
								: [field],
						},
					],
				},
			],
		});
		const body = exportedBody(doc);
		const path = grouped ? "/data/visit_details/seen" : "/data/seen";
		update(body.modules)[property] = {
			question_path: path,
			update_mode: "edit",
			doc_type: "ConditionalCaseUpdate",
		};
		const result = await readHqApp(
			await inputFor(body, { saveOnlyEditedApplied: true }),
		);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(
			update(exportedBody(result.draft.doc).modules)[property],
		).toMatchObject({
			question_path: path,
			update_mode: "edit",
		});
	},
);

describe("a date-and-time question saved straight to a case", () => {
	it("is exported to a date property as the question itself, with no sibling", () => {
		const body = exportedBody(visits("date"));
		expect(update(body.modules).seen_on?.question_path).toBe("/data/seen");
		expect(source(body)).not.toContain("nova_datetime_");
	});

	it("is exported to a date-and-time property through its sibling and can still split", () => {
		const doc = visits("datetime");
		const question = Object.values(doc.fields).find(
			(field) => field.id === "seen",
		);
		if (question === undefined)
			throw new Error("The form asks when the visit started");
		expect(planDatetimeSplit(doc, question.uuid)).toMatchObject({ ok: true });
		const body = exportedBody(doc);
		expect(update(body.modules).seen_on?.question_path).toBe(
			"/data/nova_datetime_seen",
		);
	});

	it("is read as a date property's writer and exported again as it came", async () => {
		const body = exportedBody(visits("datetime"));
		// The update HQ's form builder writes: the question named straight.
		const straight = {
			...body,
			modules: produce(body.modules as Modules, (draft) => {
				const seen = update(draft).seen_on;
				if (seen === undefined) throw new Error("The form saves seen_on.");
				seen.question_path = "/data/seen";
			}),
		};
		const outcome = await read(straight);
		if (outcome.kind !== "read")
			throw new Error(
				`The form does not come in: ${outcome.findings.map((one) => one.code).join(", ")}`,
			);
		const doc = outcome.draft.doc;
		expect(
			doc.caseTypes
				?.find((type) => type.name === "patient")
				?.properties.find((property) => property.name === "seen_on")?.data_type,
		).toBe("date");
		// The sibling the edited source still holds is a Hidden Value of the
		// person's own now, which the update names nowhere.
		const again = exportedBody(doc);
		expect(update(again.modules).seen_on?.question_path).toBe("/data/seen");
	});

	it.each([0, 1])(
		"keeps an ordinary text answer beside a calendar day when form %i supplies the text",
		async (textForm) => {
			let body = exportedBody(visits("date", 2));
			const key = (body.modules as Modules)[0].forms[textForm].unique_id;
			const xml = source(body, textForm);
			expect(xml).toContain('type="xsd:dateTime"');
			(body._attachments as Record<string, string>)[`${key}.xml`] = xml.replace(
				'type="xsd:dateTime"',
				'type="xsd:string"',
			);
			for (let pass = 0; pass < 2; pass++) {
				const result = await read(body);
				if (result.kind !== "read")
					throw new Error(JSON.stringify(result.findings));
				const doc = result.draft.doc;
				expect(
					effectiveCaseTypes(doc)[0].properties.find(
						({ name }) => name === "seen_on",
					)?.data_type,
				).toBe("text");
				const forms = doc.formOrder[doc.moduleOrder[0]];
				for (const [index, uuid] of forms.entries()) {
					const [field] = doc.fieldOrder[uuid];
					const text = index === textForm;
					expect(doc.fields[field].kind).toBe(text ? "text" : "datetime");
					const answer = term(formField(field));
					expect(doc.forms[uuid].caseOperations?.[0].writes).toEqual([
						{ property: "seen_on", value: text ? answer : dateCoerce(answer) },
					]);
				}
				const { declaration } = result.draft;
				const android =
					declaration.kind === "choices" &&
					declaration.choices.find(
						(choice) => choice.runsOnlyOn === "android" && !choice.split,
					);
				if (!android)
					throw new Error("Expected the original Android question.");
				const declared = mutationCommitVerdict(
					doc,
					[
						...android.mutations,
						{
							kind: "setCaseProperty",
							caseType: "patient",
							property: {
								name: "seen_on",
								label: proseText("Seen on"),
								data_type: "text",
							},
						},
					],
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
				if (!declared.ok) throw new Error(JSON.stringify(declared.findings));
				body = exportedBody(declared.nextDoc);
				for (const index of [0, 1])
					expect(update(body.modules, index).seen_on?.question_path).toBe(
						"/data/seen",
					);
			}
		},
	);

	it("keeps a day and a moment as different writes to the same case property", async () => {
		const body = exportedBody(visits("datetime", 2));
		const mixed = {
			...body,
			modules: produce(body.modules as Modules, (draft) => {
				const seen = update(draft, 1).seen_on;
				if (seen === undefined) throw new Error("The form saves seen_on.");
				seen.question_path = "/data/seen";
			}),
		};
		const outcome = await read(mixed);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(
			effectiveCaseTypes(outcome.draft.doc)
				.find(({ name }) => name === "patient")
				?.properties.find(({ name }) => name === "seen_on"),
		).toMatchObject({ data_type: "text" });
		const output = exportedBody(outcome.draft.doc);
		expect(update(output.modules, 0).seen_on?.question_path).toBe(
			"/data/nova_datetime_seen",
		);
		expect(update(output.modules, 1).seen_on?.question_path).toBe("/data/seen");
	});

	it("keeps a date question's day beside a date and time saved straight to the same property", async () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{ name: "seen_on", label: proseText("Seen"), data_type: "date" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({
									kind: "datetime",
									id: "seen",
									label: "Seen",
									caseWrite: { caseType: "patient", property: "seen_on" },
								}),
							],
						},
						{
							name: "Correct the day",
							type: "followup",
							fields: [
								f({
									kind: "date",
									id: "seen_day",
									label: "Seen on",
									caseWrite: { caseType: "patient", property: "seen_on" },
								}),
							],
						},
					],
				},
			],
		});
		const body = exportedBody(doc);
		// HQ's form builder names both questions straight.
		expect(update(body.modules, 0).seen_on?.question_path).toBe("/data/seen");
		expect(update(body.modules, 1).seen_on?.question_path).toBe(
			"/data/seen_day",
		);
		const outcome = readHqApp(await inputFor(body), { claims: "full" });
		if (outcome.kind !== "read")
			throw new Error(
				`The forms do not come in: ${outcome.findings.map((one) => one.code).join(", ")}`,
			);
		// The date and time's write is the held entry's, as a hidden clock's is.
		expect([...outcome.claims.records()]).toContainEqual(
			expect.objectContaining({
				entry:
					"forms-and-case-writes/a-datetime-question-saved-straight-to-a-case",
				standing: "held",
			}),
		);
		const reading = outcome.draft.doc;
		expect(
			reading.caseTypes
				?.find((type) => type.name === "patient")
				?.properties.find((property) => property.name === "seen_on")?.data_type,
		).toBe("date");
		const again = exportedBody(reading);
		expect(update(again.modules, 0).seen_on?.question_path).toBe("/data/seen");
		expect(update(again.modules, 1).seen_on?.question_path).toBe(
			"/data/seen_day",
		);
		// What Nova writes, Nova reads: the republished app comes in again.
		expect((await read(again)).kind).toBe("read");
	});

	/** The entries each question path ending in `/<property>/question_path`
	 *  is claimed under in `outcome`'s full claim log. */
	function questionPathEntries(
		outcome: ReturnType<typeof readHqApp>,
		property: string,
	): string[] {
		if (outcome.kind !== "read")
			throw new Error(
				`The forms do not come in: ${outcome.findings.map((one) => one.code).join(", ")}`,
			);
		return [...outcome.claims.records()]
			.filter((record) => record.where.endsWith(`/${property}/question_path`))
			.map((record) => record.entry);
	}

	const STRAIGHT_DAY =
		"forms-and-case-writes/a-datetime-question-saved-straight-to-a-case";
	const ORDINARY_QUESTION =
		"forms-and-case-writes/update-case-update-property-question";

	it("leaves a date and time's day beside a whole number writer under the ordinary update", async () => {
		// The held entry is a property every other writer of which gives a day:
		// here a number question writes `members` too.
		const envelope = JSON.parse(
			readFileSync("proof/hq-apps/hq-case-management/app-source.json", "utf8"),
		) as { body: string };
		const mixed = JSON.parse(envelope.body) as Record<string, unknown>;
		update(mixed.modules, 3).members = {
			question_path: "/data/seen_at",
			update_mode: "always",
			doc_type: "ConditionalCaseUpdate",
		};
		const entries = questionPathEntries(
			readHqApp(await inputFor(mixed, { saveOnlyEditedApplied: true }), {
				claims: "full",
			}),
			"members",
		);
		expect(entries).toContain(ORDINARY_QUESTION);
		expect(entries).not.toContain(STRAIGHT_DAY);
	});

	it("leaves a registration's date and time saved straight to its new case under the ordinary update", async () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{ name: "seen_on", label: proseText("Seen"), data_type: "date" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "name",
									label: "Name",
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
								f({
									kind: "datetime",
									id: "seen",
									label: "Seen",
									caseWrite: { caseType: "patient", property: "seen_on" },
								}),
							],
						},
					],
				},
			],
		});
		const body = exportedBody(doc);
		expect(update(body.modules, 0).seen_on?.question_path).toBe("/data/seen");
		const entries = questionPathEntries(
			readHqApp(await inputFor(body), { claims: "full" }),
			"seen_on",
		);
		expect(entries).toContain(ORDINARY_QUESTION);
		expect(entries).not.toContain(STRAIGHT_DAY);
	});

	/** A typed hidden clock calculated by `now()`, saved to `seen_on`. */
	const hiddenClock = f({
		kind: "hidden",
		id: "seen",
		answerType: "datetime",
		calculate: { kind: "now" },
		caseWrite: { caseType: "patient", property: "seen_on" },
	});

	it("claims a hidden clock's day saved straight to its follow-up's own case under the held entry", async () => {
		const body = hiddenClockBody("now()");
		expect(update(body.modules).seen_on?.question_path).toBe("/data/seen");
		const entries = questionPathEntries(
			readHqApp(await inputFor(body), { claims: "full" }),
			"seen_on",
		);
		expect(entries).toContain(STRAIGHT_DAY);
		expect(entries).not.toContain(ORDINARY_QUESTION);
	});

	it("leaves a registration's hidden clock saved straight to its new case under the ordinary update", async () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{ name: "seen_on", label: proseText("Seen"), data_type: "date" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "name",
									label: "Name",
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
								hiddenClock,
							],
						},
					],
				},
			],
		});
		const body = exportedBody(doc);
		expect(update(body.modules, 0).seen_on?.question_path).toBe("/data/seen");
		const entries = questionPathEntries(
			readHqApp(await inputFor(body), { claims: "full" }),
			"seen_on",
		);
		expect(entries).toContain(ORDINARY_QUESTION);
		expect(entries).not.toContain(STRAIGHT_DAY);
	});

	it("leaves a follow-up's hidden clock beside a whole number writer under the ordinary update", async () => {
		// The held entry is a property every other writer of which gives a day:
		// here a later follow-up's number question writes `seen_on` too.
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{ name: "seen_on", label: proseText("Seen"), data_type: "date" },
						{ name: "visits", label: proseText("Visits"), data_type: "int" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [hiddenClock],
						},
						{
							name: "Count",
							type: "followup",
							fields: [
								f({
									kind: "int",
									id: "visits",
									label: "Visits",
									caseWrite: { caseType: "patient", property: "visits" },
								}),
							],
						},
					],
				},
			],
		});
		const body = exportedBody(doc, {
			modules: (modules) =>
				produce(modules as unknown as Modules, (draft) => {
					const counted = draft[0].forms[1].actions.update_case.update;
					counted.seen_on = counted.visits;
					delete counted.visits;
				}) as unknown as Record<string, unknown>[],
		});
		expect(update(body.modules, 0).seen_on?.question_path).toBe("/data/seen");
		expect(update(body.modules, 1).seen_on?.question_path).toBe("/data/visits");
		const entries = questionPathEntries(
			readHqApp(await inputFor(body, { saveOnlyEditedApplied: true }), {
				claims: "full",
			}),
			"seen_on",
		);
		expect(entries).toContain(ORDINARY_QUESTION);
		expect(entries).not.toContain(STRAIGHT_DAY);
	});

	it.each([
		{ calculation: "'not applicable'", type: "text", keepsCount: true },
		{ calculation: "7.5", type: "decimal", keepsCount: true },
		{ calculation: "'not applicable'", type: "text", keepsCount: false },
	])(
		"reconciles a later HQ Hidden Value writing $type to a number (alongside a count: $keepsCount)",
		async ({ calculation, type, keepsCount }) => {
			const built = buildDoc({
				caseTypes: [
					{
						name: "patient",
						properties: [
							{
								name: "visits",
								label: proseText("Visits"),
								data_type: "int",
							},
						],
					},
				],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						forms: [
							{
								name: "Count the visits",
								type: "followup",
								fields: [
									f({
										kind: "int",
										id: "count",
										...(keepsCount && {
											caseWrite: { caseType: "patient", property: "visits" },
										}),
									}),
								],
							},
							{
								name: "Record whether visits apply",
								type: "followup",
								fields: [
									f({
										kind: "hidden",
										id: "sign",
										answerType: "untyped",
										calculate: term({ kind: "literal", value: 7 }),
										caseWrite: { caseType: "patient", property: "visits" },
									}),
								],
							},
						],
					},
				],
			});
			// This question writes a new count without first loading the
			// individual's last answer as an integer starting value.
			const baseline = editDoc(built, (doc) => {
				const count = Object.values(doc.fields).find(
					({ id }) => id === "count",
				);
				if (count?.kind !== "int") throw new Error("Missing count question");
				delete count.default_value;
			});
			const held = heldAppOf(baseline);
			const unchanged = await readHqApp(
				await inputFor(exportedBody(baseline), { held }),
			);
			if (unchanged.kind !== "read")
				throw new Error(JSON.stringify(unchanged.findings));
			expect(
				unchanged.draft.doc.caseTypes
					?.find(({ name }) => name === "patient")
					?.properties.find(({ name }) => name === "visits")?.data_type,
			).toBe("int");
			const body = exportedBody(baseline, {
				xml: (xml) =>
					xml.replace('calculate="7"', `calculate="${calculation}"`),
			});
			expect(source(body, 1)).toContain(`calculate="${calculation}"`);
			const result = await readHqApp(await inputFor(body, { held }));
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(
				effectiveCaseTypes(result.draft.doc)
					.find(({ name }) => name === "patient")
					?.properties.find(({ name }) => name === "visits")?.data_type,
			).toBe(type);
			const republished = exportedBody(result.draft.doc);
			expect(update(republished.modules, 0).visits?.question_path).toBe(
				keepsCount ? "/data/count" : undefined,
			);
			expect(update(republished.modules, 1).visits?.question_path).toBe(
				"/data/sign",
			);
			expect(source(republished, 1)).toContain(
				`calculate="${calculation.replaceAll("'", "&apos;")}"`,
			);
		},
	);

	it("preserves the same leaf when a whole number and a calendar day alternate", async () => {
		const envelope = JSON.parse(
			readFileSync("proof/hq-apps/hq-case-management/app-source.json", "utf8"),
		) as { body: string };
		const mixed = JSON.parse(envelope.body) as Record<string, unknown>;
		update(mixed.modules, 3).members = {
			question_path: "/data/seen_at",
			update_mode: "always",
			doc_type: "ConditionalCaseUpdate",
		};
		const outcome = await readHqApp(
			await inputFor(mixed, { saveOnlyEditedApplied: true }),
		);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const { doc } = outcome.draft;
		expect(
			effectiveCaseTypes(doc)
				.find(({ name }) => name === "household")
				?.properties.find(({ name }) => name === "members"),
		).toMatchObject({ data_type: "text" });
		const output = exportedBody(doc);
		expect(update(output.modules, 1).members).toMatchObject({
			question_path: "/data/members",
			update_mode: "edit",
		});
		expect(update(output.modules, 3)).toMatchObject({
			members: { question_path: "/data/seen_at", update_mode: "always" },
			seen_at: {
				question_path: "/data/nova_datetime_seen_at",
				update_mode: "always",
			},
		});
		const returned = await readHqApp(
			await inputFor(output, { saveOnlyEditedApplied: true }),
		);
		if (returned.kind !== "read")
			throw new Error(JSON.stringify(returned.findings));
		expect(returned.draft.declaration).toMatchObject({
			kind: "choices",
			choices: [
				expect.objectContaining({ runsOnlyOn: "android", split: false }),
			],
		});
		const casting = produce(mixed, (draft) => {
			const preload = (draft.modules as Modules)[0].forms[1].actions
				.case_preload.preload;
			preload["/data/members"] = "members";
		});
		const refused = await readHqApp(
			await inputFor(casting, { saveOnlyEditedApplied: true }),
		);
		if (refused.kind !== "read")
			throw new Error(JSON.stringify(refused.findings));
		const followup =
			refused.draft.doc.forms[
				refused.draft.doc.formOrder[refused.draft.doc.moduleOrder[0]][1]
			];
		expect(
			followup.openingAssignments?.some(
				({ property }) => property === "members",
			),
		).toBe(true);
		const opening = produce(mixed, (draft) => {
			const action = (draft.modules as Modules)[0].forms[3].actions
				.case_preload;
			action.preload["/data/seen_at"] = "seen_at";
		});
		const opened = await readHqApp(
			await inputFor(opening, { saveOnlyEditedApplied: true }),
		);
		if (opened.kind !== "read")
			throw new Error(JSON.stringify(opened.findings));
		const withOpening =
			opened.draft.doc.forms[
				opened.draft.doc.formOrder[opened.draft.doc.moduleOrder[0]][3]
			];
		expect(
			withOpening.openingAssignments?.some(
				({ property }) => property === "seen_at",
			),
		).toBe(true);
		const linked = produce(mixed, (draft) => {
			const memberVisit = (draft.modules as Modules)[1].forms[0].actions
				.update_case.update;
			memberVisit["parent/members"] = {
				question_path: "/data/status_note",
				update_mode: "always",
				doc_type: "ConditionalCaseUpdate",
			};
		});
		const linkedWriter = await readHqApp(
			await inputFor(linked, { saveOnlyEditedApplied: true }),
		);
		if (linkedWriter.kind !== "read")
			throw new Error(JSON.stringify(linkedWriter.findings));
		const linkedDoc = linkedWriter.draft.doc;
		expect(
			effectiveCaseTypes(linkedDoc)
				.find(({ name }) => name === "household")
				?.properties.find(({ name }) => name === "members"),
		).toMatchObject({ data_type: "text" });
		const soleWriter = produce(doc, (draft) => {
			const numeric = draft.forms[draft.formOrder[draft.moduleOrder[0]][1]];
			const own = numeric.caseOperations?.find(
				({ action }) => action === "own",
			);
			if (!own) throw new Error("Expected the numeric form's case update.");
			own.writes = own.writes?.filter(({ property }) => property !== "members");
		});
		expect(update(exportedBody(soleWriter).modules, 3).members).toMatchObject({
			question_path: "/data/seen_at",
		});
		const competing = produce(doc, (draft) => {
			const member = draft.caseTypes?.find(({ name }) => name === "member");
			if (!member) throw new Error("Expected the member case type.");
			delete member.parent_type;
			delete member.relationship;
			delete member.relations;
			const menu = draft.moduleOrder.find(
				(id) => draft.modules[id].caseType === "member",
			);
			if (!menu) throw new Error("Expected member visits.");
			const visit = draft.forms[draft.formOrder[menu][0]];
			const own = visit.caseOperations?.find(({ action }) => action === "own");
			const leaf = own?.writes?.find(
				({ property }) => property === "status_note",
			);
			if (!own || !leaf) throw new Error("Expected the member visit answer.");
			own.writes?.push({
				...leaf,
				property: "members",
				via: [{ identifier: "parent" }],
			});
		});
		const timestamp = competing.formOrder[competing.moduleOrder[0]][3];
		expect(planPlacements(competing, timestamp).inexpressible).toHaveLength(0);
		// The parent relation was removed from the competing form. Its
		// unresolved link cannot change the household's own update placement.
	});

	it("keeps a standalone date calculation in Save to Case and lets its question split", () => {
		const visited = visits("text");
		const formUuid = visited.formOrder[visited.moduleOrder[0]][0];
		const source = visited.fieldOrder[formUuid][0];
		const written = savedDay(visited, formUuid, source);
		const operation = written.forms[formUuid].caseOperations?.[0];
		if (!operation) throw new Error("The form saves seen_on.");
		const plan = planPlacements(written, formUuid).placements.get(
			operation.uuid,
		);
		expect(plan?.placement.kind).toBe("save-to-case");
		const doc = placed(written, formUuid, plan?.placement);
		expect(update(exportedBody(doc).modules)).not.toHaveProperty("seen_on");
		expect(planDatetimeSplit(doc, source)).toMatchObject({ ok: true });
	});

	it("reads the day a split question's join saves in Save to Case as it was written", async () => {
		// The split keeps the write's calendar day over the Hidden Value it
		// leaves, bound `xsd:dateTime`, and the export names it bare in the
		// row's untyped leaf, where Core keeps its day. Reading that leaf back
		// gives the same day write, not the Hidden Value's moment.
		const visited = visits("text");
		const formUuid = visited.formOrder[visited.moduleOrder[0]][0];
		const question = visited.fieldOrder[formUuid][0];
		const written = savedDay(visited, formUuid, question);
		const operation = written.forms[formUuid].caseOperations?.[0];
		if (!operation) throw new Error("The form saves seen_on.");
		const doc = placed(
			written,
			formUuid,
			planPlacements(written, formUuid).placements.get(operation.uuid)
				?.placement,
		);
		expect(doc.forms[formUuid].caseOperations?.[0]?.placement?.kind).toBe(
			"save-to-case",
		);
		const plan = planDatetimeSplit(doc, question);
		if (!plan.ok) throw new Error(plan.message);
		const split = appliedBatch(doc, plan.mutations).doc;
		expect(split.fields[question]).toMatchObject({
			kind: "hidden",
			answerType: "datetime",
		});
		const body = exportedBody(split);
		const outcome = await read(body);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const again = outcome.draft.doc;
		const joined = Object.values(again.fields).find(({ id }) => id === "seen");
		expect(joined).toMatchObject({ kind: "hidden", answerType: "datetime" });
		if (joined === undefined) throw new Error("The join keeps its id.");
		const writes = Object.values(again.forms).flatMap((form) =>
			(form.caseOperations ?? []).flatMap((one) => one.writes ?? []),
		);
		expect(writes).toContainEqual({
			property: "seen_on",
			value: dateCoerce(term(formField(joined.uuid))),
		});
		// The row's leaf names the join bare in both exports.
		const leaf = (xml: string) =>
			xml
				.split("<bind ")
				.filter((bind) => bind.includes('/update/seen_on"'))
				.map((bind) => bind.slice(0, bind.indexOf(">")));
		expect(leaf(source(body))).toEqual([
			expect.stringContaining('calculate="/data/seen"'),
		]);
		expect(leaf(source(exportedBody(again)))).toEqual(leaf(source(body)));
	});

	it("keeps its own external ID calendar day and only offers Android", async () => {
		const envelope = JSON.parse(
			readFileSync("proof/hq-apps/hq-case-management/app-source.json", "utf8"),
		) as { body: string };
		const asExternalId = JSON.parse(envelope.body) as Record<string, unknown>;
		update(asExternalId.modules, 3).external_id = {
			question_path: "/data/seen_at",
			update_mode: "always",
			doc_type: "ConditionalCaseUpdate",
		};
		const outcome = await read(asExternalId);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const { doc, declaration } = outcome.draft;
		expect(declaration.kind).toBe("choices");
		if (declaration.kind !== "choices") throw new Error("Expected Android");
		expect(
			declaration.choices.map(({ runsOnlyOn, split }) => ({
				runsOnlyOn,
				split,
			})),
		).toEqual([{ runsOnlyOn: "android", split: false }]);
		const question = Object.values(doc.fields).find(
			({ id }) => id === "seen_at",
		);
		if (question === undefined) throw new Error("Expected the timestamp");
		expect(planDatetimeSplit(doc, question.uuid)).toMatchObject({
			ok: false,
			reason: "saves-day-as-external-id",
		});
		const output = exportedBody(doc);
		expect(update(output.modules, 3)).toMatchObject({
			external_id: { question_path: "/data/seen_at", update_mode: "always" },
			seen_at: { question_path: "/data/nova_datetime_seen_at" },
		});
		const form = Object.values(doc.forms).find(
			(candidate) =>
				candidate.caseOperations?.[0]?.placement?.kind === "basic" &&
				candidate.caseOperations[0].placement.slot === "own" &&
				candidate.caseOperations[0].placement.externalIdCalendarDayField !==
					undefined,
		);
		if (form === undefined) throw new Error("Expected the retained form");
		expect(form.caseOperations?.[0]?.writes).toContainEqual({
			property: "external_id",
			value: {
				kind: "date-coerce",
				value: { kind: "term", term: { kind: "field", uuid: question.uuid } },
			},
		});
		expect(form.caseOperations?.[0]?.placement).toEqual({
			kind: "basic",
			slot: "own",
			externalIdCalendarDayField: question.uuid,
		});
		const intoBlock = produce(doc, (draft) => {
			const write = draft.forms[form.uuid].caseOperations?.[0]?.writes?.find(
				(candidate) => candidate.property === "external_id",
			);
			if (write === undefined) throw new Error("Expected the imported write");
			write.condition = {
				kind: "term",
				term: { kind: "literal", value: true },
			};
		});
		expect(runValidation(intoBlock, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					details: expect.objectContaining({
						reason: "external-id-calendar-day-placement",
					}),
				}),
			]),
		);
		const edit = produce(asExternalId, (draft) => {
			const write = update(draft.modules, 3).external_id;
			if (write === undefined) throw new Error("Expected the imported write");
			write.update_mode = "edit";
		});
		for (const saveOnlyEditedApplied of [true, false]) {
			const reading = await readHqApp(
				await inputFor(edit, { saveOnlyEditedApplied }),
			);
			if (reading.kind !== "read")
				throw new Error(JSON.stringify(reading.findings));
			expect(reading.draft.declaration).toMatchObject({
				kind: "choices",
				choices: [
					expect.objectContaining({ runsOnlyOn: "android", split: false }),
				],
			});
			const edited = update(exportedBody(reading.draft.doc).modules, 3);
			expect(edited.external_id).toMatchObject({
				question_path: "/data/seen_at",
				update_mode: saveOnlyEditedApplied ? "edit" : "always",
			});
			expect(edited.seen_at).toMatchObject({
				question_path: "/data/nova_datetime_seen_at",
			});
		}

		const rename = produce(asExternalId, (draft) => {
			const writes = update(draft.modules, 3);
			writes.name = writes.external_id;
			delete writes.external_id;
		});
		const nameReading = await read(rename);
		if (nameReading.kind !== "read")
			throw new Error(JSON.stringify(nameReading.findings));
		expect(nameReading.draft.declaration).toMatchObject({
			kind: "choices",
			choices: [
				expect.objectContaining({ runsOnlyOn: "android", split: false }),
			],
		});
		expect(
			update(exportedBody(nameReading.draft.doc).modules, 3),
		).toHaveProperty("name.question_path", "/data/seen_at");
	});
	it.each(["always", "edit"])(
		"keeps the worker’s calendar day and its %s mode independently of the case write",
		async (mode) => {
			const body = exportedBody(visits("date"));
			// The worker's property holds text, and its update names the question
			// directly so Core writes the day.
			const toWorker = {
				...body,
				modules: produce(body.modules as Modules, (draft) => {
					const form = draft[0]?.forms[0];
					if (form === undefined) throw new Error("The menu keeps its form.");
					form.actions.usercase_update.update.last_seen = {
						question_path: "/data/seen",
						update_mode: mode,
						doc_type: "ConditionalCaseUpdate",
					};
					form.actions.usercase_update.condition = {
						type: "always",
						question: null,
						answer: null,
						operator: "=",
						doc_type: "FormActionCondition",
					};
				}),
			};
			const outcome = await readHqApp(
				await inputFor(toWorker, { saveOnlyEditedApplied: true }),
			);
			expect(outcome.kind).toBe("read");
			if (outcome.kind !== "read") return;
			const doc = outcome.draft.doc;
			const caseForm = Object.values(doc.forms)[0];
			const source = Object.values(doc.fields).find(({ id }) => id === "seen");
			expect(source?.kind).toBe("datetime");
			if (!source) throw new Error("The original question was lost.");
			expect(caseForm?.caseOperations).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						placement: { kind: "basic", slot: "usercase" },
						target: { kind: "worker-record" },
						writes: [
							{
								property: "last_seen",
								value: dateCoerce(term(formField(source.uuid))),
								...(mode === "edit" && { onlyIfChanged: true }),
							},
						],
					}),
				]),
			);
			const exported = (exportedBody(doc).modules as Modules)[0]?.forms[0]
				?.actions;
			expect(exported?.usercase_update.update.last_seen).toMatchObject({
				question_path: "/data/seen",
				update_mode: mode,
			});
			expect(exported?.update_case.update.seen_on?.question_path).toBe(
				"/data/seen",
			);
		},
	);
});

/**
 * One date-and-time question saved to one property name on the form's own
 * case, a `datetime` property, and on the case above it, a `date` property:
 * each write is exported to its own destination, the moment through the
 * sibling and the day straight, whichever the operation writes first.
 */
describe("one date and time saved to a property of the same name on two cases", () => {
	const own: CaseOperationWrite = {
		property: "visited",
		value: placementRead("seen"),
	};
	const above: CaseOperationWrite = {
		...own,
		via: [{ identifier: "host", throughCaseType: "household" }],
	};

	function exported(writes: readonly CaseOperationWrite[]) {
		const { doc } = placementFixture("followup", {
			extraRoot: [{ kind: "datetime", id: "seen" }],
			operations: () => [placementOwn({ writes: [...writes] })],
		});
		const typed = produce(doc, (draft) => {
			for (const [type, data_type] of [
				["patient", "datetime"],
				["household", "date"],
			] as const)
				draft.caseTypes
					?.find((one) => one.name === type)
					?.properties.push({
						name: "visited",
						label: proseText("Visited"),
						data_type,
					});
		});
		expect(
			runValidation(typed, LOOKUP_CONTEXT_UNAVAILABLE).map((one) => one.code),
		).toEqual([]);
		const app = expandDoc(typed) as unknown as {
			modules: {
				forms: {
					name: Record<string, string>;
					actions: {
						update_case: { update: Record<string, { question_path: string }> };
					};
				}[];
			}[];
		};
		const update = app.modules[0]?.forms.find(
			(form) => form.name.en === "Under test",
		)?.actions.update_case.update;
		return Object.fromEntries(
			Object.entries(update ?? {}).map(([key, value]) => [
				key,
				value.question_path,
			]),
		);
	}

	const orders: readonly (readonly [string, CaseOperationWrite[]])[] = [
		["own case first", [own, above]],
		["case above first", [above, own]],
	];
	for (const [order, writes] of orders)
		it(`exports each to its own destination with the ${order}`, () => {
			expect(exported(writes)).toEqual({
				visited: "/data/nova_datetime_seen",
				"host/visited": "/data/seen",
			});
		});
});

describe("a date-and-time answer copied through a single parent index", () => {
	function parentWrite(property: string, savesOwn = true) {
		const envelope = JSON.parse(
			readFileSync("proof/hq-apps/hq-case-management/app-source.json", "utf8"),
		) as { body: string };
		const body = JSON.parse(envelope.body) as Record<string, unknown>;
		const form = (body.modules as Modules)[1].forms[0];
		if (!savesOwn) delete form.actions.update_case.update.status_note;
		const files = body._attachments as Record<string, string>;
		const key = `${form.unique_id}.xml`;
		files[key] = files[key].replace('type="xsd:string"', 'type="xsd:dateTime"');
		form.actions.update_case.update[`parent/${property}`] = {
			question_path: "/data/status_note",
			update_mode: "always",
			doc_type: "ConditionalCaseUpdate",
		};
		return body;
	}

	it("reads and emits the parent day without conflating it with the loaded case", async () => {
		const result = await read(parentWrite("visit_day"));
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const doc = result.draft.doc;
		const declaration = result.draft.declaration;
		expect(declaration.kind).toBe("choices");
		if (declaration.kind !== "choices")
			throw new Error("The source can still run on Android");
		expect(
			declaration.choices.map(({ runsOnlyOn, split }) => ({
				runsOnlyOn,
				split,
			})),
		).toEqual([{ runsOnlyOn: "android", split: false }]);
		const question = Object.values(doc.fields).find(
			(field) => field.id === "status_note",
		);
		if (question === undefined)
			throw new Error("The reader keeps the question");
		expect(planDatetimeSplit(doc, question.uuid)).toMatchObject({
			ok: false,
			reason: "saves-straight-to-date",
		});
		const property = (type: string, name: string) =>
			doc.caseTypes
				?.find((entry) => entry.name === type)
				?.properties.find((entry) => entry.name === name);
		expect(property("household", "visit_day")?.data_type).toBe("date");
		expect(property("member", "visit_day")).toBeUndefined();
		expect(property("member", "status_note")?.data_type).toBe("date");
		const output = exportedBody(doc);
		expect(
			(output.modules as Modules)[1].forms[0].actions.update_case.update,
		).toMatchObject({
			status_note: { question_path: "/data/status_note" },
			"parent/visit_day": { question_path: "/data/status_note" },
		});
	});

	it("withholds the split when the only Date destination is the parent", async () => {
		const result = await read(parentWrite("visit_day", false));
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const declaration = result.draft.declaration;
		if (declaration.kind !== "choices")
			throw new Error("The source can still run on Android");
		expect(
			declaration.choices.map(({ runsOnlyOn, split }) => ({
				runsOnlyOn,
				split,
			})),
		).toEqual([{ runsOnlyOn: "android", split: false }]);
	});

	it("holds a parent day and an own-case moment for the same destination apart", async () => {
		const result = await read(parentWrite("seen_at"));
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const { doc } = result.draft;
		expect(
			effectiveCaseTypes(doc)
				.find(({ name }) => name === "household")
				?.properties.find(({ name }) => name === "seen_at"),
		).toMatchObject({ data_type: "text" });
		const published = exportedBody(doc);
		expect(update(published.modules, 3).seen_at?.question_path).toBe(
			"/data/nova_datetime_seen_at",
		);
		expect(
			(published.modules as Modules)[1].forms[0].actions.update_case.update[
				"parent/seen_at"
			]?.question_path,
		).toBe("/data/status_note");
	});
});

it("has a stable production read for the HQ form that saves one clock to two properties", async () => {
	const source = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/hidden-timestamp-source-one-clock-two-properties.json",
			"utf8",
		),
	) as LaneReadInput;
	const imported = await readForLane({ ...source, claims: "counts" });
	if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
	const person = effectiveCaseTypes(imported.doc).find(
		({ name }) => name === "person",
	);
	expect(person?.properties).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ name: "visit_day", data_type: "date" }),
			expect.objectContaining({ name: "checked_day", data_type: "date" }),
		]),
	);
});

it.each([
	"hidden-timestamp-source-copy-a-clock-answer",
	"worker-day-always-source",
	"worker-day-edit-source",
])(
	"keeps both platform choices when the pinned editor saves %s",
	async (capture) => {
		const source = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${capture}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const original = await readForLane(source);
		if (original.kind !== "read") throw new Error(JSON.stringify(original));
		expect(original.offered).toEqual(
			expect.arrayContaining([
				{ runsOnlyOn: "android", splitDatetime: false },
				expect.objectContaining({ splitDatetime: true }),
			]),
		);
		const offered = original.offered.find(({ splitDatetime }) => splitDatetime);
		if (!offered)
			throw new Error("The Android question should offer the disclosed split.");
		const split = await readForLane({ ...source, declaration: offered });
		if (split.kind !== "read") throw new Error(JSON.stringify(split));
		expect(split.firstPublish).toContain("date-and-time-questions-split");
		const clock = Object.values(split.doc.fields).find(
			({ id }) =>
				id === (capture.startsWith("worker") ? "seen_at" : "visit_at"),
		);
		expect(clock).toMatchObject({
			kind: "hidden",
			calculate: { kind: "date-coerce" },
		});
	},
);
