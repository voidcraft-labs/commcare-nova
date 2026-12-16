import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	planCaseTypeRetirementOnRemove,
	planCaseTypeRetirementOnRetype,
} from "@/lib/doc/caseTypeRetirement";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { parseFormExpressionForSlot } from "@/lib/doc/expressionText";
import { planFieldCaseWrite } from "@/lib/doc/fieldCaseWriteMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { type Mutation, mutationSchema, type Uuid } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	collectTranslationUnits,
	hiddenSearchInputDef,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	eq,
	exists,
	formField,
	literal,
	now,
	ownerLocationAtLevel,
	prop,
	subcasePath,
	term,
} from "@/lib/domain/expression/builders";
import type { SlotContextRef } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import { assertAdmittedDoc } from "./admittedDoc";

const PATIENT = testUuid("retire-patient-module");
const VISIT = testUuid("retire-visit-module");
const PATIENT_FORM = testUuid("retire-patient-form");
const VISIT_FORM = testUuid("retire-visit-form");
const SUMMARY = testUuid("retire-summary");

function expressionForSlot(
	doc: BlueprintDoc,
	slot: SlotContextRef,
	source: string,
) {
	const parsed = parseFormExpressionForSlot(doc, slot, source, "unavailable");
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
	if (parsed.expression === undefined)
		throw new Error("Expected an expression");
	return parsed.expression;
}

function fixture(): BlueprintDoc {
	const doc = buildDoc({
		appName: "Clinic",
		caseTypes: [
			{ name: "patient", properties: [{ name: "village", label: "Village" }] },
			{
				name: "visit",
				properties: [
					{ name: "case_name", label: "Name" },
					{ name: "visit_note", label: "Visit note" },
					{ name: "summary", label: "Summary" },
				],
			},
		],
		modules: [
			{
				uuid: PATIENT,
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: PATIENT_FORM,
						name: "Review patient",
						type: "followup",
						fields: [
							f({
								uuid: SUMMARY,
								kind: "text",
								id: "summary",
								label: "Summary",
							}),
						],
					},
				],
			},
			{
				uuid: VISIT,
				name: "Visits",
				caseType: "visit",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: VISIT_FORM,
						name: "Record visit",
						type: "followup",
						fields: [
							f({
								kind: "text",
								id: "case_name",
								caseWrite: { caseType: "visit", property: "case_name" },
							}),
						],
					},
				],
			},
		],
	});
	assertAdmittedDoc(doc);
	return doc;
}
/** The patient form with a question that names a new visit beneath the
 *  patient, through the one "Saves to" planner. */
function withChildVisit(doc: BlueprintDoc, nameUuid: Uuid): BlueprintDoc {
	const added = commit(doc, [
		{
			kind: "addField",
			parentUuid: PATIENT_FORM,
			field: {
				uuid: nameUuid,
				id: "visit_name",
				kind: "text",
				label: proseText("Visit name"),
			},
		},
	]);
	return savesToVisit(added, nameUuid, "case_name");
}

function savesToVisit(
	doc: BlueprintDoc,
	fieldUuid: Uuid,
	property: string,
): BlueprintDoc {
	const plan = planFieldCaseWrite(doc, fieldUuid, {
		caseType: "visit",
		property,
	});
	if (!plan.ok) throw new Error(plan.message);
	return commit(doc, plan.mutations);
}

