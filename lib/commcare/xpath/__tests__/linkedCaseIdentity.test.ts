import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { runValidation } from "@/lib/commcare/validator/runner";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	parseFormExpressionForSlot,
	projectFormExpression,
} from "@/lib/doc/expressionText";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { referencingSlotsOf } from "@/lib/doc/referenceIndex";
import {
	type BlueprintDoc,
	casePropertyTargetKey,
	type Uuid,
} from "@/lib/domain";
import {
	and,
	count,
	eq,
	ifExpr,
	literal,
	prop,
	term,
} from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import { expressionSlotValue } from "@/lib/domain/referenceSlots";
import { parseFormExpression } from "../expressionAst";

const CASES = "instance('casedb')/casedb/case";
const PARENT = `${CASES}[@case_id = #patient/case_id]/index/parent`;
const HOMES = testUuid("homes");

function calculation(id: string) {
	return { entity: "field", uuid: testUuid(id), slot: "calculate" } as const;
}

function cases(...where: Expression[]): Expression {
	return { kind: "cases", source: "casedb", where };
}

// Build the saved trees directly. Parsing the fixture would silently replace
// the patient qualifiers as soon as the parser learned to follow the link.
const parent: Expression = {
	kind: "project",
	of: cases(
		eq(prop("patient", "case_id"), {
			kind: "form-case",
			caseType: "patient",
			property: "case_id",
		}),
	),
	value: { kind: "case-index", caseType: "patient", identifier: "parent" },
};
const rowId: Expression = {
	kind: "term",
	term: {
		kind: "repeat-row",
		repeat: HOMES,
		attribute: "id",
		spelling: "current",
	},
};

function villages(
	key: Expression,
	type: string,
	property = "village",
	value = "north",
) {
	return count({
		kind: "project",
		of: cases(
			eq(prop(type, "case_id"), key),
			eq(prop(type, property), literal(value)),
		),
		value: prop(type, property),
	});
}

const reads = [
	{ id: "direct", key: parent, source: PARENT },
	{ id: "repeated", key: rowId, source: "current()/../@id" },
];

function villageQuery(source: string) {
	return `count(${CASES}[@case_id = ${source}][village = 'north']/village)`;
}

// Grouping either attribute used to hide its equality from row inference.
// The saved tree has no parentheses, but keeps the missing qualifiers.
const patientIndex = {
	kind: "project",
	of: cases(
		eq({ kind: "case-row-type" }, { kind: "case-type", caseType: "patient" }),
	),
	value: { kind: "case-index", caseType: "patient", identifier: "parent" },
} satisfies Expression;
const groupedReads = [
	{
		group: "inner case type",
		id: "direct",
		test: `@case_id = ${CASES}[(@case_type) = 'patient']/index/parent`,
		key: {
			...patientIndex,
			value: { kind: "case-index", identifier: "parent" },
		},
	},
	{
		group: "outer case ID",
		id: "direct",
		test: `(@case_id) = ${CASES}[@case_type = 'patient']/index/parent`,
		key: patientIndex,
	},
	{
		group: "outer case ID in a repeat",
		id: "repeated",
		test: "(@case_id) = current()/../@id",
		key: rowId,
	},
] as const;

function savedCount(key: Expression, value = "north") {
	return count(
		cases(
			eq({ kind: "prop", property: "case_id" }, key),
			eq(prop("patient", "village"), literal(value)),
		),
	);
}

function groupedApp(id: string, key: Expression) {
	const slot = calculation(id);
	const doc = editDoc(savedApp(), (doc) => {
		const field = doc.fields[slot.uuid];
		const household = doc.caseTypes?.find((type) => type.name === "household");
		if (!household || field.kind !== "hidden")
			throw new Error("Missing household or calculation");
		household.properties = [];
		field.calculate = savedCount(key);
	});
	return { doc, slot, saved: calculated(doc, slot) };
}

/** The saved app with the Hidden Value `id` calculating `calculate`. */
function calculating(id: string, calculate: Expression) {
	const slot = calculation(id);
	const doc = editDoc(savedApp(), (doc) => {
		const field = doc.fields[slot.uuid];
		if (field.kind !== "hidden") throw new Error("Missing calculation");
		field.calculate = calculate;
	});
	return { doc, slot, saved: calculated(doc, slot) };
}

