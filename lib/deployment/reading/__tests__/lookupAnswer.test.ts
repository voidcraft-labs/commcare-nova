import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	CLOSED_FIELD,
	FORM,
	HELD,
	historicalOpening,
	PHONE_FIELD,
} from "@/lib/doc/__tests__/heldReservedNameFixture";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import {
	formField,
	matchAll,
	tableLookup,
	term,
} from "@/lib/domain/expression";
import { parseLookupRevision } from "@/lib/lookup/schema";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { canonicalLookupTable } from "../../hqResourceBaseline";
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

it("accepts the chosen opening day beside an older unmarked Hidden Value without changing that write", () => {
	const history = days("history", "text");
	const visits = days("visits", "date");
	const definitions = [history, visits];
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
			rowsByTable: { [history.id]: [], [visits.id]: [] },
			apps: {},
			siblings: [],
			mayAdminister: true,
		},
		measured: new Map(),
		places: null,
		placesUnread: null,
	});
	const answered = underTableChoices(data, { visits: "use-project" });

	// An older edit saved the patient's opening day without a mark. Only
	// the new visit's Save to Case block depends on the person's choice.
	const doc = historicalOpening(term(formField(CLOSED_FIELD)), false);
	doc.fields[CLOSED_FIELD] = {
		kind: "hidden",
		uuid: CLOSED_FIELD,
		id: "patient_day",
		calculate: tableLookup(history.id, history.columns[0].id, matchAll()),
	};
	const operations = doc.forms[FORM].caseOperations;
	const patient = operations?.find((op) => op.uuid === HELD);
	if (!operations || !patient) throw new Error("Missing the patient's update.");
	patient.placement = { kind: "save-to-case", path: ["review"] };
	doc.caseTypes = [...(doc.caseTypes ?? []), { name: "visit", properties: [] }];
	const visitId = testUuid("new-visit");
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

	const digest = (value: BlueprintDoc) =>
		canonicalJsonDigest(toPersistableDoc(value));
	const compare = (candidate: BlueprintDoc) =>
		lookupAnswerDigest(digest(candidate), answered, { doc, data, digest });
	const opening = (candidate: BlueprintDoc, uuid: Uuid) => {
		const write = candidate.forms[FORM].caseOperations?.find(
			(op) => op.uuid === uuid,
		)?.writes?.[0];
		if (!write) throw new Error("Missing the opening day.");
		return write;
	};
	const expected = structuredClone(doc);
	delete opening(expected, visitId).reservedName;
	expect(compare(expected)).toBe(digest(doc));

	const remarked = structuredClone(expected);
	opening(remarked, HELD).reservedName = "lookup";
	expect(compare(remarked)).toBeNull();
	const renamed = structuredClone(expected);
	renamed.fields[PHONE_FIELD].id = "other_number";
	expect(compare(renamed)).toBeNull();
});