function commit(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
): BlueprintDoc {
	const result = mutationCommitVerdict(
		doc,
		mutations.map((mutation) =>
			mutationSchema.parse(JSON.parse(JSON.stringify(mutation))),
		),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!result.ok) throw new Error(JSON.stringify(result.findings));
	return result.nextDoc;
}
function remove(doc: BlueprintDoc, moduleUuid = VISIT) {
	assertAdmittedDoc(doc);
	const plan = planCaseTypeRetirementOnRemove(doc, moduleUuid);
	if (plan.kind === "retire") {
		const next = commit(doc, [
			{ kind: "removeModule", uuid: moduleUuid },
			...plan.mutations,
		]);
		expect(next.modules[moduleUuid]).toBeUndefined();
		expect(
			next.caseTypes?.some((type) => type.name === plan.caseType) ?? false,
		).toBe(false);
	}
	return plan;
}
function blocked(doc: BlueprintDoc, moduleUuid = VISIT) {
	const plan = remove(doc, moduleUuid);
	if (plan.kind !== "blocked") throw new Error("expected reference blocker");
	expect(plan.userMessage).toContain("Update or remove");
	return plan;
}
function parent(doc: BlueprintDocShape, child: string, parent: string) {
	const type = doc.caseTypes?.find((type) => type.name === child);
	if (!type) throw new Error("missing case type");
	type.parent_type = parent;
}

