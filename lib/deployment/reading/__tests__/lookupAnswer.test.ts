import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { underMeter, type WorkKind, WorkMeter } from "@/lib/commcare/workMeter";
import {
	CLOSED_FIELD,
	FORM,
	HELD,
	heldClosed,
	historicalOpening,
	PHONE_FIELD,
	SECOND_CLOSED_FIELD,
	SECOND_FORM,
	SECOND_HELD,
} from "@/lib/doc/__tests__/heldReservedNameFixture";
import {
	evaluatePreparedMutationCandidate,
	prepareMutationCandidate,
} from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { emptyBlueprintDoc } from "@/lib/doc/scaffolds";
import type { BlueprintDoc, Expression, Uuid } from "@/lib/domain";
import {
	eq,
	formField,
	ifExpr,
	literal,
	matchAll,
	tableColumn,
	tableLookup,
	term,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { parseLookupRevision } from "@/lib/lookup/schema";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { canonicalLookupTable } from "../../hqResourceBaseline";
import { joinedConstructionCandidate } from "../acceptance";
import { lookupAnswerDigest } from "../lookupAnswer";
import { assembleReadingProjectData, underTableChoices } from "../projectData";
import {
	broughtInLookupColumnId,
	broughtInLookupTableId,
} from "../projectData/lookupIds";

const readingId = "019a7f3c-2b1d-7e40-8a9b-0c1d2e3f4a5b";
const revision = parseLookupRevision("1");

function days(tag: string, dataType: "text" | "date") {
	const id = broughtInLookupTableId("app", readingId, tag);
	const column = broughtInLookupColumnId("app", readingId, tag, "day");
	return {
		id,
		name: tag,
		tag,
		definitionRevision: revision,
		rowsRevision: revision,
		columns: [{ id: column, wireName: "day", label: "Day", dataType }],
	};
}

function reviewDays(extra: readonly ReturnType<typeof days>[] = []) {
	const history = days("history", "text");
	const visits = days("visits", "date");
	const definitions = [history, visits, ...extra];
	const data = assembleReadingProjectData({
		origin: { server: "india", domain: "clinic" },
		appId: "app",
		readingId,
		tablesReadAt: new Date(0),
		tables: definitions.map(({ id, tag }) => {
			const table = {
				id: id.replaceAll("-", ""),
				tag,
				isGlobal: true,
				fields: ["day"],
				fieldProperties: { day: [] },
				itemAttributes: [],
			};
			return {
				kind: "read",
				table,
				rows: [],
				canonical: canonicalLookupTable(table, []),
			};
		}),
		hqTags: definitions.map(({ tag }) => tag),
		project: {
			projectId: "project",
			projectRevision: revision,
			definitions,
			rowsByTable: Object.fromEntries(definitions.map(({ id }) => [id, []])),
			apps: {},
			siblings: [],
			mayAdminister: true,
		},
		measured: new Map(),
		places: null,
		placesUnread: null,
	});
	const answered = underTableChoices(data, { visits: "use-project" });
	return { history, visits, data, answered };
}

const digest = (value: BlueprintDoc) =>
	canonicalJsonDigest(toPersistableDoc(value));

it("checks a new Hidden Value against the empty app when the reader adds a platform choice", () => {
	const history = days("history", "text");
	const incoming = editDoc(
		historicalOpening(term(formField(CLOSED_FIELD)), false),
		(draft) => {
			draft.fields[CLOSED_FIELD] = {
				kind: "hidden",
				uuid: CLOSED_FIELD,
				id: "patient_day",
				calculate: tableLookup(history.id, history.columns[0].id, matchAll()),
			};
		},
	);
	const empty = emptyBlueprintDoc(incoming.appId);
	const built = prepareMutationCandidate(
		empty,
		admitMutationBatch(diffDocsToMutations(empty, incoming)),
	);
	const joined = joinedConstructionCandidate(
		built,
		admitMutationBatch([
			{ kind: "setAppSettings", settings: { runsOnlyOn: "android" } },
		]),
	);
	if (!joined) throw new Error("Expected to reuse the prepared app.");
	const result = evaluatePreparedMutationCandidate(joined, {
		kind: "available",
		projectId: "project",
		projectRevision: revision,
		definitions: [history],
	});
	expect(result).toMatchObject({
		ok: false,
		findings: [
			{
				code: "CASE_OPERATION_EXPRESSION_TYPE",
				details: { property: "date_opened", reason: "opening-day-column" },
			},
		],
	});
});

it("accepts the chosen opening day beside an older unmarked Hidden Value without changing that write", () => {
	const { history, visits, data, answered } = reviewDays();
	// An older edit saved the patient's opening day without a mark. Only
	// the new visit's Save to Case block depends on the person's choice.
	const visitId = testUuid("new-visit");
	const doc = editDoc(
		historicalOpening(term(formField(CLOSED_FIELD)), false),
		(draft) => {
			draft.fields[CLOSED_FIELD] = {
				kind: "hidden",
				uuid: CLOSED_FIELD,
				id: "patient_day",
				calculate: tableLookup(history.id, history.columns[0].id, matchAll()),
			};
			const operations = draft.forms[FORM].caseOperations;
			const patient = operations?.find((op) => op.uuid === HELD);
			if (!operations || !patient)
				throw new Error("Missing the patient's update.");
			patient.placement = { kind: "save-to-case", path: ["review"] };
			draft.caseTypes = [
				...(draft.caseTypes ?? []),
				{ name: "visit", properties: [] },
			];
			operations.push({
				uuid: visitId,
				id: "visit",
				action: "create",
				caseType: "visit",
				target: { kind: "new" },
				name: term(formField(PHONE_FIELD)),
				placement: { kind: "save-to-case", path: ["visit"] },
				writes: [
					{
						property: "date_opened",
						value: tableLookup(visits.id, visits.columns[0].id, matchAll()),
						reservedName: true,
					},
				],
			});
		},
	);

	const compare = (candidate: BlueprintDoc) =>
		lookupAnswerDigest(digest(candidate), answered, { doc, data, digest });
	const opening = (candidate: Pick<BlueprintDoc, "forms">, uuid: Uuid) => {
		const write = candidate.forms[FORM].caseOperations?.find(
			(op) => op.uuid === uuid,
		)?.writes?.[0];
		if (!write) throw new Error("Missing the opening day.");
		return write;
	};
	const expected = editDoc(doc, (draft) => {
		delete opening(draft, visitId).reservedName;
	});
	expect(compare(expected)).toBe(digest(doc));

	const remarked = editDoc(expected, (draft) => {
		opening(draft, HELD).reservedName = "lookup";
	});
	expect(compare(remarked)).toBeNull();
	const renamed = editDoc(expected, (draft) => {
		draft.fields[PHONE_FIELD].id = "other_number";
	});
	expect(compare(renamed)).toBeNull();
});

it.each([false, true])(
	"checks a second form that reads only the case property saved beside Date opened (reader first %s)",
	(readerFirst) => {
		const { visits, data, answered } = reviewDays();
		const source = heldClosed({ secondForm: true });
		const forms = [
			{ form: FORM, operation: HELD, field: CLOSED_FIELD },
			{ form: SECOND_FORM, operation: SECOND_HELD, field: SECOND_CLOSED_FIELD },
		];
		const writer = readerFirst ? SECOND_FORM : FORM;
		const app = (markWriter: boolean, markReader: boolean) =>
			editDoc(source, (draft) => {
				draft.caseTypes?.[0].properties.push({
					name: "stamp",
					label: proseText("Stamp"),
				});
				for (const { form, operation, field } of forms) {
					const writesStamp = form === writer;
					draft.fields[field] = {
						uuid: field,
						kind: "hidden",
						id: "answer",
						answerType: "untyped",
						calculate: writesStamp
							? tableLookup(visits.id, visits.columns[0].id, matchAll())
							: term({
									kind: "form-case",
									caseType: "patient",
									property: "stamp",
								}),
					};
					const save = draft.forms[form].caseOperations?.find(
						(op) => op.uuid === operation,
					);
					if (!save) throw new Error("Missing the case update.");
					save.placement = {
						kind: "save-to-case",
						path: ["nova_operations", save.id],
					};
					const value = term(formField(field));
					const marked = writesStamp ? markWriter : markReader;
					save.writes = [
						{
							property: "date_opened",
							value,
							...(marked && { reservedName: "lookup" as const }),
						},
						...(writesStamp ? [{ property: "stamp", value }] : []),
					];
				}
			});
		// HQ's Text column reaches both opening days, one through stamp.
		// Choosing Date makes stamp the answer's second ordinary save.
		// It still receives the submitted day, so both marks must clear.
		const doc = app(true, true);
		const compare = (candidate: BlueprintDoc) =>
			lookupAnswerDigest(digest(candidate), answered, { doc, data, digest });
		expect(compare(app(false, false))).toBe(digest(doc));
		expect(compare(app(false, true))).toBeNull();
		expect(compare(app(true, false))).toBeNull();
		expect(compare(doc)).toBeNull();
	},
);

it.each(["directly", "through a condition"] as const)(
	"checks Date opened when the selected table is read only by another form saving a case property (%s)",
	(read) => {
		const { history, visits, data, answered } = reviewDays([
			days("calendar", "date"),
		]);
		// The form reader returns an unfiltered lookup as the first row's column.
		const first = (table: typeof visits): Expression => ({
			kind: "project",
			of: {
				kind: "table-rows",
				tableId: table.id,
				where: [term(literal(1))],
			},
			value: tableColumn(table.id, table.columns[0].id),
		});
		const stamp = term({
			kind: "form-case",
			caseType: "patient",
			property: "stamp",
		});
		const doc = editDoc(heldClosed({ secondForm: true }), (draft) => {
			draft.caseTypes?.[0].properties.push({
				name: "stamp",
				label: proseText("Stamp"),
			});
			draft.fields[CLOSED_FIELD] = {
				uuid: CLOSED_FIELD,
				id: "visit_day",
				kind: "hidden",
				answerType: "untyped",
				calculate: first(visits),
			};
			draft.fields[SECOND_CLOSED_FIELD] = {
				uuid: SECOND_CLOSED_FIELD,
				id: "opening_day",
				kind: "hidden",
				answerType: "untyped",
				calculate:
					read === "directly"
						? stamp
						: ifExpr(eq(first(history), literal("x")), stamp, stamp),
			};
			const writer = draft.forms[FORM].caseOperations?.find(
				(op) => op.uuid === HELD,
			);
			const reader = draft.forms[SECOND_FORM].caseOperations?.find(
				(op) => op.uuid === SECOND_HELD,
			);
			if (!writer || !reader) throw new Error("Missing the case updates.");
			writer.placement = {
				kind: "save-to-case",
				path: ["nova_operations", writer.id],
			};
			writer.writes = [
				{ property: "stamp", value: term(formField(CLOSED_FIELD)) },
			];
			reader.placement = {
				kind: "save-to-case",
				path: ["nova_operations", reader.id],
			};
			reader.writes = [
				{
					property: "date_opened",
					value: term(formField(SECOND_CLOSED_FIELD)),
					reservedName: "lookup",
				},
			];
		});
		// Both formulas return stamp. Visits supplies Text in HQ and Date
		// in the Project. History can only choose between identical branches.
		const expected = editDoc(doc, (draft) => {
			const opening = draft.forms[SECOND_FORM].caseOperations?.find(
				(op) => op.uuid === SECOND_HELD,
			)?.writes?.[0];
			if (!opening) throw new Error("Missing the opening day.");
			delete opening.reservedName;
		});
		const compare = (candidate: BlueprintDoc, choice = answered) =>
			lookupAnswerDigest(digest(candidate), choice, { doc, data, digest });
		const reviewed = digest(doc);
		expect(compare(expected)).toBe(reviewed);
		expect(compare(doc)).toBeNull();

		// Another Date column changes type without changing what supplies stamp.
		const calendarOnly = underTableChoices(data, { calendar: "use-project" });
		expect(compare(doc, calendarOnly)).toBe(reviewed);
		expect(compare(expected, calendarOnly)).not.toBe(reviewed);
		const both = underTableChoices(data, {
			visits: "use-project",
			calendar: "use-project",
		});
		expect(compare(expected, both)).toBe(reviewed);
		expect(compare(doc, both)).toBeNull();
	},
);

it("projects both table choices together for every form using the same Date column", () => {
	const { visits, data, answered } = reviewDays();
	class ProjectionMeter extends WorkMeter {
		proposals = 0;
		override charge(kind: WorkKind, units: number) {
			if (kind === "propose") this.proposals++;
			super.charge(kind, units);
		}
	}
	const proposals = (count: number) => {
		const doc = buildDoc(
			{
				caseTypes: [{ name: "patient", properties: [] }],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						forms: Array.from({ length: count }, (_, index) => ({
							name: `Visit ${index}`,
							type: "followup" as const,
						})),
					},
				],
			},
			(draft) => {
				for (const form of Object.values(draft.forms)) {
					form.caseOperations = [
						{
							uuid: testUuid(`day-${form.uuid}`),
							id: "review",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							placement: { kind: "save-to-case", path: ["review"] },
							writes: [
								{
									property: "date_opened",
									value: tableLookup(
										visits.id,
										visits.columns[0].id,
										matchAll(),
									),
									reservedName: true,
								},
							],
						},
					];
				}
			},
		);
		const expected = editDoc(doc, (draft) => {
			for (const form of Object.values(draft.forms)) {
				const write = form.caseOperations?.find((op) => op.id === "review")
					?.writes?.[0];
				if (!write) throw new Error("Missing the opening day.");
				delete write.reservedName;
			}
		});
		const meter = new ProjectionMeter({ limit: Infinity });
		const resolved = underMeter(meter, () =>
			lookupAnswerDigest(digest(expected), answered, { doc, data, digest }),
		);
		expect(resolved).toBe(digest(doc));
		return meter.proposals;
	};
	const one = proposals(1);
	expect(one).toBeGreaterThan(0);
	expect(proposals(12)).toBe(one);
});