/** What the Hidden Value at `slot` calculates in `doc`. */
function calculated(doc: BlueprintDoc, slot: { uuid: Uuid }): Expression {
	const field = doc.fields[slot.uuid];
	if (field.kind !== "hidden" || field.calculate === undefined)
		throw new Error("Missing calculation");
	return field.calculate;
}

function savedApp(source: Expression = parent) {
	const village = { name: "village", label: "Village" };
	const hidden = (id: string, calculate: Expression) =>
		f({ kind: "hidden", uuid: testUuid(id), id, calculate });
	const total = count(cases(eq(prop("patient", "case_id"), parent)));
	return buildDoc({
		caseTypes: [
			{ name: "household", properties: [village] },
			{ name: "patient", parent_type: "household", properties: [village] },
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [
							hidden("total", total),
							hidden("direct", villages(parent, "patient")),
							f({
								kind: "repeat",
								id: "homes",
								uuid: HOMES,
								repeat_mode: "query_bound",
								data_source: { ids_query: source },
								children: [
									hidden("repeated", villages(rowId, "patient")),
									f({ kind: "text", id: "address", label: "Address" }),
								],
							}),
						],
					},
				],
			},
		],
	});
}

it("keeps the saved row while editing a sibling condition within a function argument", () => {
	const formula = (village: string, fallback = 0) =>
		ifExpr(
			eq(literal(1), literal(1)),
			count(
				cases(
					and(
						eq(prop("patient", "case_id"), parent),
						eq(prop("patient", "village"), literal(village)),
					),
				),
			),
			term(literal(fallback)),
		);
	const { doc, slot, saved } = calculating("direct", formula("north"));
	const printed = projectFormExpression(doc, slot, saved, new Map());
	expect(printed.unresolved).toEqual([]);
	const edited = parseFormExpressionForSlot(
		doc,
		slot,
		printed.text.replace("'north'", "'south'"),
		new Map(),
	);
	expect(edited.ok && edited.expression).toEqual(formula("south"));
	const both = parseFormExpressionForSlot(
		doc,
		slot,
		printed.text.replace("'north'", "'south'").replace("0)", "1)"),
		new Map(),
	);
	expect(both.ok && both.expression).toEqual(formula("south", 1));
});

it.each(reads)(
	"keeps the saved $id row when grouping the ID and editing a filter",
	({ id, key, source }) => {
		const doc = savedApp();
		const edited = parseFormExpressionForSlot(
			doc,
			calculation(id),
			villageQuery(source)
				.replace("@case_id", "(@case_id)")
				.replace("'north'", "'south'"),
			new Map(),
		);
		expect(edited.ok && edited.expression).toEqual(
			villages(key, "patient", "village", "south"),
		);
	},
);

it("keeps the saved ID when grouping consecutive row conditions", () => {
	const id = eq(prop("patient", "case_id"), parent);
	const place = eq(prop("patient", "village"), literal("north"));
	const open = eq(prop("patient", "status"), literal("open"));
	const { doc, slot } = calculating(
		"direct",
		count(cases(and(id, place, open))),
	);
	const edited = parseFormExpressionForSlot(
		doc,
		slot,
		`count(${CASES}[(@case_id = ${PARENT} and village = 'north') and @status = 'open'])`,
		new Map(),
	);
	expect(edited.ok && edited.expression).toEqual(
		count(cases(and(and(id, place), open))),
	);
});

it("keeps both saved queries in place while editing an if condition", () => {
	const formula = (value: number) =>
		ifExpr(
			eq(literal(value), literal(1)),
			villages(parent, "patient"),
			villages(parent, "patient"),
		);
	const { doc, slot, saved } = calculating("direct", formula(7));
	const printed = projectFormExpression(doc, slot, saved, new Map());
	expect(printed.unresolved).toEqual([]);
	const edited = parseFormExpressionForSlot(
		doc,
		slot,
		printed.text.replace("7", "8"),
		new Map(),
	);
	expect(edited.ok && edited.expression).toEqual(formula(8));
});