describe("case type retirement from admitted workflows", () => {
	it("retires the last module's record and preserves unrelated modules and fields", () => {
		const doc = fixture();
		const plan = remove(doc);
		expect(plan).toEqual({
			kind: "retire",
			caseType: "visit",
			mutations: [{ kind: "retireCaseType", caseType: "visit" }],
		});
	});
	it.each(["fixedRetypeGuardType", "skippedRetypeGuardType"] as const)(
		"keeps a type referenced by a saved guard (%s)",
		(guardType) => {
			const doc = editDoc(fixture(), (doc) => {
				doc.forms[PATIENT_FORM].caseOperations = [
					{
						uuid: testUuid("retire-guarded-type"),
						id: "guarded_type",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						retype: "patient",
						retypeCondition: eq(formField(SUMMARY), literal("yes")),
						placement: {
							kind: "save-to-case",
							path: ["guarded_type"],
							keepRetypeKeyGuard: true,
							[guardType]: "visit",
						},
					},
				];
			});
			expect(planCaseTypeRetirementOnRemove(doc, VISIT)).toMatchObject({
				kind: "blocked",
				caseType: "visit",
			});
		},
	);
	it("leaves the record when another module still manages the type", () => {
		const doc = editDoc(fixture(), (doc) => {
			const other = testUuid("retire-other-visit");
			doc.modules[other] = {
				uuid: other,
				id: "more_visits",
				name: "More visits",
				caseType: "visit",
				caseListMenuItem: {},
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
			};
			doc.moduleOrder.push(other);
			doc.formOrder[other] = [];
		});
		expect(remove(doc)).toEqual({ kind: "none" });
		const next = commit(doc, [{ kind: "removeModule", uuid: VISIT }]);
		expect(next.caseTypes?.map((type) => type.name)).toEqual([
			"patient",
			"visit",
		]);
	});
	it("canonicalizes the last record to null while a survey remains", () => {
		const doc = buildDoc({
			caseTypes: [{ name: "visit", properties: [] }],
			modules: [
				{
					uuid: VISIT,
					name: "Visits",
					caseType: "visit",
					caseListMenuItem: {},
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
				},
				{
					name: "Survey",
					forms: [
						{
							name: "Feedback",
							type: "survey",
							fields: [{ kind: "text", id: "feedback" }],
						},
					],
				},
			],
		});
		const plan = remove(doc);
		if (plan.kind !== "retire") throw new Error("expected retirement");
		expect(
			commit(doc, [{ kind: "removeModule", uuid: VISIT }, ...plan.mutations])
				.caseTypes,
		).toBeNull();
	});
	it("ignores absent module identities and case-free modules", () => {
		const doc = buildDoc({
			modules: [
				{
					uuid: PATIENT,
					name: "Survey",
					forms: [
						{
							name: "Feedback",
							type: "survey",
							fields: [{ kind: "text", id: "feedback" }],
						},
					],
				},
			],
		});
		assertAdmittedDoc(doc);
		expect(planCaseTypeRetirementOnRemove(doc, PATIENT)).toEqual({
			kind: "none",
		});
		expect(planCaseTypeRetirementOnRemove(doc, testUuid("absent"))).toEqual({
			kind: "none",
		});
	});
	it("names the remaining child record that requires the retiring parent", () => {
		const doc = editDoc(fixture(), (doc) => {
			parent(doc, "visit", "patient");
		});
		expect(blocked(doc, PATIENT).references).toEqual([
			'case type "visit" declares "patient" as its parent',
		]);
	});
	it("names an automation that still targets the retiring type", () => {
		const uuid = testUuid("retire-automation");
		const doc = editDoc(fixture(), (doc) => {
			doc.automations = {
				[uuid]: {
					uuid,
					kind: "case-update",
					name: "Close visits",
					caseType: "visit",
					criteriaOperator: "all",
					criteria: [],
					setupOnlyCriteria: [],
					updates: [],
					closeCase: true,
				},
			};
			doc.automationOrder = [uuid];
		});
		expect(blocked(doc).references).toEqual([
			'automation "Close visits" uses the "visit" case type',
		]);
	});
	it("names independent case operations outside the removed module", () => {
		const doc = editDoc(fixture(), (doc) => {
			doc.forms[PATIENT_FORM].caseOperations = [
				...(doc.forms[PATIENT_FORM].caseOperations ?? []),
				{
					uuid: testUuid("retire-create-visit"),
					id: "create_visit",
					action: "create",
					caseType: "visit",
					target: { kind: "new" },
					name: term(literal("Visit")),
				},
			];
		});
		expect(blocked(doc).references).toEqual([
			'case operation "create_visit" in form "Review patient" (module "Patients") targets "visit"',
		]);
	});
	it("names both writers that create a child case in another module", () => {
		const doc = editDoc(fixture(), (doc) => {
			parent(doc, "visit", "patient");
		});
		const next = withChildVisit(doc, testUuid("retire-child-name"));
		const created = savesToVisit(next, SUMMARY, "summary");
		const create = created.forms[PATIENT_FORM].caseOperations?.find(
			(operation) => operation.action === "create",
		);
		expect(create).toMatchObject({ caseType: "visit" });
		const plan = blocked(created);
		// Both questions save to the one case the form creates, so the
		// operation that creates it is the one reference.
		expect(plan.references).toEqual([
			`case operation "${create?.id}" in form "Review patient" (module "Patients") targets "visit"`,
		]);
		expect(plan.userMessage).toContain(`case operation "${create?.id}"`);
	});
	it("names a write of the own case that saves through the retiring type", () => {
		const doc = editDoc(fixture(), (doc) => {
			parent(doc, "visit", "patient");
			const own = doc.forms[VISIT_FORM].caseOperations?.[0];
			if (own?.action !== "own")
				throw new Error("Record visit has no own case.");
			own.writes = [
				...(own.writes ?? []),
				{
					property: "village",
					value: term(formField(doc.fieldOrder[VISIT_FORM][0])),
					via: [{ identifier: "parent", throughCaseType: "patient" }],
				},
			];
		});
		const own = doc.forms[VISIT_FORM].caseOperations?.[0];
		assertAdmittedDoc(doc);
		expect(blocked(doc, PATIENT).references).toContain(
			`case operation "${own?.id}" in form "Record visit" (module "Visits") saves "village" through a "patient" case`,
		);
	});
	it("names typed XPath and prose reads of an ancestor case", () => {
		const doc = editDoc(fixture(), (doc) => {
			parent(doc, "patient", "visit");
		});
		const next = commit(doc, [
			{
				kind: "updateField",
				uuid: SUMMARY,
				targetKind: "text",
				patch: {
					relevant: expressionForSlot(
						doc,
						{ entity: "field", uuid: SUMMARY, slot: "relevant" },
						"#visit/case_name != ''",
					),
					label: {
						parts: [
							{ kind: "text", text: "Visit " },
							{ kind: "case-ref", caseType: "visit", property: "case_name" },
						],
					},
				},
			},
		]);
		const plan = blocked(next);
		expect(plan.references).toEqual([
			'case type "patient" declares "visit" as its parent',
			'field "summary" in form "Review patient" (module "Patients") references #visit/… in its "relevant" expression',
			'field "summary" in form "Review patient" (module "Patients") references #visit/… in its "label" text',
		]);
		expect(plan.userMessage).not.toContain("#visit/");
	});
	it("names a question whose hint shows a calculated value reading the retiring type", () => {
		const doc = editDoc(fixture(), (doc) => {
			parent(doc, "patient", "visit");
		});
		const next = commit(doc, [
			{
				kind: "updateField",
				uuid: SUMMARY,
				targetKind: "text",
				patch: {
					hint: {
						parts: [
							{
								kind: "value",
								expression: expressionForSlot(
									doc,
									{ entity: "field", uuid: SUMMARY, slot: "hint" },
									"concat(#visit/case_name, ' last')",
								),
							},
						],
					},
				},
			},
		]);
		expect(blocked(next).references).toEqual([
			'case type "patient" declares "visit" as its parent',
			'field "summary" in form "Review patient" (module "Patients") references #visit/… in its "hint" text',
		]);
	});
	it("names a type restriction nested inside a filtered case collection", () => {
		const doc = fixture();
		const relevant = expressionForSlot(
			doc,
			{ entity: "field", uuid: SUMMARY, slot: "relevant" },
			"count(instance('casedb')/casedb/case[@case_type = 'visit'][case_name = 'Open']) > 0",
		);
		const next = commit(doc, [
			{
				kind: "updateField",
				uuid: SUMMARY,
				targetKind: "text",
				patch: { relevant },
			},
		]);
		expect(blocked(next).references).toEqual([
			'field "summary" in form "Review patient" (module "Patients") references #visit/… in its "relevant" expression',
		]);
	});
	it("names a newly created child record's typed session datum", () => {
		const doc = editDoc(fixture(), (doc) => {
			parent(doc, "visit", "patient");
		});
		const named = withChildVisit(doc, testUuid("retire-datum-child-name"));
		const next = commit(named, [
			{
				kind: "updateField",
				uuid: SUMMARY,
				targetKind: "text",
				patch: {
					relevant: eq(
						term({
							kind: "session-datum",
							datum: { kind: "new-child-case", caseType: "visit" },
						}),
						literal(""),
					),
				},
			},
		]);
		expect(blocked(next).references).toContain(
			'field "summary" in form "Review patient" (module "Patients") references #visit/… in its "relevant" expression',
		);
	});
	it("keeps selected-record datums attached to their module during a retype", () => {
		const doc = fixture();
		const fieldUuid = doc.fieldOrder[VISIT_FORM][0];
		const stopped = planFieldCaseWrite(doc, fieldUuid, null);
		if (!stopped.ok) throw new Error(stopped.message);
		const next = commit(doc, [
			...stopped.mutations,
			{
				kind: "updateField",
				uuid: fieldUuid,
				targetKind: "text",
				patch: {
					default_value: null,
					relevant: eq(
						term({
							kind: "session-datum",
							datum: { kind: "selected-case", module: VISIT },
						}),
						literal(""),
					),
				},
			},
		]);
		const plan = planCaseTypeRetirementOnRetype(next, VISIT, "patient");
		expect(plan.kind).toBe("retire");
		if (plan.kind !== "retire") throw new Error("Expected retirement");
		const retyped = commit(next, [
			{ kind: "updateModule", uuid: VISIT, patch: { caseType: "patient" } },
			...plan.mutations,
		]);
		const beforeField = next.fields[fieldUuid];
		const retypedField = retyped.fields[fieldUuid];
		if (beforeField?.kind !== "text" || retypedField?.kind !== "text")
			throw new Error(
				"Expected the text question to survive the module retype",
			);
		expect(retypedField.relevant).toEqual(beforeField.relevant);
	});
	it("names a case-list relation filter and a search input's child relation", () => {
		const doc = editDoc(fixture(), (doc) => {
			parent(doc, "visit", "patient");
			const config = doc.modules[PATIENT].caseListConfig;
			if (!config) throw new Error("missing list");
			config.filter = exists(subcasePath("parent", "visit"));
			config.searchInputs = [
				simpleSearchInputDef(
					testUuid("retire-search"),
					"visit_name",
					"Visit name",
					"text",
					"case_name",
					{ via: subcasePath("parent", "visit") },
				),
			];
		});
		const plan = blocked(doc);
		expect(plan.references).toEqual([
			'the case-list filter on module "Patients" reads a "visit" property',
			'search input "visit_name" on module "Patients" walks through "visit"',
		]);
		expect(plan.userMessage).toContain("Cases available");
		expect(plan.userMessage).toContain('search field "Visit name"');
	});
	it("names a selected-case read that would survive a module retype", () => {
		const doc = editDoc(fixture(), (doc) => {
			doc.forms[VISIT_FORM].displayCondition = eq(
				prop("visit", "case_name"),
				literal("open"),
			);
		});
		assertAdmittedDoc(doc);
		const plan = planCaseTypeRetirementOnRetype(doc, VISIT, "patient");
		if (plan.kind !== "blocked") throw new Error("expected blocker");
		expect(plan.references).toContain(
			'form "Record visit" (module "Visits") reads a "visit" property in its "form_display_condition" condition',
		);
	});
	it("names an owner-to-place hop that reads the current owner during retype", () => {
		const doc = editDoc(fixture(), (doc) => {
			const region = testUuid("retire-region"),
				facility = testUuid("retire-facility");
			doc.organizationLevels = {
				[region]: {
					uuid: region,
					code: "region",
					name: "Region",
					caseFlow: { workers: "none", ownsCases: true },
					addressBook: { reach: "own-branch" },
				},
				[facility]: {
					uuid: facility,
					code: "facility",
					name: "Facility",
					parentLevelUuid: region,
					caseFlow: {
						workers: "assigned",
						ownsCases: true,
						descendantCases: { kind: "none" },
					},
					addressBook: { reach: "shared-branch", fromLevelUuid: region },
				},
			};
			doc.organizationLevelOrder = [region, facility];
			doc.forms[VISIT_FORM].caseOperations = [
				...(doc.forms[VISIT_FORM].caseOperations ?? []),
				{
					uuid: testUuid("retire-owner-operation"),
					id: "reverse_owner",
					action: "update",
					caseType: "visit",
					target: { kind: "session" },
					owner: term(ownerLocationAtLevel(facility, "visit")),
				},
			];
		});
		assertAdmittedDoc(doc);
		const plan = planCaseTypeRetirementOnRetype(doc, VISIT, "patient");
		if (plan.kind !== "blocked") throw new Error("expected blocker");
		expect(plan.references).toContain(
			'case operation "reverse_owner" in form "Record visit" (module "Visits") derives its owner from "visit"',
		);
	});

	it("permits retirement past a hidden search value that reads no case data", () => {
		const doc = editDoc(fixture(), (doc) => {
			const config = doc.modules[PATIENT].caseListConfig;
			if (!config) throw new Error("missing list");
			config.searchInputs = [
				hiddenSearchInputDef(
					testUuid("retire-search-time"),
					"search_time",
					"Search time",
					now(),
				),
			];
		});
		expect(remove(doc).kind).toBe("retire");
	});
	it("excludes actual typed references inside the module being removed", () => {
		const doc = fixture();
		const fieldUuid = doc.fieldOrder[VISIT_FORM][0];
		const next = commit(doc, [
			{
				kind: "updateField",
				uuid: fieldUuid,
				targetKind: "text",
				patch: {
					label: {
						parts: [
							{ kind: "case-ref", caseType: "visit", property: "case_name" },
						],
					},
				},
			},
		]);
		expect(remove(next).kind).toBe("retire");
	});
	it("blocks a module retype while its own surviving fields still name the old type", () => {
		const doc = fixture();
		assertAdmittedDoc(doc);
		const plan = planCaseTypeRetirementOnRetype(doc, VISIT, "patient");
		expect(plan.kind).toBe("blocked");
		if (plan.kind !== "blocked") throw new Error("expected reference blocker");
		expect(plan.references).toEqual([
			'field "case_name" in form "Record visit" (module "Visits") references #visit/… in its "default_value" expression',
		]);
		expect(planCaseTypeRetirementOnRetype(doc, VISIT, "visit")).toEqual({
			kind: "none",
		});
	});
	it.each(["patient", undefined])(
		"retires an unused old record during a survey module change to %s",
		(nextType) => {
			const doc = buildDoc({
				caseTypes: [
					{ name: "visit", properties: [] },
					{ name: "patient", properties: [] },
				],
				modules: [
					{
						uuid: VISIT,
						name: "Survey",
						caseType: "visit",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								name: "Feedback",
								type: "survey",
								fields: [{ kind: "text", id: "feedback" }],
							},
						],
					},
				],
			});
			assertAdmittedDoc(doc);
			const plan = planCaseTypeRetirementOnRetype(doc, VISIT, nextType);
			if (plan.kind !== "retire") throw new Error("expected retirement");
			const next = commit(doc, [
				{
					kind: "updateModule",
					uuid: VISIT,
					patch: {
						caseType: nextType ?? null,
						...(nextType === undefined ? { caseListConfig: null } : {}),
					},
				},
				...plan.mutations,
			]);
			expect(next.modules[VISIT].caseType).toBe(nextType);
			expect(next.caseTypes?.map((type) => type.name)).toEqual(["patient"]);
		},
	);
});

describe("a case type only a translation names", () => {
	const GREET = testUuid("retire-translated-greet");
	function withSpanishLabel(): BlueprintDoc {
		const doc = commit(
			buildDoc({
				caseTypes: [
					{ name: "visit", properties: [] },
					{ name: "patient", properties: [] },
				],
				modules: [
					{
						uuid: VISIT,
						name: "Visits",
						caseType: "visit",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								uuid: VISIT_FORM,
								name: "Record visit",
								type: "followup",
								fields: [
									f({
										uuid: GREET,
										kind: "label",
										id: "greet",
										label: "Hello",
									}),
								],
							},
						],
					},
				],
			}),
			[{ kind: "addLanguage", language: { language: "spa" }, wireCode: "es" }],
		);
		const unit = collectTranslationUnits(doc).find(
			(one) =>
				one.owner.kind === "field" &&
				one.owner.fieldUuid === GREET &&
				one.role === "field-label",
		);
		if (unit === undefined) throw new Error("Missing the label's unit.");
		expect(planCaseTypeRetirementOnRetype(doc, VISIT, "patient").kind).toBe(
			"retire",
		);
		return commit(doc, [
			{
				kind: "setTranslation",
				language: "spa",
				unitId: unit.id,
				entry: {
					value: {
						parts: [
							{ kind: "text", text: "Hola " },
							{ kind: "case-ref", caseType: "visit", property: "case_name" },
						],
					},
					valueMode: "independent-values",
					sourceFingerprint: unit.sourceFingerprint,
					origin: "human",
					review: "reviewed",
					translatedFrom: "eng",
				},
			},
		]);
	}

	it("blocks the retype and names the language whose text reads it", () => {
		const plan = planCaseTypeRetirementOnRetype(
			withSpanishLabel(),
			VISIT,
			"patient",
		);
		expect(plan.kind).toBe("blocked");
		if (plan.kind !== "blocked") throw new Error("expected reference blocker");
		expect(plan.references).toEqual([
			'field "greet" in form "Record visit" (module "Visits") references #visit/… in its "label" text in Español',
		]);
	});
});