it("binds the full row again when a literal case ID is replaced by a link", () => {
	const { doc, slot, saved } = calculating(
		"direct",
		count(
			cases(
				eq({ kind: "prop", property: "case_id" }, literal("id")),
				eq({ kind: "prop", property: "status" }, literal("open")),
			),
		),
	);
	const printed = projectFormExpression(doc, slot, saved, new Map());
	expect(printed.unresolved).toEqual([]);
	const edited = parseFormExpressionForSlot(
		doc,
		slot,
		printed.text.replace("'id'", PARENT),
		new Map(),
	);
	expect(edited.ok && edited.expression).toEqual(
		count(
			cases(
				eq(prop("household", "case_id"), parent),
				eq(prop("household", "status"), literal("open")),
			),
		),
	);
});

describe("case queries keyed by an opening record", () => {
	const visitSelection = testUuid("chosen-visit");
	const selection = testUuid("chosen-member");
	const member = term({
		kind: "session-datum",
		datum: { kind: "form-selection", selection },
	});
	const slot = calculation("matching");
	const query = `${CASES}[@case_id = opening-record('Member')]`;

	// An opening record once supplied no type for @case_id. Only Visit
	// declared district, so the saved filter belongs to Visit.
	function saved(property = "district", value = "east") {
		return count(
			cases(
				eq({ kind: "prop", property: "case_id" }, member),
				eq(prop("visit", property), literal(value)),
			),
		);
	}

	function visitApp(calculate: Expression = saved()) {
		const columns = () =>
			caseListConfig([{ field: "case_name", header: "Name" }]);
		return buildDoc(
			{
				caseTypes: [
					{
						name: "visit",
						parent_type: "member",
						properties: [{ name: "district", label: "District" }],
					},
					{ name: "member", properties: [{ name: "zone", label: "Zone" }] },
				],
				modules: [
					{
						uuid: "members",
						name: "Members",
						caseType: "member",
						caseListConfig: columns(),
						forms: [
							{
								name: "Review",
								type: "followup",
								fields: [f({ kind: "text", id: "note", label: "Note" })],
							},
						],
					},
					{
						uuid: "visits",
						name: "Visits",
						caseType: "visit",
						caseListConfig: columns(),
						forms: [
							{
								uuid: "review-visit",
								name: "Review visit",
								type: "followup",
								fields: [
									f({
										kind: "hidden",
										uuid: slot.uuid,
										id: "matching",
										calculate,
									}),
									f({ kind: "text", id: "remarks", label: "Remarks" }),
								],
							},
						],
					},
				],
			},
			(doc) => {
				doc.forms[testUuid("review-visit")].caseSelections = [
					{
						uuid: visitSelection,
						name: "Visit",
						tag: "visit",
						caseType: "visit",
						source: { kind: "choose", module: testUuid("visits") },
					},
					{
						uuid: selection,
						name: "Member",
						tag: "member",
						caseType: "member",
						source: { kind: "choose", module: testUuid("members") },
					},
				];
			},
		);
	}

	it("keeps a saved Visit filter through reopening, editing and renaming while Member supplies the ID", () => {
		const doc = visitApp();
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const lookup = new Map();
		const stored = expressionSlotValue(doc, slot);
		if (!stored) throw new Error("Missing calculation");
		const printed = projectFormExpression(doc, slot, stored, lookup);
		expect(printed.unresolved).toEqual([]);
		expect(printed.text).toBe(`count(${query}[district = 'east'])`);
		const reopened = parseFormExpressionForSlot(
			doc,
			slot,
			printed.text,
			lookup,
		);
		expect(reopened.ok && reopened.expression).toEqual(saved());
		const edited = parseFormExpressionForSlot(
			doc,
			slot,
			printed.text.replace("'east'", "'west'"),
			lookup,
		);
		expect(edited.ok && edited.expression).toEqual(saved("district", "west"));
		const renamed = mutationCommitVerdict(
			doc,
			[
				{
					kind: "renameCaseProperties",
					referenceScope: "all" as const,
					renames: [{ caseType: "visit", from: "district", to: "region" }],
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(renamed.ok ? [] : renamed.findings).toEqual([]);
		expect(expressionSlotValue(renamed.nextDoc, slot)).toEqual(saved("region"));
	});

	it("keeps both saved Visit IDs when a later parent link supplied the row type", () => {
		const visitId = prop("visit", "case_id");
		const visitParent: Expression = {
			kind: "project",
			of: cases(
				eq({ kind: "case-row-type" }, { kind: "case-type", caseType: "visit" }),
				eq(visitId, {
					kind: "session-datum",
					datum: { kind: "form-selection", selection: visitSelection },
				}),
			),
			value: { kind: "case-index", caseType: "visit", identifier: "parent" },
		};
		const stored = count(cases(eq(visitId, member), eq(visitId, visitParent)));
		const doc = visitApp(stored);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const lookup = new Map();
		const printed = projectFormExpression(doc, slot, stored, lookup);
		expect(printed.unresolved).toEqual([]);
		expect(printed.text).toBe(
			`count(${query}[@case_id = ${CASES}[@case_type = 'visit'][@case_id = opening-record('Visit')]/index/parent])`,
		);
		const reopened = parseFormExpressionForSlot(
			doc,
			slot,
			printed.text,
			lookup,
		);
		expect(reopened.ok && reopened.expression).toEqual(stored);
	});

	it("rejects a Visit ID when only the Member selection supplies the row type", () => {
		const doc = visitApp(count(cases(eq(prop("visit", "case_id"), member))));
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toContainEqual(
			expect.objectContaining({
				location: expect.objectContaining({ fieldUuid: slot.uuid }),
				details: expect.objectContaining({ checkCode: "property-scope" }),
			}),
		);
	});

	it("binds a newly entered query to the chosen Member", () => {
		const parsed = parseFormExpression(`count(${query}[zone = 'east'])`, {
			doc: visitApp(),
			slot,
			lookup: new Map(),
		});
		expect(parsed.ok && parsed.expression).toEqual(
			count(
				cases(
					eq(prop("member", "case_id"), member),
					eq(prop("member", "zone"), literal("east")),
				),
			),
		);
	});
});

describe("saved linked-case identity", () => {
	it.each(reads)(
		"keeps an unqualified $id read on the linked case after its destination becomes unique",
		({ id, key, source }) => {
			const read = (village: string) =>
				count({
					kind: "project",
					of: cases(
						eq({ kind: "prop", property: "case_id" }, key),
						eq(
							{ kind: "restored-property", name: "village" },
							literal(village),
						),
					),
					value: { kind: "restored-property", name: "village" },
				});
			const { doc, slot } = calculating(id, read("north"));
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			const edited = parseFormExpressionForSlot(
				doc,
				slot,
				villageQuery(source).replace("'north'", "'south'"),
				new Map(),
			);
			expect(edited.ok && edited.expression).toEqual(read("south"));
		},
	);

	it("keeps a repeat's ID owner when the source projected an unqualified link", () => {
		const doc = savedApp({
			...patientIndex,
			value: { kind: "case-index", identifier: "parent" },
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const slot = calculation("repeated");
		const query = villageQuery("current()/../@id").replace(
			"'north'",
			"'south'",
		);
		const edited = parseFormExpressionForSlot(doc, slot, query, new Map());
		expect(edited.ok && edited.expression).toEqual(
			villages(rowId, "patient", "village", "south"),
		);
	});
	it.each(groupedReads)(
		"admits the unqualified ID saved with a grouped $group",
		({ id, key }) => {
			const { doc } = groupedApp(id, key);
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		},
	);

	it("admits and reopens the patient-qualified ID even in a count with no custom property", () => {
		const doc = savedApp();
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const slot = calculation("total");
		const source = `count(${CASES}[@case_id = ${PARENT}])`;
		const parsed = parseFormExpressionForSlot(doc, slot, source, new Map());
		expect(parsed.ok && parsed.expression).toEqual(
			expressionSlotValue(doc, slot),
		);
	});

	it("keeps direct and repeated reads attached to the patient through a rename and edit", () => {
		const doc = savedApp();
		const patients = casePropertyTargetKey("patient", "village");
		const households = casePropertyTargetKey("household", "village");
		const renamed = casePropertyTargetKey("patient", "home_town");
		const verdict = mutationCommitVerdict(
			doc,
			[
				{
					kind: "renameCaseProperties",
					referenceScope: "all" as const,
					renames: [{ caseType: "patient", from: "village", to: "home_town" }],
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		const next = verdict.nextDoc;
		for (const { id, key, source } of reads) {
			const slot = calculation(id);
			const reopened = parseFormExpressionForSlot(
				doc,
				slot,
				villageQuery(source),
				new Map(),
			);
			expect(reopened.ok && reopened.expression).toEqual(
				villages(key, "patient"),
			);
			expect(referencingSlotsOf(doc, patients).get(slot.uuid)).toContain(
				"calculate",
			);
			expect(referencingSlotsOf(doc, households).has(slot.uuid)).toBe(false);
			expect(referencingSlotsOf(next, renamed).get(slot.uuid)).toContain(
				"calculate",
			);
			const saved = expressionSlotValue(next, slot);
			if (!saved) throw new Error(`Missing calculation for ${id}`);
			expect(saved).toEqual(villages(key, "patient", "home_town"));
			const printed = projectFormExpression(next, slot, saved, new Map());
			expect(printed.unresolved).toEqual([]);
			const edited = parseFormExpressionForSlot(
				next,
				slot,
				printed.text.replace("'north'", "'south'"),
				new Map(),
			);
			expect(edited.ok && edited.expression).toEqual(
				villages(key, "patient", "home_town", "south"),
			);
		}
	});

	it("refuses a projection whose qualifier conflicts with the saved row", () => {
		const { doc, slot } = calculating(
			"direct",
			count({
				kind: "project",
				of: cases(eq(prop("patient", "case_id"), parent)),
				value: prop("household", "village"),
			}),
		);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toContainEqual(
			expect.objectContaining({
				location: expect.objectContaining({ fieldUuid: slot.uuid }),
				details: expect.objectContaining({ checkCode: "property-scope" }),
			}),
		);
	});
});

it.each(groupedReads)(
	"keeps a saved grouped $group through printing and a change to the village",
	({ id, key, test }) => {
		const { doc, slot, saved } = groupedApp(id, key);
		const lookup = new Map();
		const printed = projectFormExpression(doc, slot, saved, lookup);
		expect(printed.unresolved).toEqual([]);
		const reopened = parseFormExpressionForSlot(
			doc,
			slot,
			printed.text,
			lookup,
		);
		expect(reopened.ok && reopened.expression).toEqual(saved);
		const edited = parseFormExpressionForSlot(
			doc,
			slot,
			printed.text.replace("'north'", "'south'"),
			lookup,
		);
		expect(edited.ok && edited.expression).toEqual(savedCount(key, "south"));
		const regrouped = parseFormExpressionForSlot(
			doc,
			slot,
			`count(${CASES}[${test}][village = 'south'])`,
			lookup,
		);
		expect(regrouped.ok && regrouped.expression).toEqual(
			savedCount(key, "south"),
		);
	},
);

it.each(groupedReads)(
	"follows the link to the household for a newly entered grouped $group",
	({ id, test }) => {
		const key = id === "direct" ? patientIndex : rowId;
		const parsed = parseFormExpression(
			`count(${CASES}[${test}][village = 'north'])`,
			{ doc: savedApp(), slot: calculation(id), lookup: new Map() },
		);
		expect(parsed.ok && parsed.expression).toEqual(
			count(
				cases(
					eq(prop("household", "case_id"), key),
					eq(prop("household", "village"), literal("north")),
				),
			),
		);
	},
);

it.each(reads)(
	"binds a new $id query to the household while keeping the index on the patient",
	({ id, key, source }) => {
		const doc = savedApp();
		const slot = calculation(id);
		const parsed = parseFormExpression(villageQuery(source), {
			doc,
			slot,
			lookup: new Map(),
		});
		expect(parsed.ok && parsed.expression).toEqual(villages(key, "household"));
	},
);
