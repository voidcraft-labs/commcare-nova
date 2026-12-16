/**
 * Reference index — build, queries, and the per-mutation maintenance
 * behaviors with non-obvious correctness rules:
 *
 *   - identity keying (form-local refs name the leaf UUID, case references
 *     name their authored type, and relational properties name the destination);
 *   - the declarations index (case-property peers + form-scoped id
 *     holders) and the close-condition unique-holder rule;
 *   - resolution-context maintenance: an add that makes a previously
 *     dangling `#form/…` ref resolve, and a module case-type change
 *     re-keying contextual refs — both at-a-distance shifts where the
 *     carrier itself was never touched.
 *
 * The standing incremental ≡ rebuild proof lives in
 * `referenceIndex.fuzz.test.ts`; these are the targeted, readable pins.
 */

import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	editDoc,
	f,
	parseFixtureExpression,
	resolveCaseListConfig,
} from "@/lib/__tests__/docHelpers";
import { readHqApp } from "@/lib/commcare/reader/caseManagement/__tests__/heldReading";
import { changesHeldAcrossUnlikeDeclarations } from "@/lib/commcare/validator/rules/caseOperations";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import {
	mutationCommitVerdict,
	mutationCommitVerdictWithPrevalidation,
} from "@/lib/doc/commitVerdicts";
import { projectFormExpression } from "@/lib/doc/expressionText";
import { fieldPlacementVerdict } from "@/lib/doc/formSectionVerdicts";
import { incrementalValidationScope } from "@/lib/doc/incrementalValidationScope";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { planModuleChildDependentsOnRemove } from "@/lib/doc/moduleDependents";
import { applyMutations } from "@/lib/doc/mutations";
import {
	buildReferenceIndex,
	declarersOf,
	planReferenceIndexMaintenance,
	referencingCarrierUuids,
	referencingSlotsOf,
} from "@/lib/doc/referenceIndex";
import type { Mutation } from "@/lib/doc/types";
import {
	automationSchema,
	type BlueprintDoc,
	type CaseOperation,
	calculatedColumn,
	canonicalProseTemplate,
	casePropertyTargetKey,
	caseTypeTargetKey,
	entityTargetKey,
	hiddenSearchInputDef,
	locationTargetKey,
	type ProseTemplate,
	plainColumn,
	printProseTemplate,
	simpleSearchInputDef,
	type Uuid,
	userPropertyTargetKey,
} from "@/lib/domain";
import {
	chosen,
	chosenCase,
	chosenCaseDoc,
	chosenCaseProperty,
} from "@/lib/domain/__tests__/chosenCaseFixture";
import { appCaseRelationCatalog } from "@/lib/domain/appCaseRelations";
import {
	automaticCarryInputs,
	caseOperationsWithLinkTypes,
} from "@/lib/domain/caseLinkOwners";
import {
	ancestorPath,
	and,
	concat,
	type Expression,
	eq,
	exists,
	fixedLocation,
	formField,
	ifExpr,
	input,
	isBlank,
	literal,
	neq,
	ownerLocationAtLevel,
	prop,
	relationStep,
	sessionUserProperty,
	tableColumn,
	term,
} from "@/lib/domain/expression";
import {
	inferenceFingerprint,
	shareInferenceAcrossMove,
} from "@/lib/domain/expression/inference";
import {
	implicitFormSelectionId,
	replacementFormSelection,
} from "@/lib/domain/formEntryCases";
import {
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import type { SaveToCasePlacement } from "@/lib/domain/placements";
import { proseText } from "@/lib/domain/prose";
import { parseLookupRevision } from "@/lib/lookup/schema";
import { allocatedChildDoc } from "@/lib/preview/app-tests/__tests__/allocatedChild";
import { assertAdmittedDoc } from "./admittedDoc";

function uuidByFieldId(doc: BlueprintDoc, id: string): Uuid {
	const found = Object.values(doc.fields).find((field) => field.id === id);
	if (!found) throw new Error(`no field with id ${id} in fixture`);
	return found.uuid;
}

/** Carrier → slot-id edges to `targetKey`, read straight off the
 *  index's `in` bucket — the structure the slot assertions pin. */
function slotsFor(
	doc: BlueprintDoc,
	targetKey: string,
): Record<string, Record<string, true>> {
	return (doc.refIndex ?? buildReferenceIndex(doc)).in[targetKey] ?? {};
}

/** Printed text of an AST-stored relevant slot. */
function printedRelevant(doc: BlueprintDoc, uuid: Uuid): string | undefined {
	const field = doc.fields[uuid];
	return field && "relevant" in field && field.relevant
		? projectFormExpression(
				doc,
				{ entity: "field", uuid, slot: "relevant" },
				field.relevant,
				"unavailable",
			).text
		: undefined;
}

/** `doc` carrying the reference index built over it. */
function withIndex(doc: BlueprintDoc): BlueprintDoc {
	const refIndex = buildReferenceIndex(doc);
	return editDoc(doc, (doc) => {
		doc.refIndex = refIndex;
	});
}

function apply(doc: BlueprintDoc, mutations: Mutation[]): BlueprintDoc {
	assertAdmittedDoc(doc);
	const verdict = mutationCommitVerdict(
		doc,
		mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(verdict.ok, JSON.stringify(verdict.ok ? [] : verdict.findings)).toBe(
		true,
	);
	return produce(doc, (draft) => {
		applyMutations(draft, mutations);
	});
}

const RICH_FORM = testUuid("reference-rich-form");
const RICH_OWN = testUuid("reference-rich-own");
const RICH_CASE_NAME = testUuid("reference-rich-case-name");
const RICH_OUTCOME = testUuid("reference-rich-outcome");

/** A doc rich in every reference surface kind. Its close form renames the
 * case it loaded from `case_name`, saves the same answer as its nickname,
 * and closes the case when `outcome` is `done`. */
function richDoc(): BlueprintDoc {
	const built = buildDoc({
		appName: "Clinic",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "nickname", label: proseText("Nickname") },
					{ name: "age", label: proseText("Age"), data_type: "int" },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					columns: [
						plainColumn(testUuid("reference-column"), "case_name", "Name"),
					],
					searchInputs: [],
					filter: eq(prop("patient", "age"), literal(1)),
				},
				forms: [
					{
						uuid: RICH_FORM,
						name: "Close visit",
						type: "close",
						fields: [
							f({
								kind: "text",
								id: "case_name",
								uuid: RICH_CASE_NAME,
								label: proseText("Name"),
							}),
							f({
								kind: "group",
								id: "grp",
								children: [
									f({ kind: "text", id: "inner", label: proseText("Inner") }),
								],
							}),
							f({
								kind: "text",
								id: "watcher",
								label: proseText("Watcher"),
								relevant: "#form/grp/inner != '' and /data/case_name != ''",
							}),
							f({
								kind: "text",
								id: "slash_watcher",
								label: proseText("Slash"),
								relevant: "/data/grp/inner != ''",
							}),
							f({
								kind: "text",
								id: "ctx_ref",
								label: proseText("Ctx"),
								relevant: "#patient/age > 1",
							}),
							f({
								kind: "text",
								id: "outcome",
								uuid: RICH_OUTCOME,
								label: proseText("Outcome"),
							}),
						],
					},
				],
			},
			{
				name: "Survey",
				forms: [
					{
						name: "Notes",
						type: "survey",
						fields: [f({ kind: "text", id: "notes" })],
					},
				],
			},
		],
	});
	const watcher = uuidByFieldId(built, "watcher");
	const inner = uuidByFieldId(built, "inner");
	const doc = editDoc(built, (doc) => {
		const form = doc.forms[RICH_FORM];
		if (form === undefined) throw new Error("expected the close form");
		form.caseOperations = [
			{
				uuid: RICH_OWN,
				id: "patient",
				action: "own",
				name: term(formField(RICH_CASE_NAME)),
				writes: [
					{ property: "nickname", value: term(formField(RICH_CASE_NAME)) },
				],
			},
		];
		form.closeCondition = eq(formField(RICH_OUTCOME), literal("done"));
		const watcherField = doc.fields[watcher];
		if (!watcherField || !("label" in watcherField)) {
			throw new Error("expected watcher to carry a label");
		}
		watcherField.label = canonicalProseTemplate([
			{ kind: "text", text: "See " },
			{ kind: "case-ref", caseType: "patient", property: "age" },
			{ kind: "text", text: " and " },
			{ kind: "field-ref", uuid: inner },
		]);
	});
	assertAdmittedDoc(doc);
	return doc;
}

describe("buildReferenceIndex — identity-keyed edges", () => {
	it("indexes a result Detail by its actual Search prompt identity", () => {
		const prompt = testUuid("detail-prompt-reference");
		const column = {
			...calculatedColumn(
				testUuid("detail-prompt-column"),
				"Answer",
				term(literal("Ordinary")),
				{
					notOnList: true,
					visibleInList: false,
				},
			),
			searchResultDetail: {
				inputUuid: prompt,
				prefix: "Before",
				suffix: "After",
			},
		};
		const doc = buildDoc({
			modules: [
				{
					name: "Cases",
					caseType: "patient",
					caseListConfig: {
						columns: [column],
						searchInputs: [
							simpleSearchInputDef(
								prompt,
								"marker",
								"Marker",
								"text",
								"case_name",
							),
						],
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
			],
		});
		expect(slotsFor(doc, entityTargetKey(prompt))).toEqual({
			[doc.moduleOrder[0]]: { case_list_result_detail_input: true },
		});
	});

	it("indexes menu parent identity and reports child removal dependents", () => {
		const doc = buildDoc({
			modules: [
				{
					name: "Parent",
					forms: [
						{
							name: "Parent form",
							type: "survey",
							fields: [f({ kind: "text", id: "parent_note" })],
						},
					],
				},
				{
					name: "Child",
					forms: [
						{
							name: "Child form",
							type: "survey",
							fields: [f({ kind: "text", id: "child_note" })],
						},
					],
				},
			],
		});
		const [parentUuid, childUuid] = doc.moduleOrder;
		const nested = apply(doc, [
			{
				kind: "moveModule",
				uuid: childUuid,
				parentModuleUuid: parentUuid,
				after: null,
			},
		]);

		expect(slotsFor(nested, entityTargetKey(parentUuid))).toMatchObject({
			[childUuid]: { module_parent: true },
		});
		expect(planModuleChildDependentsOnRemove(nested, parentUuid)).toMatchObject(
			{
				kind: "blocked",
				childUuids: [childUuid],
			},
		);

		const promoted = apply(nested, [
			{
				kind: "moveModule",
				uuid: childUuid,
				parentModuleUuid: null,
				after: parentUuid,
			},
		]);
		expect(slotsFor(promoted, entityTargetKey(parentUuid))).toEqual({});
		expect(planModuleChildDependentsOnRemove(promoted, parentUuid)).toEqual({
			kind: "clear",
		});
	});

	it("indexes every Blueprint carrier that names an organization identity", () => {
		const region = testUuid("11111111-1111-4111-8111-111111111111");
		const facility = testUuid("22222222-2222-4222-8222-222222222222");
		const property = testUuid("33333333-3333-4333-8333-333333333333");
		const persona = testUuid("44444444-4444-4444-8444-444444444444");
		const place = testUuid("55555555-5555-4555-8555-555555555555");
		const built = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: {
						columns: [plainColumn(testUuid("org-column"), "case_name", "Name")],
						searchInputs: [],
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "notes" })],
						},
					],
				},
			],
		});
		const formUuid = built.formOrder[built.moduleOrder[0]][0];
		const automationUuid = testUuid("reference-index-location-automation");
		const doc = editDoc(built, (doc) => {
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
			doc.locationProperties = {
				[property]: {
					uuid: property,
					slug: "phone",
					label: "Phone",
					levelUuids: [region],
				},
			};
			doc.locationPropertyOrder = [property];
			doc.personas = {
				[persona]: {
					uuid: persona,
					name: "Asha",
					locations: { primaryUuid: place },
				},
			};
			doc.personaOrder = [persona];
			doc.forms[formUuid].caseOperations = [
				// The form's own case change stays first.
				...(doc.forms[formUuid].caseOperations ?? []),
				{
					uuid: testUuid("66666666-6666-4666-8666-666666666666"),
					id: "fixed_owner",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					owner: term(fixedLocation(place)),
				},
				{
					uuid: testUuid("77777777-7777-4777-8777-777777777777"),
					id: "reverse_owner",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					owner: term(ownerLocationAtLevel(facility, "patient")),
				},
			];
			doc.automations = {
				[automationUuid]: {
					uuid: automationUuid,
					kind: "case-update",
					name: "Escalate place-owned cases",
					caseType: "patient",
					criteriaOperator: "all",
					criteria: [
						{
							uuid: testUuid("reference-index-location-criterion"),
							kind: "location",
							locationUuid: place,
							includeDescendants: true,
						},
					],
					setupOnlyCriteria: [],
					updates: [],
					closeCase: true,
				},
			};
			doc.automationOrder = [automationUuid];
		});

		assertAdmittedDoc(doc);
		const levelSlots = slotsFor(doc, entityTargetKey(region));
		expect(levelSlots[facility]).toEqual({ organization_level_setting: true });
		expect(levelSlots[property]).toEqual({ location_property_level: true });
		expect(slotsFor(doc, entityTargetKey(facility))[formUuid]).toEqual({
			case_operation_owner: true,
		});
		expect(slotsFor(doc, caseTypeTargetKey("patient"))[formUuid]).toEqual(
			expect.objectContaining({ case_operation_owner: true }),
		);
		const placeSlots = slotsFor(doc, locationTargetKey(place));
		expect(placeSlots[persona]).toEqual({ persona_location: true });
		expect(placeSlots[formUuid]).toEqual({ case_operation_owner: true });
		expect(placeSlots[automationUuid]).toEqual({
			automation_criterion_location: true,
		});
	});

	it("indexes custom worker references by user-property identity across both AST families", () => {
		const propertyUuid = testUuid("worker-property-region");
		const built = buildDoc({
			modules: [
				{
					name: "Patients",
					displayCondition: eq(
						sessionUserProperty(propertyUuid),
						literal("north"),
					),
					forms: [
						{
							name: "Visit",
							type: "survey",
							fields: [
								f({ kind: "text", id: "name", label: proseText("Name") }),
							],
						},
					],
				},
			],
		});
		const moduleUuid = built.moduleOrder[0];
		const formUuid = built.formOrder[moduleUuid][0];
		const fieldUuid = built.fieldOrder[formUuid][0];
		const doc = editDoc(built, (doc) => {
			doc.userProperties = {
				[propertyUuid]: {
					uuid: propertyUuid,
					slug: "region",
					label: "Region",
				},
			};
			doc.userPropertyOrder = [propertyUuid];
			const field = doc.fields[fieldUuid];
			if (field.kind !== "text") throw new Error("expected text field");
			field.relevant = parseFixtureExpression(
				doc,
				{ entity: "field", uuid: field.uuid, slot: "relevant" },
				"#user/region = 'north'",
			);
		});
		assertAdmittedDoc(doc);

		const slots = slotsFor(doc, userPropertyTargetKey(propertyUuid));
		expect(slots[moduleUuid]).toEqual({ module_display_condition: true });
		expect(slots[fieldUuid]).toEqual({ relevant: true });
	});

	it("indexes the Search prompt slots: options filter, required condition, check, and hidden value", () => {
		// The four slots this PR added each carry an AST. The prompt slots
		// never name a case row (no case is selected on the Search screen),
		// so the identities they can reach are custom worker properties and
		// other inputs; only the former is an index target (search inputs are
		// not retirement or rename targets, so `input(...)` leaves index
		// nothing). The options filter is a table-row scope whose
		// `table-column` leaves belong to the lookup registry, not this index.
		const propertyUuid = testUuid("worker-property-region");
		const hiddenPropertyUuid = testUuid("worker-property-site");
		const regionUuid = testUuid("search-input-region");
		const nameUuid = testUuid("search-input-name");
		const siteUuid = testUuid("search-input-site");
		const tableId = lookupTableIdSchema.parse(
			"018f3e8a-7b2c-7def-8abc-0000000000a1",
		);
		const valueColumn = lookupColumnIdSchema.parse(
			"018f3e8a-7b2c-7def-8abc-0000000000b1",
		);
		const labelColumn = lookupColumnIdSchema.parse(
			"018f3e8a-7b2c-7def-8abc-0000000000b2",
		);
		const built = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "region", label: proseText("Region") },
						{ name: "full_name", label: proseText("Name") },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListMenuItem: {},
					caseListConfig: resolveCaseListConfig({
						columns: [
							plainColumn(testUuid("search-column"), "case_name", "Name"),
						],
						searchInputs: [
							simpleSearchInputDef(
								regionUuid,
								"region",
								"Region",
								"select",
								"region",
								{
									options: {
										kind: "lookup",
										tableId,
										valueColumnId: valueColumn,
										labelColumnId: labelColumn,
										filter: eq(
											tableColumn(tableId, valueColumn),
											sessionUserProperty(propertyUuid),
										),
									},
								},
							),
							simpleSearchInputDef(
								nameUuid,
								"full_name",
								"Name",
								"text",
								"full_name",
								{
									required: {
										when: and(
											isBlank(input(regionUuid)),
											eq(sessionUserProperty(propertyUuid), literal("north")),
										),
									},
									validation: {
										rule: eq(
											input(nameUuid),
											sessionUserProperty(propertyUuid),
										),
										message: "Search your own region.",
									},
								},
							),
							hiddenSearchInputDef(
								siteUuid,
								"site",
								"Site",
								term(sessionUserProperty(hiddenPropertyUuid)),
							),
						],
					}),
				},
			],
		});
		const doc = editDoc(built, (doc) => {
			doc.userProperties = {
				[propertyUuid]: { uuid: propertyUuid, slug: "region", label: "Region" },
				[hiddenPropertyUuid]: {
					uuid: hiddenPropertyUuid,
					slug: "site",
					label: "Site",
				},
			};
			doc.userPropertyOrder = [propertyUuid, hiddenPropertyUuid];
		});
		assertAdmittedDoc(doc, {
			kind: "available",
			projectId: "project",
			projectRevision: parseLookupRevision("1"),
			definitions: [
				{
					id: tableId,
					name: "Regions",
					tag: "regions",
					definitionRevision: parseLookupRevision("1"),
					columns: [
						{
							id: valueColumn,
							wireName: "code",
							label: "Code",
							dataType: "text",
						},
						{
							id: labelColumn,
							wireName: "name",
							label: "Name",
							dataType: "text",
						},
					],
				},
			],
		});
		const moduleUuid = doc.moduleOrder[0];

		expect(slotsFor(doc, userPropertyTargetKey(propertyUuid))).toEqual({
			[moduleUuid]: {
				search_input_options: true,
				search_input_required_when: true,
				search_input_validation_rule: true,
			},
		});
		expect(slotsFor(doc, userPropertyTargetKey(hiddenPropertyUuid))).toEqual({
			[moduleUuid]: { search_input_hidden_value: true },
		});
		// Search inputs are identity-bearing terms in the same reference graph.
		expect(slotsFor(doc, entityTargetKey(regionUuid))).toEqual({
			[moduleUuid]: { search_input_required_when: true },
		});
	});

	it("tracks the properties the server sorts separately from native search predicates and display fields", () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: ["priority", "notes", "rank"].map((name) => ({
						name,
						label: proseText(name),
					})),
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: {
						columns: [],
						searchInputs: [],
						searchFilters: [
							{
								uuid: testUuid("sort-filter"),
								kind: "order",
								order: [
									{
										property: "priority",
										direction: "descending",
										comparison: "number",
									},
								],
							},
							{
								uuid: testUuid("notes-filter"),
								target: { kind: "property", property: "notes" },
								value: term(literal("urgent")),
							},
						],
					},
					caseSearchConfig: {
						requestOrder: [
							{
								property: "rank",
								direction: "ascending",
								comparison: "number",
							},
						],
					},
					forms: [],
				},
			],
		});
		const uuid = Object.keys(doc.modules)[0];
		expect(
			slotsFor(doc, casePropertyTargetKey("patient", "priority")),
		).toMatchObject({ [uuid]: { search_filter_order_property: true } });
		expect(
			slotsFor(doc, casePropertyTargetKey("patient", "rank")),
		).toMatchObject({ [uuid]: { search_order_property: true } });
		expect(
			slotsFor(doc, casePropertyTargetKey("patient", "notes")),
		).toMatchObject({ [uuid]: { search_filter_property: true } });
	});

	it("indexes selected-case form display-condition Predicate leaves", () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "age", label: proseText("Age"), data_type: "int" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: {
						columns: [
							plainColumn(testUuid("display-column"), "case_name", "Name"),
						],
						searchInputs: [],
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							displayCondition: eq(prop("patient", "age"), literal(18)),
							fields: [f({ kind: "text", id: "notes" })],
						},
					],
				},
			],
		});
		const moduleUuid = doc.moduleOrder[0];
		const formUuid = doc.formOrder[moduleUuid][0];
		assertAdmittedDoc(doc);
		const slots = slotsFor(doc, casePropertyTargetKey("patient", "age"));
		expect(slots[moduleUuid]).toBeUndefined();
		expect(slots[formUuid]).toEqual({ form_display_condition: true });
		expect(referencingCarrierUuids(doc, caseTypeTargetKey("patient"))).toEqual(
			expect.arrayContaining([moduleUuid, formUuid]),
		);
	});

	it("indexes a case list's read of the case chosen in an earlier menu under that menu's module", () => {
		const base = chosenCaseDoc();
		const members = base.modules[chosen.members];
		const doc = editDoc(base, (doc) => {
			doc.modules[chosen.members] = {
				...members,
				caseListConfig: {
					...(members.caseListConfig ??
						resolveCaseListConfig({ columns: [], searchInputs: [] })),
					filter: eq(
						term(prop("member", "village_name")),
						chosenCaseProperty(chosen.households, "household", "village_name"),
					),
				},
			};
		});
		assertAdmittedDoc(doc);
		expect(slotsFor(doc, entityTargetKey(chosen.households))).toMatchObject({
			[chosen.members]: { case_list_filter: true },
		});
		expect(
			slotsFor(doc, casePropertyTargetKey("household", "village_name")),
		).toMatchObject({ [chosen.members]: { case_list_filter: true } });
		// A rename of the menu rewrites nothing: the read names its identity.
		const renamed = apply(doc, [
			{ kind: "renameModule", uuid: chosen.households, newId: "Homes" },
		]);
		expect(renamed.modules[chosen.members].caseListConfig?.filter).toEqual(
			doc.modules[chosen.members].caseListConfig?.filter,
		);
	});

	it("keys form-local refs on their leaf UUID without container-prefix edges", () => {
		const doc = richDoc();
		const grp = uuidByFieldId(doc, "grp");
		const inner = uuidByFieldId(doc, "inner");
		const watcher = uuidByFieldId(doc, "watcher");

		// An AST-stored ref is ONE identity leaf to the field it lands on —
		// `#form/grp/inner` / `/data/grp/inner` edge to `inner` alone, with
		// no container prefix edge: both XPath and prose store the target
		// field's identity, and printing re-derives its current full path.
		const slashWatcher = uuidByFieldId(doc, "slash_watcher");
		expect(referencingCarrierUuids(doc, entityTargetKey(grp))).toEqual([]);
		expect(slotsFor(doc, entityTargetKey(inner))[watcher]).toEqual({
			relevant: true,
			label: true,
		});
		expect(slotsFor(doc, entityTargetKey(inner))[slashWatcher]).toEqual({
			relevant: true,
		});

		// `/data/case_name` resolves the same way.
		const caseName = uuidByFieldId(doc, "case_name");
		expect(slotsFor(doc, entityTargetKey(caseName))[watcher]).toEqual({
			relevant: true,
		});
	});

	it("keys explicit per-type hashtags as case-type AND case-property edges", () => {
		const doc = richDoc();
		const watcher = uuidByFieldId(doc, "watcher");
		expect(
			referencingCarrierUuids(doc, casePropertyTargetKey("patient", "age")),
		).toContain(watcher);
		expect(
			referencingCarrierUuids(doc, caseTypeTargetKey("patient")),
		).toContain(watcher);
	});

	it("keys explicit XPath case refs under their authored type", () => {
		const doc = richDoc();
		const ctxRef = uuidByFieldId(doc, "ctx_ref");
		expect(
			referencingCarrierUuids(doc, casePropertyTargetKey("patient", "age")),
		).toContain(ctxRef);
		expect(
			referencingCarrierUuids(doc, caseTypeTargetKey("patient")),
		).toContain(ctxRef);
	});

	it("keys AST PropertyRefs on the relation walk's destination type", () => {
		const doc = buildDoc({
			caseTypes: [
				{ name: "household", parent_type: "patient", properties: [] },
				{
					name: "patient",
					properties: [
						{ name: "age", label: proseText("Age"), data_type: "text" },
					],
				},
			],
			modules: [
				{
					name: "Households",
					caseType: "household",
					caseListMenuItem: {},
					caseListConfig: {
						columns: [
							plainColumn(testUuid("relation-column"), "case_name", "Name"),
						],
						searchInputs: [],
						filter: eq(
							prop(
								"household",
								"age",
								ancestorPath({
									identifier: "parent",
									throughCaseType: "patient",
								}),
							),
							literal("1"),
						),
					},
				},
			],
		});
		assertAdmittedDoc(doc);
		const moduleUuid = doc.moduleOrder[0];
		// Destination (ofCaseType) is patient — the property edge lands there…
		expect(
			referencingCarrierUuids(doc, casePropertyTargetKey("patient", "age")),
		).toEqual([moduleUuid]);
		// …while origin + hint both register as type references.
		expect(
			referencingCarrierUuids(doc, caseTypeTargetKey("household")),
		).toContain(moduleUuid);
		expect(
			referencingCarrierUuids(doc, caseTypeTargetKey("patient")),
		).toContain(moduleUuid);
	});

	it("keys the close condition's read on the checked field's uuid — cousins can't shake it", () => {
		const doc = richDoc();
		const formUuid = RICH_FORM;
		const outcome = uuidByFieldId(doc, "outcome");
		expect(referencingCarrierUuids(doc, entityTargetKey(outcome))).toEqual([
			formUuid,
		]);
		expect(slotsFor(doc, entityTargetKey(outcome))[formUuid]).toEqual({
			form_close_condition: true,
		});

		// The ref names ONE field by uuid — a cousin minting the same id
		// changes nothing about the edge (the id-stored era dropped it on
		// ambiguity; identity has no ambiguity to drop).
		const grp = uuidByFieldId(doc, "grp");
		const next = apply(doc, [
			{
				kind: "addField",
				parentUuid: grp,
				field: {
					uuid: testUuid("11111111-1111-4111-8111-111111111111"),
					kind: "text",
					id: "outcome",
					label: proseText("Cousin outcome"),
				},
			},
		]);
		expect(referencingCarrierUuids(next, entityTargetKey(outcome))).toEqual([
			formUuid,
		]);
	});
});

describe("index-driven rewrites — slash-path descendants and mid-batch currency", () => {
	it("re-anchors a /data/… descendant ref when its container renames, and again when it moves", () => {
		const doc = richDoc();
		const grp = uuidByFieldId(doc, "grp");
		const slashWatcher = uuidByFieldId(doc, "slash_watcher");

		const renamed = apply(doc, [
			{
				kind: "updateField",
				uuid: grp,
				targetKind: "group",
				patch: { id: "grp2" },
			},
		]);
		expect(printedRelevant(renamed, slashWatcher)).toBe(
			"/data/grp2/inner != ''",
		);
		expect(renamed.refIndex).toEqual(buildReferenceIndex(renamed));

		const formUuid = renamed.moduleOrder.flatMap(
			(m) => renamed.formOrder[m] ?? [],
		)[0];
		const outerUuid = testUuid("33333333-3333-4333-8333-333333333333");
		const moved = apply(renamed, [
			{
				kind: "addField",
				parentUuid: formUuid,
				field: {
					uuid: outerUuid,
					kind: "group",
					id: "outer",
					label: proseText("Outer"),
				},
			},
			{
				kind: "moveField",
				uuid: grp,
				toParentUuid: outerUuid,
				after: null,
			},
		]);
		expect(printedRelevant(moved, slashWatcher)).toBe(
			"/data/outer/grp2/inner != ''",
		);
		expect(moved.refIndex).toEqual(buildReferenceIndex(moved));
	});

	it("a field-ID update later in the SAME batch reprojects a ref the batch itself just added", () => {
		// Mid-batch currency is what lets reducers be lookup-driven at all:
		// the add's maintenance must land its edges BEFORE the ID update's
		// reducer looks carriers up, inside one applyMutations call. The
		// fresh prose and XPath refs both store identity and follow the ID change
		// at projection time without rewriting stored bytes.
		const doc = richDoc();
		const caseName = uuidByFieldId(doc, "case_name");
		const formUuid = doc.moduleOrder.flatMap((m) => doc.formOrder[m] ?? [])[0];
		const mintedUuid = testUuid("44444444-4444-4444-8444-444444444444");
		const next = apply(doc, [
			{
				kind: "addField",
				parentUuid: formUuid,
				field: {
					uuid: mintedUuid,
					kind: "text",
					id: "fresh_ref",
					label: canonicalProseTemplate([
						{ kind: "text", text: "Fresh " },
						{ kind: "field-ref", uuid: caseName },
					]),
					relevant: neq(formField(caseName), literal("")),
				},
			},
			{
				kind: "updateField",
				uuid: caseName,
				targetKind: "text",
				patch: { id: "full_name" },
			},
		]);
		const fresh = next.fields[mintedUuid];
		expect(
			"label" in fresh && fresh.label !== undefined
				? printProseTemplate(fresh.label, next)
				: undefined,
		).toBe("Fresh #form/full_name");
		expect(printedRelevant(next, mintedUuid)).toBe("#form/full_name != ''");
		expect(next.refIndex).toEqual(buildReferenceIndex(next));
	});
});

describe("declarations index", () => {
	it("lists the forms whose operations write a property, independently of field-ID changes", () => {
		const doc = richDoc();
		const caseName = uuidByFieldId(doc, "case_name");
		// A form declares the properties its writes save; the own case's
		// rename is its name, which declares nothing.
		expect(declarersOf(doc, "patient", "nickname")).toEqual([RICH_FORM]);
		expect(declarersOf(doc, "patient", "case_name")).toEqual([]);
		expect(slotsFor(doc, entityTargetKey(caseName))[RICH_FORM]).toEqual({
			case_operation_name: true,
			case_operation_write_value: true,
		});

		const renamed = apply(doc, [
			{
				kind: "updateField",
				uuid: caseName,
				targetKind: "text",
				patch: { id: "full_name" },
			},
		]);
		expect(declarersOf(renamed, "patient", "nickname")).toEqual([RICH_FORM]);
		expect(declarersOf(renamed, "patient", "full_name")).toEqual([]);
	});

	it("rebinds a shared case link when another menu changes the case type it selects", () => {
		const firstMenu = testUuid("parent-selection-menu");
		const reader = testUuid("separate-menu-reading-the-same-case-type");
		const doc = withIndex(
			buildDoc({
				caseTypes: [
					{ name: "visit", properties: [] },
					...["clinic", "household"].map((name) => ({
						name,
						properties: [{ name: "status", label: proseText("Status") }],
					})),
				],
				modules: [
					{ uuid: firstMenu, name: "Places", caseType: "clinic" },
					{
						name: "Visits here",
						caseType: "visit",
						parentCaseModuleUuid: firstMenu,
					},
					{
						uuid: reader,
						name: "All visits",
						caseType: "visit",
						caseListConfig: {
							columns: [
								plainColumn(testUuid("status-on-place"), "status", "Status", {
									via: [{ identifier: "parent" }],
								}),
							],
							searchInputs: [],
						},
					},
				],
			}),
		);
		const owners = (current: BlueprintDoc) =>
			["clinic", "household"].filter((type) =>
				referencingCarrierUuids(
					current,
					casePropertyTargetKey(type, "status"),
				).includes(reader),
			);
		expect(owners(doc)).toEqual(["clinic"]);
		const changed = produce(doc, (draft) => {
			applyMutations(draft, [
				{
					kind: "updateModule",
					uuid: firstMenu,
					patch: { caseType: "household" },
				},
			]);
		});
		expect(owners(changed)).toEqual(["household"]);
		expect(changed.refIndex).toEqual(buildReferenceIndex(changed));
		const deleted = produce(changed, (draft) => {
			applyMutations(draft, [{ kind: "removeModule", uuid: firstMenu }]);
		});
		expect(owners(deleted)).toEqual(["clinic", "household"]);
		expect(deleted.refIndex).toEqual(buildReferenceIndex(deleted));
	});

	it("declares a write through `via` on the case type it reaches, and the own case's on the module's", () => {
		const built = buildDoc({
			caseTypes: [
				{
					name: "household",
					properties: [{ name: "village", label: proseText("Village") }],
				},
				{
					name: "patient",
					parent_type: "household",
					properties: [{ name: "phone", label: proseText("Phone") }],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							uuid: RICH_FORM,
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "answer", uuid: RICH_OUTCOME })],
						},
					],
				},
			],
		});
		const doc = editDoc(built, (doc) => {
			const form = doc.forms[RICH_FORM];
			if (form === undefined) throw new Error("expected the visit form");
			form.caseOperations = [
				{
					uuid: RICH_OWN,
					id: "patient",
					action: "own",
					writes: [
						{ property: "phone", value: term(formField(RICH_OUTCOME)) },
						{
							property: "village",
							value: term(formField(RICH_OUTCOME)),
							via: [{ identifier: "parent" }],
						},
					],
				},
			];
		});
		expect(declarersOf(doc, "patient", "phone")).toEqual([RICH_FORM]);
		expect(declarersOf(doc, "household", "village")).toEqual([RICH_FORM]);
		expect(declarersOf(doc, "patient", "village")).toEqual([]);
		expect(
			referencingCarrierUuids(
				doc,
				casePropertyTargetKey("household", "village"),
			),
		).toEqual([RICH_FORM]);

		// The own case's writes follow the module's case type.
		const moduleUuid = doc.moduleOrder[0];
		const retyped = produce(doc, (draft) => {
			draft.refIndex = buildReferenceIndex(draft);
			applyMutations(draft, [
				{
					kind: "updateModule",
					uuid: moduleUuid,
					patch: { caseType: "household" },
				},
			]);
		});
		expect(retyped.refIndex).toEqual(buildReferenceIndex(retyped));
		expect(declarersOf(retyped, "household", "phone")).toEqual([RICH_FORM]);
		expect(declarersOf(retyped, "patient", "phone")).toEqual([]);
	});
});

describe("incremental maintenance", () => {
	// Index maintenance runs after each reducer, including intermediate
	// states in which a form is still waiting for its questions.
	function edit(current: BlueprintDoc, mutation: Mutation) {
		return produce(current, (draft) => {
			applyMutations(draft, [mutation]);
		});
	}

	function visitWithMemberLink() {
		const patients = testUuid("patients");
		const pets = testUuid("pets");
		const visit = testUuid("visit");
		const name = testUuid("new-name");
		const answer = formField(name);
		const member = testUuid("new-member");
		const target = { kind: "session" } as const;
		const placement = (id: string): SaveToCasePlacement => ({
			kind: "save-to-case",
			path: ["nova_operations", id],
		});
		const types = ["patient", "pet", "member"];
		const built = buildDoc(
			{
				caseTypes: types.map((name) => ({
					name,
					properties: [{ name: "remark", label: proseText("Remark") }],
				})),
				modules: [
					{
						uuid: patients,
						name: "Patients",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								uuid: visit,
								name: "Visit",
								type: "followup",
								fields: [f({ kind: "text", uuid: name, id: "new_name" })],
							},
						],
					},
					{
						uuid: pets,
						name: "Pets",
						caseType: "pet",
						caseListMenuItem: {},
						caseListConfig: {
							columns: [
								plainColumn(testUuid("member-remark"), "remark", "Remark", {
									via: [{ identifier: "member" }],
								}),
							],
							searchInputs: [],
						},
					},
				],
			},
			(current) => {
				// Android can open a single match automatically with Details.
				current.appSettings.runsOnlyOn = "android";
				current.forms[visit].caseOperations = [
					{
						action: "create",
						uuid: member,
						id: "new_member",
						caseType: "member",
						target: { kind: "new" },
						name: term(literal("New member")),
						placement: placement("new_member"),
					},
					{
						action: "update",
						uuid: testUuid("reclassify"),
						id: "reclassify",
						caseType: "patient",
						target,
						retype: "pet",
						retypeCondition: eq(answer, literal("Pip")),
						placement: placement("reclassify"),
					},
					{
						action: "update",
						uuid: testUuid("rename"),
						id: "rename",
						caseType: "patient",
						target,
						rename: term(answer),
					},
					{
						action: "update",
						uuid: testUuid("record-remark"),
						id: "record_remark",
						caseType: "patient",
						target,
						writes: [{ property: "remark", value: term(answer) }],
						links: [
							{
								identifier: "member",
								targetType: "member",
								relationship: "child",
								target: { kind: "op", opUuid: member },
							},
						],
						placement: placement("record_remark"),
					},
				];
			},
		);
		const doc = withIndex(built);
		// Basic restores the patient type on rename. Only an Advanced load
		// lets a pet receive the link, narrowing the open column to members.
		const check = (current: BlueprintDoc, linked: boolean) => {
			const owners = types.filter((type) =>
				referencingCarrierUuids(
					current,
					casePropertyTargetKey(type, "remark"),
				).includes(pets),
			);
			expect(owners).toEqual(linked ? ["member"] : types);
			expect(current.refIndex).toEqual(buildReferenceIndex(current));
		};
		return { doc, visit, patients, pets, name, check };
	}

	it("refreshes a linked column when the ID supplying two changes arrives", () => {
		const { doc: linked, visit, name, check } = visitWithMemberLink();
		const create = linked.forms[visit].caseOperations?.find(
			(op) => op.action === "create",
		);
		if (!create) throw new Error("Expected the member creation.");
		const target = { kind: "expression" as const, expr: term(formField(name)) };
		const placement = (id: string): SaveToCasePlacement => ({
			kind: "save-to-case",
			path: ["nova_operations", id],
			keepTargetId: true,
		});
		const operations: CaseOperation[] = [
			create,
			{
				uuid: testUuid("reclassify"),
				id: "reclassify",
				action: "update",
				caseType: "pet",
				target,
				retype: "patient",
				placement: placement("reclassify"),
			},
			{
				uuid: testUuid("record-remark"),
				id: "record_remark",
				action: "update",
				caseType: "pet",
				target,
				writes: [{ property: "remark", value: term(literal("Seen")) }],
				links: [
					{
						identifier: "member",
						targetType: "member",
						relationship: "child",
						target: { kind: "op", opUuid: create.uuid },
					},
				],
				placement: placement("record_remark"),
			},
		];
		// An incoming form diff installs both changes before the question.
		// Until the ID is known the pet list can follow the member link.
		const answer = linked.fields[name];
		const doc = withIndex(
			editDoc(linked, (doc) => {
				doc.forms[visit].caseOperations = operations;
				delete doc.fields[name];
				doc.fieldOrder[visit] = [];
			}),
		);
		check(doc, true);
		const complete = edit(doc, {
			kind: "addField",
			parentUuid: visit,
			field: answer,
		});
		// With one ID only patients can own the link.
		check(complete, false);
		check(edit(complete, { kind: "removeField", uuid: name }), true);
	});

	it("rebinds a linked column as a menu or a sibling form changes how a rename runs", () => {
		const { doc, patients, pets, check } = visitWithMemberLink();
		check(doc, false);
		check(
			edit(doc, {
				kind: "updateModule",
				uuid: patients,
				patch: { autoSelectSingle: true },
			}),
			true,
		);
		const uuid = testUuid("other-visit");
		const sibling = {
			uuid,
			id: "other_visit",
			name: "Other visit",
			type: "followup" as const,
			caseOperations: [
				{ action: "own" as const, uuid: testUuid("other-own"), id: "patient" },
			],
		};
		const basic = edit(doc, {
			kind: "addForm",
			moduleUuid: patients,
			form: sibling,
		});
		const advanced = edit(basic, {
			kind: "updateForm",
			uuid,
			patch: {},
			entryChange: { operation: "use-form-choices" },
		});
		check(advanced, true);
		const away = edit(advanced, {
			kind: "moveForm",
			uuid,
			toModuleUuid: pets,
			after: null,
		});
		check(away, false);
		check(
			edit(away, {
				kind: "moveForm",
				uuid,
				toModuleUuid: patients,
				after: null,
			}),
			true,
		);
		check(edit(advanced, { kind: "removeForm", uuid }), false);
		check(
			edit(doc, {
				kind: "addForm",
				moduleUuid: patients,
				form: advanced.forms[uuid],
			}),
			true,
		);
	});

	it("rechecks the link when an Advanced rename gains the answer it reads", () => {
		const { doc, patients, visit, name, check } = visitWithMemberLink();
		const advanced = edit(doc, {
			kind: "holdPlacements",
			holds: [
				{ target: "module-kind", moduleUuid: patients, placement: "advanced" },
			],
		});
		check(advanced, true);
		const missing = edit(advanced, { kind: "removeField", uuid: name });
		check(missing, false);
		const restore = {
			kind: "addField" as const,
			parentUuid: visit,
			field: doc.fields[name],
		};
		check(edit(missing, restore), true);
		const unrelated = {
			...restore,
			field: { ...restore.field, uuid: testUuid("other"), id: "other" },
		};
		const plan = planReferenceIndexMaintenance(missing, unrelated);
		expect([...(plan.previousRelationEvidence?.keys() ?? [])]).toEqual([
			unrelated.field.uuid,
		]);
	});

	/** The member form's own case change in `doc`. */
	function memberOwn(doc: BlueprintDoc) {
		const own = doc.forms[chosen.memberForm].caseOperations?.find(
			(op) => op.action === "own",
		);
		if (!own) throw new Error("Expected the member update.");
		return own;
	}

	/** The case change `uuid` of `formUuid` in `doc`. */
	function operationOf(doc: BlueprintDoc, formUuid: Uuid, uuid: Uuid) {
		const found = doc.forms[formUuid].caseOperations?.find(
			(op) => op.uuid === uuid,
		);
		if (!found) throw new Error(`Expected the case change ${uuid}.`);
		return found;
	}

	function linkedVillageColumn(identifier = "guardian") {
		const doc = editDoc(chosenCaseDoc(), (doc) => {
			delete doc.modules[chosen.members].parentCaseModuleUuid;
			delete doc.modules[chosen.households].parentCaseModuleUuid;
			doc.modules[chosen.villages].caseListConfig = resolveCaseListConfig({
				columns: [
					plainColumn(testUuid("linked-village"), "village_name", "Village", {
						via: [{ identifier }],
					}),
				],
				searchInputs: [],
			});
		});
		const choice = (caseType: string, module: Uuid) => ({
			uuid: testUuid(`choice-${caseType}`),
			name: caseType,
			tag: `load_${caseType}0`,
			caseType,
			source: { kind: "choose" as const, module },
		});
		const household = choice("household", chosen.households);
		const member = choice("member", chosen.members);
		const parent = doc.forms[chosen.memberForm];
		const check = (current: BlueprintDoc, open: boolean) => {
			const owners = ["household", "member"].filter((type) =>
				referencingCarrierUuids(
					current,
					casePropertyTargetKey(type, "village_name"),
				).includes(chosen.villages),
			);
			expect(owners).toEqual(open ? ["household", "member"] : ["household"]);
			expect(current.refIndex).toEqual(buildReferenceIndex(current));
		};
		return { doc, parent, household, member, check };
	}

	it("rechecks the guardian column when the selected case name question arrives last", () => {
		const { doc: linked, parent, check } = linkedVillageColumn();
		const name = testUuid("member-name");
		const household = testUuid("new-household");
		const answer = term(formField(uuidByFieldId(linked, "member_note")));
		const operations: CaseOperation[] = [
			{
				uuid: testUuid("update-member"),
				id: "update_member",
				action: "own",
				name: term(formField(name)),
				writes: [{ property: "external_id", value: answer }],
			},
			{
				uuid: household,
				id: "new_household",
				action: "create",
				caseType: "household",
				target: { kind: "new" },
				name: term(literal("New household")),
			},
			{
				uuid: testUuid("connect-guardian"),
				id: "connect_guardian",
				action: "update",
				caseType: "member",
				target: { kind: "session" },
				writes: [{ property: "village_name", value: answer }],
				links: [
					{
						identifier: "guardian",
						relationship: "child",
						targetType: "household",
						target: { kind: "op", opUuid: household },
					},
				],
			},
		];
		// Undo restores the form before its questions. Until the name
		// arrives, the external ID guard writes the member type.
		const doc = withIndex(
			editDoc(linked, (doc) => {
				const list = doc.modules[chosen.members].caseListConfig;
				if (!list) throw new Error("Expected the Members list.");
				list.additionalCaseTypes = ["village"];
				doc.forms[chosen.memberForm].caseOperations = operations;
			}),
		);
		check(doc, true);
		const complete = edit(doc, {
			kind: "addField",
			parentUuid: parent.uuid,
			field: {
				kind: "text",
				uuid: name,
				id: "member_name",
				label: proseText("Member name"),
			},
		});
		// Basic now saves both answers. A village keeps its type and
		// the guardian column can only read households.
		check(complete, false);
		check(edit(complete, { kind: "removeField", uuid: name }), true);
	});

	function sharedVisit(conditions?: "text" | "choice" | "constant") {
		const { doc: linked, household, member, check } = linkedVillageColumn();
		const fieldUuid = uuidByFieldId(linked, "member_note");
		const answer = formField(fieldUuid);
		const option = {
			uuid: testUuid("connect"),
			value: "connect",
			label: proseText("Connect"),
		};
		const other = {
			uuid: testUuid("skip"),
			value: "skip",
			label: proseText("Skip"),
		};
		const convert =
			conditions === "constant"
				? ({ kind: "not", clause: { kind: "match-all" } } as const)
				: eq(answer, literal("convert"));
		const connect =
			conditions === "constant"
				? ({ kind: "match-all" } as const)
				: conditions === "choice"
					? eq(answer, {
							kind: "choice",
							field: fieldUuid,
							options: [option.uuid],
						})
					: eq(answer, literal("connect"));
		const householdId = {
			kind: "expression" as const,
			expr: chosenCase(chosen.households),
		};
		const sharedVisitChanges: CaseOperation[] = [
			{
				uuid: testUuid("become-village"),
				id: "become_village",
				action: "update",
				target: householdId,
				caseType: "household",
				retype: "village",
				...(conditions && { condition: convert }),
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "become_village"],
					directSelectionId: true,
				},
			},
			{
				uuid: testUuid("link-guardian"),
				id: "link_guardian",
				action: "update",
				target: { kind: "expression", expr: chosenCase(chosen.members) },
				caseType: "member",
				...(conditions && { condition: connect }),
				links: [
					{
						identifier: "guardian",
						relationship: "child",
						targetType: "household",
						target: householdId,
						keepTargetId: true,
					},
				],
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "link_guardian"],
					directSelectionId: true,
					noImplicitUpdate: true,
				},
			},
		];
		const doc = withIndex(
			editDoc(linked, (doc) => {
				// Compare conditions on one submission. Returning to the form
				// with Previous lets the worker give a different answer next time.
				const parent = doc.forms[chosen.memberForm];
				parent.postSubmit = "app_home";
				parent.caseSelections = [household, member];
				if (conditions === "choice")
					doc.fields[fieldUuid] = {
						uuid: fieldUuid,
						id: "member_note",
						kind: "single_select",
						label: proseText("Action"),
						optionsSource: { kind: "inline", options: [option, other] },
					};
				parent.caseOperations?.push(...sharedVisitChanges);
			}),
		);
		const uuid = testUuid("other-entry");
		const shared = edit(doc, {
			kind: "addForm",
			moduleUuid: chosen.members,
			form: {
				uuid,
				id: "other_entry",
				type: "followup",
				name: "Other entry",
				postSubmit: "app_home",
				shadowOf: {
					form: chosen.memberForm,
					selections: [
						{
							...replacementFormSelection(household),
							source: { kind: "expression", value: term(literal("member-id")) },
						},
						replacementFormSelection(member),
					],
				},
			},
		});
		const parent = doc.forms[chosen.memberForm];
		return { doc, shared, uuid, parent, fieldUuid, option, other, check };
	}

	function memberUpdate(mode: "link" | "linked write") {
		const identifier = mode === "link" ? "guardian" : "host";
		const {
			doc: linked,
			household,
			member,
			check,
		} = linkedVillageColumn(identifier);
		const note = uuidByFieldId(linked, "member_note");
		const doc = editDoc(linked, (doc) => {
			doc.forms[chosen.memberForm].caseSelections = [member];
			const own = memberOwn(doc);
			own.writes = [{ property: "observation", value: term(formField(note)) }];
			if (mode === "link")
				own.links = [
					{
						identifier,
						relationship: "child",
						targetType: "household",
						target: {
							kind: "expression",
							expr: term(literal("household-id")),
						},
						nativeIndex: "lookup",
					},
				];
			else own.writes[0].via = [{ identifier, throughCaseType: "household" }];
		});
		const parent = doc.forms[chosen.memberForm];
		return { doc, parent, household, member, own: memberOwn(doc), check };
	}

	function sharedUpdate(mode: "link" | "linked write") {
		const {
			doc: updated,
			parent,
			household,
			member,
			check,
		} = memberUpdate(mode);
		const doc = withIndex(updated);
		const uuid = testUuid("other-entry");
		const shared = edit(doc, {
			kind: "addForm",
			moduleUuid: chosen.members,
			form: {
				uuid,
				id: "other_entry",
				type: "followup",
				name: "Other entry",
				shadowOf: {
					form: parent.uuid,
					selections: [
						{
							...replacementFormSelection(member),
							caseType: household.caseType,
							source: household.source,
						},
					],
				},
			},
		});
		return { doc, shared, uuid, member, check };
	}

	it("rechecks an implicit choice when browse changes from Basic to Advanced", () => {
		const { doc, check } = sharedUpdate("link");
		const implicit = edit(doc, {
			kind: "updateForm",
			uuid: chosen.memberForm,
			patch: {},
			entryChange: { operation: "use-menu-choices" },
		});
		const basic = edit(implicit, {
			kind: "setCaseListMeta",
			uuid: chosen.members,
			patch: { additionalCaseTypes: ["village"] },
		});
		check(basic, false);
		const advanced = edit(basic, {
			kind: "updateModule",
			uuid: chosen.members,
			patch: { autoSelectSingle: true },
		});
		check(advanced, true);
		check(
			edit(advanced, {
				kind: "updateModule",
				uuid: chosen.members,
				patch: { autoSelectSingle: null },
			}),
			false,
		);
	});

	it("rechecks a saved case ID when a menu stops offering extra case types", () => {
		const { doc: linked, check } = linkedVillageColumn();
		const connectGuardian: CaseOperation = {
			uuid: testUuid("connect-guardian"),
			id: "connect_guardian",
			action: "update",
			caseType: "member",
			target: { kind: "expression", expr: term(prop("member", "case_id")) },
			placement: {
				kind: "save-to-case",
				path: ["nova_operations", "connect_guardian"],
				keepTargetId: true,
				noImplicitUpdate: true,
			},
			links: [
				{
					identifier: "guardian",
					relationship: "child",
					targetType: "household",
					target: { kind: "expression", expr: term(literal("household-id")) },
					nativeIndex: "lookup",
				},
			],
		};
		const doc = withIndex(
			editDoc(linked, (doc) => {
				doc.appSettings.runsOnlyOn = "android";
				const list = doc.modules[chosen.members].caseListConfig;
				if (!list) throw new Error("Expected the Members list.");
				list.additionalCaseTypes = ["village"];
				doc.forms[chosen.memberForm].caseOperations?.push(connectGuardian);
			}),
		);
		// The saved calculation reads the selected ID. Only Basic browse
		// lets that ID be a village, narrowing its guardian column to households.
		check(doc, false);
		const selectSingle = (
			current: BlueprintDoc,
			autoSelectSingle: true | null,
		) =>
			apply(current, [
				{
					kind: "updateModule",
					uuid: chosen.members,
					patch: { autoSelectSingle },
				},
			]);
		const advanced = selectSingle(doc, true);
		check(advanced, true);
		check(selectSingle(advanced, null), false);
	});

	function repeatedMembers() {
		const { doc: updated, member, check } = memberUpdate("link");
		const doc = withIndex(
			editDoc(updated, (doc) => {
				doc.appSettings.runsOnlyOn = "android";
				delete doc.forms[chosen.memberForm].caseSelections;
				doc.modules[chosen.members].autoSelectSingle = true;
				doc.modules[chosen.members].parentCaseModuleUuid = chosen.households;
				const menu = doc.modules[chosen.households];
				menu.caseType = "member";
				if (!menu.caseListConfig) throw new Error("Expected the source list.");
				menu.caseListConfig.additionalCaseTypes = ["village"];
				menu.caseListConfig.searchInputs = [
					simpleSearchInputDef(
						testUuid("search"),
						"name",
						"Name",
						"text",
						"case_name",
					),
				];
				// Only the second source choice can supply a village. The
				// destination reaches it for its own update if its first choice
				// consumes the first source by matching its tag.
				const source = doc.forms[chosen.householdForm];
				source.caseSelections = [
					member,
					{
						...member,
						uuid: testUuid("second"),
						name: "Second",
						tag: "second",
						source: { kind: "choose", module: chosen.households },
					},
				];
				source.formLinks = [
					{
						uuid: testUuid("continue"),
						target: {
							type: "form",
							moduleUuid: chosen.members,
							formUuid: chosen.memberForm,
						},
					},
				];
			}),
		);
		const parent = doc.forms[chosen.memberForm];
		const menu = doc.modules[chosen.households];

		// The root's first form supplies the child's first key even though
		// that form writes no link and has no after-submit destination.
		const first = testUuid("first");
		const root = edit(doc, {
			kind: "addForm",
			moduleUuid: menu.uuid,
			after: null,
			form: {
				uuid: first,
				id: "first",
				name: "First",
				type: "followup",
				caseOperations: [
					{ action: "own", uuid: testUuid("own"), id: "member" },
				],
			},
		});
		const aligned = edit(root, {
			kind: "moveModule",
			uuid: chosen.members,
			parentModuleUuid: menu.uuid,
			after: null,
		});
		return { doc, parent, menu, check, first, aligned };
	}

	it("keeps later Android choices when replacing the first choice’s list", () => {
		const { aligned, first: root, check } = repeatedMembers();
		const complete = edit(aligned, {
			kind: "addField",
			parentUuid: root,
			field: {
				kind: "text",
				uuid: testUuid("root-note"),
				id: "note",
				label: proseText("Note"),
			},
		});
		const form = chosen.householdForm;
		const first = aligned.forms[form].caseSelections?.[0];
		if (!first) throw new Error("Expected the first member choice.");
		const list = testUuid("other-members");
		const choose = (module: Uuid): Mutation => ({
			kind: "updateForm",
			uuid: form,
			patch: {},
			entryChange: {
				operation: "edit-choice",
				uuid: first.uuid,
				patch: { source: { kind: "choose", module } },
			},
		});
		const before = apply(complete, [
			{
				kind: "addModule",
				module: {
					uuid: list,
					id: "other_members",
					name: "Other members",
					caseType: "member",
					caseListMenuItem: {},
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
				},
			},
			choose(list),
		]);
		const remove = { kind: "removeModule" as const, uuid: list };
		// A document diff removes the menu before redirecting the choice.
		// The second choice keeps its own tag and can still supply a village.
		const choices = automaticCarryInputs(before, form)?.choices;
		expect(choices).toHaveLength(2);
		const between = edit(before, remove);
		expect(automaticCarryInputs(between, form)?.choices).toEqual([
			choices?.[1],
		]);
		const after = apply(before, [remove, choose(chosen.members)]);
		expect(after.forms[form].caseSelections).toEqual(
			aligned.forms[form].caseSelections,
		);
		check(after, false);

		const invalid = mutationCommitVerdict(
			before,
			[remove],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(invalid.ok ? [] : invalid.findings).toContainEqual(
			expect.objectContaining({
				code: "FORM_ENTRY_SETUP",
				location: expect.objectContaining({ formUuid: form }),
			}),
		);
	});

	it("rematches repeated choices when an implicit tag changes on the destination or its root", () => {
		const { doc, parent, menu, check, first, aligned } = repeatedMembers();
		check(doc, false);

		const field = {
			uuid: testUuid("reserved"),
			kind: "text" as const,
			id: "case_load_member0",
			label: proseText("Note"),
		};
		const add = (current: BlueprintDoc, parentUuid: Uuid) =>
			edit(current, { kind: "addField", parentUuid, field });
		const collision = add(doc, parent.uuid);
		check(collision, true);
		check(
			edit(collision, {
				kind: "updateField",
				uuid: field.uuid,
				targetKind: "text",
				patch: { id: "note" },
			}),
			false,
		);
		check(edit(collision, { kind: "removeField", uuid: field.uuid }), false);
		const hold = (current: BlueprintDoc, formUuid: Uuid, tag: string | null) =>
			edit(current, {
				kind: "holdPlacements",
				holds: [
					{
						target: "form-selection",
						formUuid,
						selectionUuid: implicitFormSelectionId(formUuid, menu.uuid),
						placement: tag ? { kind: "selection-tag", tag } : null,
					},
				],
			});
		const held = hold(doc, parent.uuid, "other");
		check(held, true);
		check(hold(held, parent.uuid, null), false);

		check(aligned, false);
		check(add(aligned, first), true);
		check(hold(aligned, first, "other"), true);
	});

	function villagePicker(id: string) {
		return {
			kind: "single_select" as const,
			uuid: testUuid("village-choice"),
			id,
			label: proseText("Village"),
			optionsSource: {
				kind: "cases" as const,
				caseType: "village",
				labelProperty: "case_name",
				filter: exists(ancestorPath(relationStep("guardian"))),
			},
		};
	}

	function expectLostGuardian(
		doc: BlueprintDoc,
		uuid: Uuid,
		toParentUuid: Uuid,
		picker: Uuid,
	) {
		assertAdmittedDoc(doc);
		const command = {
			kind: "moveField" as const,
			uuid,
			toParentUuid,
			after: null,
		};
		const verdict = mutationCommitVerdict(
			doc,
			[command],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok ? [] : verdict.findings).toContainEqual(
			expect.objectContaining({
				code: "CASE_SELECT_FILTER_INVALID",
				location: expect.objectContaining({ fieldUuid: picker }),
				details: expect.objectContaining({ checkCode: "relation-destination" }),
			}),
		);
		expect(
			fieldPlacementVerdict(doc, {
				uuid,
				toParentUuid,
				kind: doc.fields[uuid].kind,
			}),
		).toMatchObject({ ok: false, reason: "expression-invalid-after-move" });
		return command;
	}

	it("refuses moving a question whose new root name would remove the link its choices need", () => {
		const { first, aligned } = repeatedMembers();
		const group = testUuid("details");
		const field = villagePicker("case_load_member0");
		const { uuid } = field;
		const grouped = edit(aligned, {
			kind: "addField",
			parentUuid: first,
			field: { kind: "group", uuid: group, id: "details" },
		});
		const doc = edit(grouped, { kind: "addField", parentUuid: group, field });
		// At the root the question displaces the first load's tag. The
		// destination reuses the first member and no village gets a guardian.
		const command = expectLostGuardian(doc, uuid, first, uuid);

		// A similar name that takes no load's place still shares inference.
		const free = edit(doc, {
			kind: "updateField",
			uuid,
			targetKind: "single_select",
			patch: { id: "case_load_member9" },
		});
		const allowed = apply(free, [command]);
		expect(shareInferenceAcrossMove(free, allowed, new Set([uuid]))).toBe(true);
	});

	function passingMember(entry: "ordinary" | "shared") {
		const { doc: updated, member, check } = memberUpdate("link");
		const householdNote = uuidByFieldId(updated, "household_note");
		const optional = testUuid("optional");
		const group = testUuid("enrollment");
		const operationUuid = testUuid("convert");
		const doc = editDoc(updated, (doc) => {
			doc.appSettings.runsOnlyOn = "android";
			// The destination saves only the link and keeps the incoming type.
			const own = memberOwn(doc);
			delete own.writes;
			own.placement = {
				kind: "save-to-case",
				path: ["nova_operations", "save_guardian"],
				noImplicitUpdate: true,
			};
			const menu = doc.modules[chosen.households];
			menu.caseType = "member";
			if (!menu.caseListConfig) throw new Error("Expected the source list.");
			menu.caseListConfig.additionalCaseTypes = ["village"];
			const source = doc.forms[chosen.householdForm];
			const link = {
				uuid: testUuid("continue"),
				target: {
					type: "form" as const,
					moduleUuid: chosen.members,
					formUuid: chosen.memberForm,
				},
			};
			if (entry === "ordinary") source.formLinks = [link];
			else {
				// Only the shared entry continues. In an Advanced menu Search
				// can select a village even though browsing lists just members.
				menu.caseListConfig.searchInputs = [
					simpleSearchInputDef(
						testUuid("search"),
						"name",
						"Name",
						"text",
						"case_name",
					),
				];
				const choice = {
					...member,
					uuid: testUuid("source-choice"),
					source: { kind: "choose" as const, module: chosen.households },
				};
				source.caseSelections = [choice];
				const uuid = testUuid("shared-source");
				doc.forms[uuid] = {
					uuid,
					id: "shared_source",
					name: "Shared source",
					type: "followup",
					shadowOf: {
						form: chosen.householdForm,
						selections: [replacementFormSelection(choice)],
					},
					formLinks: [link],
				};
				doc.formOrder[chosen.households].push(uuid);
				doc.fieldOrder[uuid] = [];
			}
			addFixtureField(doc, chosen.householdForm, {
				kind: "group",
				uuid: optional,
				id: "optional",
				relevant: eq(formField(householdNote), literal("join")),
			});
			addFixtureField(doc, optional, {
				kind: "group",
				uuid: group,
				id: "enrollment",
			});
			source.caseOperations?.push({
				uuid: operationUuid,
				id: "convert",
				action: "update",
				caseType: "member",
				target: { kind: "session" },
				retype: "member",
			});
			addFixtureField(doc, group, {
				kind: "case_change",
				uuid: testUuid("convert-position"),
				id: "convert",
				operationUuid,
			});
		});
		const source = doc.forms[chosen.householdForm];
		return { doc, source, group, optional, own: memberOwn(doc), check };
	}

	function guardedObservation(villageType: "date" | "int") {
		const {
			doc: passing,
			source,
			optional,
			own: passingOwn,
		} = passingMember("ordinary");
		const passingGroup = passing.fields[optional];
		if (
			passingGroup.kind !== "group" ||
			!passingGroup.relevant ||
			!passingOwn.links?.[0] ||
			passingOwn.placement?.kind !== "save-to-case"
		)
			throw new Error("Expected the optional change and saved guardian.");
		const change: Mutation = {
			kind: "updateField",
			uuid: optional,
			targetKind: "group",
			patch: { relevant: passingGroup.relevant },
		};
		const note = uuidByFieldId(passing, "member_note");
		// Initially the source converts every village to a member. In the
		// destination, the guardian guard writes member after the answer.
		const doc = editDoc(passing, (doc) => {
			doc.modules[chosen.villages].caseListConfig = caseListConfig([
				{ field: "case_name", header: "Name" },
			]);
			const group = doc.fields[optional];
			const own = memberOwn(doc);
			const link = own.links?.[0];
			if (
				group.kind !== "group" ||
				!link ||
				own.placement?.kind !== "save-to-case"
			)
				throw new Error("Expected the optional change and saved guardian.");
			delete group.relevant;
			delete link.nativeIndex;
			delete own.placement.noImplicitUpdate;
			own.writes = [{ property: "observation", value: term(formField(note)) }];
			for (const type of doc.caseTypes ?? []) {
				if (type.name !== "member" && type.name !== "village") continue;
				type.properties.push({
					name: "observation",
					label: proseText("Observation"),
					data_type: type.name === "member" ? "text" : villageType,
				});
			}
		});
		return { doc, source, optional, own: memberOwn(doc), change };
	}

	/** The uuid of the member visit `addMemberVisit` adds as `name`. */
	const memberVisitUuid = (name: string) => testUuid(name.toLowerCase());

	/** Add a member visit named `name` to `menu` of the writable `doc`. */
	function addMemberVisit(doc: BlueprintDoc, menu: Uuid, name: string) {
		const id = name.toLowerCase();
		const uuid = memberVisitUuid(name);
		doc.forms[uuid] = {
			uuid,
			id,
			name,
			type: "followup",
			caseOperations: [
				{ uuid: testUuid(`${id}-own`), id: "member", action: "own" },
			],
		};
		doc.formOrder[menu].push(uuid);
		addFixtureField(doc, uuid, {
			kind: "text",
			uuid: testUuid(`${id}-note`),
			id: `${id}_note`,
			label: proseText("Note"),
		});
		return doc.forms[uuid];
	}

	// Review already offers members and villages. The explicit assignment
	// queues Finish only for a member ID. Review can change that member to
	// a village while the range of types Review submits stays the same.
	function queueMember(base: BlueprintDoc) {
		const first = testUuid("review");
		const link = base.forms[chosen.householdForm].formLinks?.[0];
		if (!link) throw new Error("Expected the member destination.");
		const doc = editDoc(base, (doc) => {
			const start = addMemberVisit(doc, chosen.households, "Start");
			const review = doc.forms[chosen.householdForm];
			const finish = doc.forms[chosen.memberForm];
			const convert = review.caseOperations?.find((op) => op.id === "convert");
			if (convert?.action !== "update")
				throw new Error("Expected the member type change and destination.");
			convert.retype = "village";
			delete review.formLinks;
			review.postSubmit = "app_home";
			delete finish.caseSelections;
			finish.postSubmit = "app_home";
			start.formLinks = [
				{
					uuid: first,
					target: {
						type: "form",
						moduleUuid: chosen.households,
						formUuid: chosen.householdForm,
					},
				},
				{
					...link,
					datums: [
						{
							name: { kind: "selected-case", module: chosen.members },
							xpath: chosenCase(chosen.households),
						},
					],
				},
			];
		});
		return { doc, start: memberVisitUuid("Start"), first, last: link.uuid };
	}

	it("refreshes a linked column when a form changes a case already queued on Android", () => {
		const { doc: passing, optional, check } = passingMember("ordinary");
		const { doc: queued, start, first, last } = queueMember(passing);
		const doc = withIndex(queued);
		check(doc, false);
		const hidden = edit(doc, {
			kind: "updateField",
			uuid: optional,
			targetKind: "group",
			patch: { relevant: { kind: "match-none" } },
		});
		check(hidden, true);
		check(
			edit(doc, {
				kind: "moveFormLink",
				formUuid: start,
				uuid: last,
				after: null,
			}),
			true,
		);
		check(
			edit(doc, {
				kind: "updateFormLink",
				formUuid: start,
				uuid: first,
				patch: { condition: { kind: "match-none" } },
			}),
			true,
		);
		check(
			edit(doc, {
				kind: "setAppSettings",
				settings: { runsOnlyOn: "web-apps" },
			}),
			true,
		);
	});

	it("refreshes a linked column when a nested form changes a case already queued on Android", () => {
		const { doc: passing, optional, check } = passingMember("ordinary");
		const { doc: queued, start } = queueMember(passing);
		const doc = withIndex(
			editDoc(queued, (doc) => {
				const link = doc.forms[start].formLinks?.[0];
				if (!link) throw new Error("Expected the link to Review.");
				const middle = addMemberVisit(doc, chosen.households, "Middle");
				middle.formLinks = [{ ...link, uuid: testUuid("to-review") }];
				link.target = {
					type: "form",
					moduleUuid: chosen.households,
					formUuid: middle.uuid,
				};
			}),
		);
		check(doc, false);
		check(
			edit(doc, {
				kind: "updateField",
				uuid: optional,
				targetKind: "group",
				patch: { relevant: { kind: "match-none" } },
			}),
			true,
		);
	});

	it("rechecks a queued answer when an intervening group can change the case type", () => {
		const {
			doc: observed,
			source,
			optional,
			change,
		} = guardedObservation("date");
		const { doc: queued, start } = queueMember(
			editDoc(observed, (doc) => {
				delete memberOwn(doc).links;
			}),
		);
		const doc = withIndex(
			editDoc(queued, (doc) => {
				const group = doc.fields[optional];
				if (group.kind !== "group")
					throw new Error("Expected the optional group.");
				group.relevant = { kind: "match-none" };
			}),
		);
		assertAdmittedDoc(doc);
		const next = edit(doc, change);
		expect(incrementalValidationScope(doc, [change], next)?.formUuids).toEqual(
			new Set([start, source.uuid, chosen.memberForm]),
		);
		const full = mutationCommitVerdict(
			doc,
			[change],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(full.ok ? [] : full.findings).toContainEqual(
			expect.objectContaining({
				code: "CASE_OPERATION_TARGET_TYPE_MISMATCH",
				location: expect.objectContaining({ formUuid: chosen.memberForm }),
				details: expect.objectContaining({ reason: "type-change" }),
			}),
		);
		expect(
			mutationCommitVerdictWithPrevalidation(
				doc,
				[change],
				LOOKUP_CONTEXT_UNAVAILABLE,
			),
		).toEqual(full);
	});

	it("refreshes a linked column when Back keeps a different case from Home on Android", () => {
		const { doc: updated, check } = memberUpdate("link");
		const doc = withIndex(
			editDoc(updated, (doc) => {
				doc.appSettings.runsOnlyOn = "android";
				delete doc.forms[chosen.memberForm].caseSelections;
				const own = memberOwn(doc);
				delete own.writes;
				own.placement = {
					kind: "save-to-case",
					path: ["nova_operations", "save_guardian"],
					noImplicitUpdate: true,
				};
				for (const form of Object.values(doc.forms))
					form.postSubmit = "app_home";
				// Members saves the link. The first choice at Home can supply its
				// ID after Back even though Members still has a separate screen.
				doc.moduleOrder = [chosen.households, chosen.villages, chosen.members];
				doc.modules[chosen.villages].formsInMenuAbove = true;
			}),
		);
		check(doc, false);
		const changed = edit(doc, {
			kind: "updateModule",
			uuid: chosen.households,
			patch: { formsInMenuAbove: true },
		});
		check(changed, true);
		const reordered = edit(changed, {
			kind: "moveModule",
			uuid: chosen.households,
			parentModuleUuid: null,
			after: chosen.villages,
		});
		check(reordered, false);
		// An Advanced load in the other menu breaks the shared first choice.
		check(
			edit(reordered, {
				kind: "updateModule",
				uuid: chosen.households,
				patch: { autoSelectSingle: true },
			}),
			true,
		);
		check(
			edit(doc, {
				kind: "setAppSettings",
				settings: { runsOnlyOn: "web-apps" },
			}),
			true,
		);
	});

	it("refreshes a linked column when Previous can keep a choice across sibling forms", () => {
		const { doc: passing, source, check } = passingMember("ordinary");
		const choice = passing.forms[chosen.memberForm].caseSelections?.[0];
		if (!choice || !source.formLinks?.[0])
			throw new Error("Expected the member choice and link.");
		const reviewUuid = memberVisitUuid("Review");
		const doc = withIndex(
			editDoc(passing, (doc) => {
				doc.forms[chosen.memberForm].postSubmit = "app_home";
				const review = addMemberVisit(doc, chosen.members, "Review");
				const link = doc.forms[chosen.householdForm].formLinks?.[0];
				if (!link) throw new Error("Expected the member link.");
				link.target = {
					type: "form",
					moduleUuid: chosen.members,
					formUuid: review.uuid,
				};
				review.postSubmit = "previous";
				review.caseSelections = [
					{ ...choice, uuid: testUuid("review-member") },
				];
			}),
		);
		check(doc, false);
		check(
			edit(doc, {
				kind: "updateForm",
				uuid: reviewUuid,
				patch: { postSubmit: "app_home" },
			}),
			true,
		);

		// A third entry that never writes an index or follows a link can
		// still change whether the menu and Review share a first choice.
		const compare = testUuid("compare");
		const second = testUuid("second-member");
		const aligned = edit(doc, {
			kind: "addForm",
			moduleUuid: chosen.members,
			form: {
				uuid: compare,
				id: "compare",
				name: "Compare",
				type: "followup",
				postSubmit: "app_home",
				caseSelections: [
					{ ...choice, uuid: testUuid("first-member") },
					{ ...choice, uuid: second, name: "Second", tag: "second" },
				],
				caseOperations: [
					{ uuid: testUuid("compare-own"), id: "member", action: "own" },
				],
			},
		});
		check(aligned, false);
		const apart = edit(aligned, {
			kind: "updateForm",
			uuid: compare,
			patch: {},
			entryChange: { operation: "move-choice", uuid: second, after: null },
		});
		check(apart, true);
		check(edit(apart, { kind: "removeForm", uuid: compare }), false);
	});

	it.each([
		"column",
		"write only",
		"without index",
		"undeclared",
		"changed writer",
	] as const)(
		"checks the incoming property for a lone write after an Android form link (%s)",
		async (declaration) => {
			const { doc: observed, own, change } = guardedObservation("int");
			const doc = withIndex(
				editDoc(observed, (doc) => {
					if (
						declaration === "without index" ||
						declaration === "changed writer"
					)
						delete memberOwn(doc).links;
					if (declaration === "column")
						doc.modules[chosen.villages].caseListConfig = caseListConfig([
							{ field: "observation", header: "Observation" },
						]);
					if (declaration === "undeclared") {
						const village = doc.caseTypes?.find(
							(type) => type.name === "village",
						);
						if (!village) throw new Error("Expected a village case.");
						village.properties = village.properties.filter(
							(property) => property.name !== "observation",
						);
					}
				}),
			);
			assertAdmittedDoc(doc);
			const after = edit(doc, change);
			const held = (app: BlueprintDoc) => [
				...changesHeldAcrossUnlikeDeclarations(
					app,
					chosen.memberForm,
					chosen.members,
				),
			];
			expect(held(doc)).toEqual([]);
			expect(after.forms[chosen.memberForm].caseOperations).toHaveLength(1);
			expect(held(after)).toEqual(
				declaration === "undeclared" ? [] : [own.uuid],
			);
			// A new writer in HQ supplies a current type. Only a property
			// absent from the reading can need the previous declaration.
			const published =
				declaration === "changed writer"
					? produce(after, (draft) => {
							const property = draft.caseTypes
								?.find((type) => type.name === "village")
								?.properties.find((item) => item.name === "observation");
							const writer = draft.forms[
								chosen.villageForm
							].caseOperations?.find((op) => op.action === "own");
							if (!property || !writer)
								throw new Error("Expected the village property and form.");
							property.data_type = "text";
							writer.writes = [
								{
									property: "observation",
									value: term(formField(uuidByFieldId(after, "village_note"))),
								},
							];
						})
					: after;
			const result = readHqApp(
				await readBackInput(after, servedExport(published)),
			);
			expect(result.defects).toEqual([]);
			if (declaration === "undeclared" || declaration === "changed writer") {
				if (result.kind !== "read")
					throw new Error(JSON.stringify(result.findings));
				return;
			}
			expect(
				result.kind === "read" ? [] : result.findings.map(({ code }) => code),
			).toEqual([
				"questions/a-change-of-a-case-that-may-hold-several-types-writing-a-property-they-declare-unlike",
			]);
		},
	);

	function checkReviewedNote(
		source: BlueprintDoc,
		finish: Uuid,
		allowed: boolean,
		dateType = "reviewed",
	) {
		// Web Apps rechecks the episode choice. Android carries the ID of
		// the reviewed case allocated by the preceding form.
		const doc = withIndex(
			editDoc(source, (doc) => {
				doc.appSettings.runsOnlyOn = "web-apps";
				for (const type of doc.caseTypes ?? []) {
					if (type.name === "household" && dateType === type.name)
						type.properties.push({ name: "note", label: proseText("Note") });
					const note = type.properties.find((item) => item.name === "note");
					if (note) note.data_type = type.name === dateType ? "date" : "text";
				}
			}),
		);
		assertAdmittedDoc(doc);
		const result = mutationCommitVerdict(
			doc,
			[{ kind: "setAppSettings", settings: { runsOnlyOn: "android" } }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (allowed) {
			expect(result).toMatchObject({ ok: true });
			return;
		}
		expect(result.ok ? [] : result.findings).toContainEqual(
			expect.objectContaining({
				code: "CASE_OPERATION_TARGET_TYPE_MISMATCH",
				location: expect.objectContaining({ formUuid: finish }),
				details: expect.objectContaining({ reason: "type-change" }),
			}),
		);
	}

	it("checks the saved answer on a retyped child even when Finish writes no index", () => {
		const { doc: allocated, finish } = allocatedChildDoc(
			testUuid("reviewed-child"),
		);
		const own = allocated.forms[finish].caseOperations?.find(
			(op) => op.action === "own",
		);
		if (!own?.writes?.length || own.links?.length)
			throw new Error("Expected a saved note without a connection.");
		const doc = editDoc(allocated, (doc) => {
			operationOf(doc, finish, own.uuid).placement = {
				kind: "save-to-case",
				path: ["nova_operations", "finish_episode"],
			};
		});
		checkReviewedNote(doc, finish, false);
	});

	it("refreshes the linked column when Hidden Values pass a new child's ID to a type change", () => {
		const {
			doc: allocated,
			start,
			finish,
		} = allocatedChildDoc(testUuid("hidden-child"));
		const review = allocated.forms[start].caseOperations?.find(
			(op) => op.id === "review",
		);
		const save = allocated.forms[finish].caseOperations?.find(
			(op) => op.action === "own",
		);
		if (
			review?.action !== "create" ||
			review.target.kind !== "new" ||
			!review.target.expr ||
			!save
		)
			throw new Error("Expected a supplied episode ID and a saved note.");
		const original = {
			uuid: testUuid("original-id"),
			kind: "hidden" as const,
			id: "original_id",
			calculate: review.target.expr,
		};
		const copy = testUuid("copied-id");
		const menu = testUuid("reviewed-menu");
		const doc = withIndex(
			editDoc(allocated, (doc) => {
				doc.appSettings.runsOnlyOn = "android";
				addFixtureField(doc, start, original);
				addFixtureField(doc, start, {
					uuid: copy,
					kind: "hidden",
					id: "copied_id",
					calculate: term(formField(original.uuid)),
				});
				// The create captures the ID on open. The later update can use
				// the Hidden Values after their calculations have run.
				delete operationOf(doc, start, review.uuid).retype;
				doc.forms[start].caseOperations?.push({
					uuid: testUuid("convert-child"),
					id: "convert",
					action: "update",
					caseType: "episode",
					target: { kind: "expression", expr: term(formField(copy)) },
					retype: "reviewed",
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "convert"],
						keepTargetId: true,
					},
				});
				const saved = operationOf(doc, finish, save.uuid);
				saved.placement = {
					kind: "save-to-case",
					path: ["nova_operations", "finish_episode"],
				};
				saved.links = [
					{
						identifier: "prior",
						relationship: "child",
						targetType: "episode",
						target: { kind: "expression", expr: term(literal("prior-id")) },
						nativeIndex: "lookup",
					},
				];
				doc.modules[menu] = {
					uuid: menu,
					name: "Reviewed",
					id: "reviewed",
					caseType: "reviewed",
					caseListMenuItem: {},
					caseListConfig: resolveCaseListConfig({
						columns: [
							plainColumn(testUuid("prior-note"), "note", "Prior note", {
								via: [{ identifier: "prior" }],
							}),
						],
						searchInputs: [],
					}),
				};
				doc.moduleOrder.push(menu);
				doc.formOrder[menu] = [];
			}),
		);
		const check = (current: BlueprintDoc, open: boolean) => {
			// Only a reviewed child with a prior episode narrows the column
			// to episode notes. An open link can also read reviewed notes.
			expect(
				referencingCarrierUuids(
					current,
					casePropertyTargetKey("reviewed", "note"),
				).includes(menu),
			).toBe(open);
			expect(current.refIndex).toEqual(buildReferenceIndex(current));
		};
		check(doc, false);
		check(
			edit(doc, {
				kind: "updateField",
				uuid: original.uuid,
				targetKind: "hidden",
				patch: { calculate: term(literal("other-id")) },
			}),
			true,
		);
		const pending = edit(doc, { kind: "removeField", uuid: original.uuid });
		check(pending, true);
		check(
			edit(pending, { kind: "addField", parentUuid: start, field: original }),
			false,
		);
	});

	it.each([
		"two choices",
		"empty suffix",
		"nested empty prefix",
		"optional answer",
		"fixed prefix",
		"fixed suffix",
		"literal alternative",
		"calculated choice",
		"whole substring",
		"recovered substring",
		"recovered middle",
		"calculated prefix",
		"substring condition",
		"condition only",
		"typed lookup",
		"typed unlink",
		"raw unlink",
	] as const)("checks a calculated carried ID (%s)", (mode) => {
		const {
			doc: allocated,
			episodes,
			finish,
			note,
		} = allocatedChildDoc(testUuid("calculated-child"));
		const own = allocated.forms[finish].caseOperations?.find(
			(op) => op.action === "own",
		);
		if (!own?.writes?.length) throw new Error("Expected a saved note.");
		const writes = own.writes;
		const choice = (tag: string) => ({
			uuid: testUuid(tag),
			name: tag,
			tag,
			caseType: "episode",
			source: { kind: "choose" as const, module: episodes },
		});
		const first = choice("prior");
		const second = choice("current");
		const id = (selection: Uuid) =>
			term({
				kind: "session-datum",
				datum: { kind: "form-selection", selection },
			});
		const prior = id(first.uuid);
		const current = id(second.uuid);
		const usePrior = eq(formField(note), literal("prior"));
		const tail = (value: Expression, start: number): Expression => ({
			kind: "call",
			fn: "substr",
			args: [value, term(literal(start))],
		});
		let expr: Expression = ifExpr(usePrior, prior, current);
		if (mode === "whole substring") expr = tail(prior, 0);
		if (mode === "recovered middle")
			expr = {
				kind: "call",
				fn: "substr",
				args: [
					concat(term(literal("🌲")), prior, term(literal("-x"))),
					term(literal(2)),
					term(literal(-2)),
				],
			};
		if (mode === "recovered substring")
			expr = tail(concat(term(literal("x")), prior), 1);
		if (mode === "substring condition")
			expr = tail(
				ifExpr(eq(prior, current), term(literal("one")), term(literal("two"))),
				0,
			);
		if (mode === "empty suffix") expr = concat(expr, term(literal("")));
		if (mode === "nested empty prefix")
			expr = ifExpr(
				usePrior,
				concat(term(literal("")), expr),
				term(literal("other")),
			);
		if (mode === "optional answer") expr = concat(prior, term(formField(note)));
		if (mode === "fixed prefix") expr = concat(term(literal("other-")), expr);
		if (mode === "fixed suffix")
			expr = concat(prior, term(formField(note)), term(literal("-other")));
		if (mode === "condition only")
			expr = ifExpr(
				eq(prior, current),
				term(literal("one")),
				term(literal("two")),
			);
		if (mode === "literal alternative")
			expr = ifExpr(usePrior, prior, term(literal("other")));
		const unlink = mode === "typed unlink" || mode === "raw unlink";
		const calculated = {
			...choice("calculated"),
			source: {
				kind: "expression" as const,
				value:
					mode === "calculated prefix"
						? concat(term(literal("x")), prior)
						: ifExpr(eq(prior, literal("one")), prior, current),
			},
		};
		const carriesCalculated =
			mode === "calculated choice" || mode === "calculated prefix" || unlink;
		if (carriesCalculated) {
			expr = id(calculated.uuid);
			if (mode === "calculated prefix") expr = tail(expr, 1);
		}
		const typed = mode === "typed lookup" || mode === "typed unlink";
		const doc = editDoc(allocated, (doc) => {
			const form = doc.forms[finish];
			const saved = operationOf(doc, finish, own.uuid);
			delete saved.writes;
			form.caseSelections = carriesCalculated
				? [first, second, calculated]
				: [first, second];
			if (unlink) {
				// Keep the carried write check active for both variants. Only
				// the second change writes the property with unlike declarations.
				for (const type of doc.caseTypes ?? [])
					if (type.name === "episode" || type.name === "reviewed")
						type.properties.push({
							name: "comment",
							label: proseText("Comment"),
							data_type: "text",
						});
				saved.placement = {
					kind: "save-to-case",
					path: ["nova_operations", "save_comment"],
				};
				saved.writes = [{ property: "comment", value: term(literal("seen")) }];
			}
			form.caseOperations = [
				saved,
				{
					uuid: testUuid("save-note"),
					id: "save_note",
					action: "update",
					caseType: "episode",
					target: { kind: "expression", expr },
					writes,
					...(unlink && {
						links: [
							{
								identifier: "parent",
								relationship: "child" as const,
								targetType: "household",
								target: null,
							},
						],
					}),
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "save_note"],
						...(!typed && { keepTargetId: true as const }),
					},
				},
			];
		});
		const allowed =
			typed ||
			mode === "substring condition" ||
			mode === "condition only" ||
			mode === "fixed prefix" ||
			mode === "fixed suffix";
		checkReviewedNote(doc, finish, allowed);
		// Even when the ID can come from the reviewed episode, a complete
		// copy of it cannot name the household. Keep its date out of the
		// agreement for the two episode types' text.
		if (
			mode === "whole substring" ||
			mode === "recovered substring" ||
			mode === "recovered middle" ||
			mode === "calculated prefix" ||
			mode === "two choices"
		)
			checkReviewedNote(doc, finish, true, "household");
	});

	it("checks the carried village when a numeric cast returns its ID as text", () => {
		const { doc: observed, own, change } = guardedObservation("date");
		const member = observed.forms[chosen.memberForm].caseSelections?.[0];
		if (!member || !own.writes)
			throw new Error("Expected the member and its update.");
		const writes = own.writes;
		const id = (selection: Uuid) =>
			term({
				kind: "session-datum",
				datum: { kind: "form-selection", selection },
			});
		// A selected village can have the ID "42". Converting its ID to a
		// number and back can still reach that village in the next form.
		const calculated = testUuid("numeric-member");
		const doc = withIndex(
			editDoc(observed, (doc) => {
				const form = doc.forms[chosen.memberForm];
				const saved = memberOwn(doc);
				delete saved.writes;
				delete saved.links;
				form.caseSelections = [
					member,
					{
						uuid: calculated,
						caseType: "member",
						name: "Calculated",
						tag: "calculated",
						source: {
							kind: "expression",
							value: {
								kind: "call",
								fn: "string",
								args: [{ kind: "call", fn: "number", args: [id(member.uuid)] }],
							},
						},
					},
				];
				form.caseOperations = [
					saved,
					{
						uuid: testUuid("save-observation"),
						id: "save_observation",
						action: "update",
						caseType: "member",
						writes,
						target: { kind: "expression", expr: id(calculated) },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "save_observation"],
							keepTargetId: true,
						},
					},
				];
				doc.appSettings.runsOnlyOn = "web-apps";
			}),
		);
		const before = edit(doc, change);
		assertAdmittedDoc(before);
		const result = mutationCommitVerdict(
			before,
			[{ kind: "setAppSettings", settings: { runsOnlyOn: "android" } }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(result.ok ? [] : result.findings).toContainEqual(
			expect.objectContaining({
				code: "CASE_OPERATION_TARGET_TYPE_MISMATCH",
				location: expect.objectContaining({ formUuid: chosen.memberForm }),
				details: expect.objectContaining({ reason: "type-change" }),
			}),
		);
	});

	function checkReceivingForm(guarded: boolean) {
		const { doc: observed, source, change } = guardedObservation("date");
		const doc = withIndex(
			editDoc(observed, (doc) => {
				if (!guarded) delete memberOwn(doc).links;
			}),
		);
		assertAdmittedDoc(doc);
		const full = mutationCommitVerdict(
			doc,
			[change],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(full.ok ? [] : full.findings).toContainEqual(
			expect.objectContaining({
				code: "CASE_OPERATION_TARGET_TYPE_MISMATCH",
				location: expect.objectContaining({ formUuid: chosen.memberForm }),
				details: expect.objectContaining({ reason: "type-change" }),
			}),
		);
		expect(
			mutationCommitVerdictWithPrevalidation(
				doc,
				[change],
				LOOKUP_CONTEXT_UNAVAILABLE,
			),
		).toEqual(full);
		const scope = (mutation: Mutation) => {
			const next = edit(doc, mutation);
			expect(inferenceFingerprint(next)).toBe(inferenceFingerprint(doc));
			return incrementalValidationScope(doc, [mutation], next);
		};
		expect(scope(change)?.formUuids).toEqual(
			new Set([source.uuid, chosen.memberForm]),
		);
		expect(
			scope({
				kind: "updateField",
				uuid: uuidByFieldId(doc, "household_note"),
				targetKind: "text",
				patch: { label: proseText("New note") },
			})?.formUuids,
		).toEqual(new Set([source.uuid]));
	}

	it.each([true, false])(
		"rechecks the receiving form when Android can pass a village to a saved answer (guarded %s)",
		checkReceivingForm,
	);

	it.each(["ordinary", "shared"] as const)(
		"rechecks a village picker when moving a type change in the %s entry passing a case on Android",
		(entry) => {
			const { doc: passing, source, group } = passingMember(entry);
			const picker = villagePicker("village");
			const doc = withIndex(
				editDoc(passing, (doc) => {
					addFixtureField(doc, group, picker);
				}),
			);
			// At the root the update always runs. The next form can no longer
			// receive a village, so the picker loses its only guardian link.
			expectLostGuardian(doc, group, source.uuid, picker.uuid);
		},
	);

	it("keeps both guardian owners while the source group condition is pending on Android", () => {
		const { doc, optional, own } = passingMember("ordinary");
		const unbound = produce(doc, (draft) => {
			const group = draft.fields[optional];
			if (group.kind !== "group") throw new Error("Expected the source group.");
			delete group.relevant;
		});
		const owners = (pending?: ReadonlySet<Uuid>) =>
			[
				...caseOperationsWithLinkTypes(
					unbound,
					chosen.memberForm,
					"member",
					undefined,
					pending && { groups: pending },
				),
			].find(({ operation }) => operation.uuid === own.uuid)?.types;
		// The same frozen form can be read before and during binding.
		// Only the pending condition lets a village skip the type change.
		expect(owners()).toEqual(new Set(["member"]));
		expect(owners(new Set([optional]))).toEqual(new Set(["member", "village"]));
		expect(owners()).toEqual(new Set(["member"]));
	});

	it("tracks the selected case passed to another form on Android", () => {
		const { doc, check } = sharedUpdate("link");
		// Both menus load members. The first is Basic and can also select
		// villages. Only the second form writes a guardian link.
		const formUuid = chosen.householdForm;
		const source = edit(doc, {
			kind: "updateModule",
			uuid: chosen.households,
			patch: { caseType: "member" },
		});
		const target = {
			type: "form" as const,
			moduleUuid: chosen.members,
			formUuid: chosen.memberForm,
		};
		const link = { uuid: testUuid("continue"), target };
		const linked = edit(source, { kind: "addFormLink", formUuid, link });
		check(linked, true);
		const mixed = edit(linked, {
			kind: "setCaseListMeta",
			uuid: chosen.households,
			patch: { additionalCaseTypes: ["village"] },
		});
		check(mixed, false);
		check(
			edit(mixed, {
				kind: "updateFormLink",
				formUuid,
				uuid: link.uuid,
				patch: { condition: { kind: "match-none" } },
			}),
			true,
		);
		const web = edit(mixed, {
			kind: "setAppSettings",
			settings: { runsOnlyOn: "web-apps" },
		});
		check(web, true);
		check(
			edit(web, {
				kind: "setAppSettings",
				settings: { runsOnlyOn: "android" },
			}),
			false,
		);
		check(
			edit(mixed, {
				kind: "updateModule",
				uuid: chosen.households,
				patch: { autoSelectSingle: true },
			}),
			true,
		);
		const away = edit(mixed, {
			kind: "updateFormLink",
			formUuid,
			uuid: link.uuid,
			patch: {
				target: {
					type: "form",
					moduleUuid: chosen.villages,
					formUuid: chosen.villageForm,
				},
				condition: eq(prop("member", "village_name"), literal("North")),
			},
		});
		check(away, true);
		const fallback = edit(away, {
			kind: "setFormOtherwise",
			formUuid,
			otherwise: { kind: "link", uuid: testUuid("fallback"), target },
		});
		check(fallback, false);
		check(
			edit(fallback, { kind: "setFormOtherwise", formUuid, otherwise: null }),
			true,
		);

		// A listing menu can be the route to a form. Removing the form
		// from that route breaks the match until the route offers it again.
		const route = testUuid("listed-members");
		const listed = edit(mixed, {
			kind: "addModule",
			module: {
				uuid: route,
				id: "listed_members",
				name: "Listed members",
				formsFromMenu: { menuUuid: chosen.members },
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
			},
		});
		const routed = edit(listed, {
			kind: "updateFormLink",
			formUuid,
			uuid: link.uuid,
			patch: { target: { ...target, moduleUuid: route } },
		});
		check(routed, false);
		const show = (current: BlueprintDoc, included: boolean) =>
			edit(current, {
				kind: "updateModule",
				uuid: route,
				patch: {},
				listedForm: {
					sourceUuid: chosen.members,
					formUuid: chosen.memberForm,
					included,
				},
			});
		const hidden = show(routed, false);
		check(hidden, true);
		check(show(hidden, true), false);
	});

	it.each(["link", "linked write"] as const)(
		"follows the extra case types offered by a shared entry’s list (%s)",
		(mode) => {
			const { shared, uuid, member, check } = sharedUpdate(mode);
			check(shared, true);
			// Only the shared entry uses the Households list. Android can
			// select a village in Search. Browsing stays on households.
			const offer = (current: BlueprintDoc, include: boolean) =>
				edit(current, {
					kind: "setCaseListMeta",
					uuid: chosen.households,
					patch: { additionalCaseTypes: include ? ["village"] : null },
				});
			const browse = offer(shared, true);
			check(browse, true);
			const prompt = testUuid("search-households");
			const mixed = edit(browse, {
				kind: "addSearchInput",
				moduleUuid: chosen.households,
				searchInput: simpleSearchInputDef(
					prompt,
					"name",
					"Name",
					"text",
					"case_name",
				),
			});
			check(mixed, false);
			check(offer(mixed, false), true);
			const web = edit(mixed, {
				kind: "setAppSettings",
				settings: { runsOnlyOn: "web-apps" },
			});
			check(web, true);
			check(
				edit(web, { kind: "setAppSettings", settings: { runsOnlyOn: null } }),
				false,
			);
			const never = { kind: "match-none" } as const;
			for (const patch of [{ searchCondition: never }, { filter: never }])
				check(
					edit(mixed, {
						kind: "setCaseListMeta",
						uuid: chosen.households,
						patch,
					}),
					true,
				);
			check(
				edit(mixed, {
					kind: "updateModule",
					uuid: chosen.households,
					patch: { formsInMenuAbove: true },
				}),
				true,
			);
			check(
				edit(mixed, {
					kind: "removeSearchInput",
					moduleUuid: chosen.households,
					uuid: prompt,
				}),
				true,
			);
			const filter = { uuid: testUuid("all"), kind: "match-all" as const };
			const filtered = edit(browse, {
				kind: "setCaseListMeta",
				uuid: chosen.households,
				patch: { searchFilterEdit: { operation: "add", filter } },
			});
			check(filtered, false);
			check(
				edit(filtered, {
					kind: "setCaseListMeta",
					uuid: chosen.households,
					patch: {
						searchFilterEdit: { operation: "remove", uuid: filter.uuid },
					},
				}),
				true,
			);
			const configure = (
				current: BlueprintDoc,
				settings: Pick<
					Extract<Mutation, { kind: "updateModule" }>,
					"caseSearchConfigPatch" | "caseSearchConfigOperation"
				>,
			) =>
				edit(current, {
					kind: "updateModule",
					uuid: chosen.households,
					patch: {},
					...settings,
				});
			const enabled = configure(browse, {
				caseSearchConfigOperation: "enable",
			});
			check(enabled, false);
			check(
				configure(mixed, {
					caseSearchConfigPatch: { searchButtonDisplayCondition: never },
				}),
				true,
			);
			check(
				configure(enabled, { caseSearchConfigOperation: "disable-if-unused" }),
				true,
			);
			const primary = configure(mixed, {
				caseSearchConfigPatch: { resultRecordTypes: "primary-only" },
			});
			check(primary, true);
			check(
				configure(primary, {
					caseSearchConfigPatch: { resultRecordTypes: null },
				}),
				false,
			);
			check(
				configure(mixed, { caseSearchConfigPatch: { formsReadSearch: true } }),
				true,
			);
			const switched = edit(mixed, {
				kind: "updateForm",
				uuid,
				patch: {},
				entryChange: {
					operation: "edit-choice",
					uuid: member.uuid,
					patch: { caseType: member.caseType, source: member.source },
				},
			});
			check(switched, true);
			const cleared = edit(mixed, {
				kind: "updateModule",
				uuid: chosen.households,
				patch: { caseListConfig: null },
			});
			check(cleared, true);
			const removed = edit(mixed, {
				kind: "removeModule",
				uuid: chosen.households,
			});
			check(removed, true);
			check(
				edit(removed, {
					kind: "addModule",
					module: mixed.modules[chosen.households],
				}),
				false,
			);
		},
	);

	it("updates a linked column when a shared entry can supply one ID for two choices", () => {
		const { doc, shared, uuid, parent, check } = sharedVisit();
		// Two manual choices name distinct types. If a calculation picks
		// the member's ID, the earlier change can put the link on a village.
		check(doc, true);
		check(shared, false);
		check(edit(shared, { kind: "removeForm", uuid }), true);
		const retarget = (parentFormUuid: Uuid): Mutation => ({
			kind: "updateForm",
			uuid,
			patch: {},
			entryChange: { operation: "change-shared-form", parentFormUuid },
		});
		const away = edit(shared, retarget(chosen.householdForm));
		check(away, true);
		// Retargeting copies the new parent's manual choices.
		const back = retarget(parent.uuid);
		const plan = planReferenceIndexMaintenance(away, back);
		expect(plan.previousRelationEvidence?.has(parent.uuid)).toBe(true);
		check(edit(away, back), true);
	});

	it("keeps a constant false change excluded with or without an unrelated question", () => {
		const { shared, parent, fieldUuid, check } = sharedVisit("constant");
		const empty = edit(shared, { kind: "removeField", uuid: fieldUuid });
		check(empty, true);
		const add: Mutation = {
			kind: "addField",
			parentUuid: parent.uuid,
			field: shared.fields[fieldUuid],
		};
		const plan = planReferenceIndexMaintenance(empty, add);
		expect(plan.previousRelationEvidence?.has(parent.uuid)).toBe(false);
		check(edit(empty, add), true);
	});

	it("allows another answer when Previous reopens the shared visit on the converted case", () => {
		const { shared, uuid, check } = sharedVisit("text");
		check(shared, true);
		check(
			edit(shared, {
				kind: "updateForm",
				uuid,
				patch: { postSubmit: "previous" },
			}),
			false,
		);
	});

	it("rules out a shared ID again when the answer separating two changes arrives", () => {
		const { shared, parent, fieldUuid, check } = sharedVisit("text");
		check(shared, true);
		const missing = edit(shared, { kind: "removeField", uuid: fieldUuid });
		check(missing, false);
		check(
			edit(missing, {
				kind: "addField",
				parentUuid: parent.uuid,
				field: shared.fields[fieldUuid],
			}),
			true,
		);
	});

	it("uses the current choice value to decide whether two changes can run together", () => {
		const { shared, fieldUuid, parent, option, other, check } =
			sharedVisit("choice");
		check(shared, true);
		const missing = edit(shared, {
			kind: "removeOption",
			fieldUuid,
			uuid: option.uuid,
		});
		check(missing, false);
		check(edit(missing, { kind: "addOption", fieldUuid, option }), true);
		const overlap = edit(shared, {
			kind: "updateOption",
			fieldUuid,
			uuid: option.uuid,
			option: { ...option, value: "convert" },
		});
		check(overlap, false);
		check(
			edit(overlap, {
				kind: "updateField",
				uuid: fieldUuid,
				targetKind: "single_select",
				patch: { optionsSource: { kind: "inline", options: [option, other] } },
			}),
			true,
		);
		const plan = planReferenceIndexMaintenance(shared, {
			kind: "removeOption",
			fieldUuid,
			uuid: other.uuid,
		});
		expect(plan.previousRelationEvidence?.has(parent.uuid)).toBe(false);
	});

	it.each(["followup", "registration"] as const)(
		"renaming a choice moves the referral and refreshes the linked column (%s)",
		(type) => {
			const formUuid = testUuid("visit-form");
			const fieldUuid = testUuid("decision");
			const reviewed = testUuid("reviewed-list");
			const option = {
				uuid: testUuid("archive"),
				value: "archive",
				label: proseText("Archive"),
			};
			const skip = {
				uuid: testUuid("skip"),
				value: "skip",
				label: proseText("Skip"),
			};
			const types = ["visit", "reviewed", "village"];
			const built = buildDoc({
				caseTypes: types.map((name) => ({
					name,
					properties: [{ name: "region", label: "Region" }],
				})),
				modules: [
					{
						name: "Visits",
						caseType: "visit",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{ uuid: formUuid, name: "Visit", type, postSubmit: "app_home" },
						],
					},
					{
						uuid: reviewed,
						name: "Reviewed",
						caseType: "reviewed",
						caseListMenuItem: {},
						caseListConfig: {
							columns: [
								plainColumn(testUuid("village-region"), "region", "Region", {
									via: [{ identifier: "referral" }],
								}),
							],
							searchInputs: [],
						},
					},
				],
			});
			const decision = formField(fieldUuid);
			const whenChosen = eq(decision, {
				kind: "choice",
				field: fieldUuid,
				options: [option.uuid],
			});
			const referral = {
				identifier: "referral",
				relationship: "child",
				targetType: "village",
			} as const;
			const connect = {
				uuid: testUuid("connect"),
				id: "connect",
				caseType: "visit",
				condition: eq(decision, literal("link")),
				links: [
					{
						...referral,
						target: {
							kind: "expression" as const,
							expr: term(literal("village-1")),
						},
						nativeIndex: "lookup" as const,
					},
				],
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "nova_condition_connect", "connect"],
				} satisfies SaveToCasePlacement,
			};
			const doc = withIndex(
				editDoc(built, (doc) => {
					addFixtureField(doc, formUuid, {
						uuid: fieldUuid,
						id: "decision",
						kind: "single_select",
						label: proseText("Decision"),
						optionsSource: { kind: "inline", options: [option, skip] },
					});
					const form = doc.forms[formUuid];
					if (type === "followup") {
						form.caseOperations?.push(
							{
								...connect,
								action: "update",
								target: { kind: "session" },
								placement: { ...connect.placement, noImplicitUpdate: true },
							},
							{
								uuid: testUuid("review"),
								id: "review",
								action: "update",
								target: { kind: "session" },
								caseType: "visit",
								retype: "reviewed",
								retypeCondition: whenChosen,
								placement: {
									kind: "save-to-case",
									path: ["nova_operations", "review"],
								},
							},
						);
					} else {
						// The connection uses the ID allocated on entry. Case Management
						// opens that same ID as a visit after the saved block runs.
						const name = testUuid("visit-name");
						addFixtureField(doc, formUuid, {
							uuid: name,
							kind: "text",
							id: "visit_name",
							label: proseText("Visit name"),
							required: { kind: "match-all" },
						});
						form.openCondition = whenChosen;
						form.caseOperations = [
							{
								uuid: testUuid("register"),
								id: "register",
								action: "own",
								name: term(formField(name)),
							},
							{
								...connect,
								action: "create",
								// A create carries its condition on the block itself.
								placement: {
									kind: "save-to-case",
									path: ["nova_operations", "connect"],
								},
								name: term(formField(name)),
								target: {
									kind: "new",
									expr: term({
										kind: "session-datum",
										datum: { kind: "new-case" },
									}),
								},
								retype: "reviewed",
							},
						];
					}
				}),
			);
			const check = (current: BlueprintDoc, onReviewed: boolean) => {
				assertAdmittedDoc(current);
				const graph = appCaseRelationCatalog(current);
				expect(graph.edges("visit", "referral")).toEqual(
					onReviewed ? [] : [referral],
				);
				expect(graph.edges("reviewed", "referral")).toEqual(
					onReviewed ? [referral] : [],
				);
				// Without a known destination the column can read any case
				// type. A referral on Reviewed narrows it to villages.
				const owners = types.filter((name) =>
					referencingCarrierUuids(
						current,
						casePropertyTargetKey(name, "region"),
					).includes(reviewed),
				);
				expect(owners).toEqual(onReviewed ? ["village"] : types);
				expect(current.refIndex).toEqual(buildReferenceIndex(current));
			};
			check(doc, type === "registration");
			const renamed = edit(doc, {
				kind: "updateOption",
				fieldUuid,
				uuid: option.uuid,
				option: { ...option, value: "link" },
			});
			check(renamed, type === "followup");
		},
	);

	it("checks a parent selection only when a new question can change how a case is carried", () => {
		const base = chosenCaseDoc();
		const question = (id: string) => ({
			kind: "text" as const,
			id,
			uuid: testUuid(id),
			label: proseText(id),
		});
		// During a form diff the operations and after-submit link arrive
		// before the question supplying the new member's name.
		const name = question("member_name");
		const note = uuidByFieldId(base, "village_note");
		const doc = withIndex(
			editDoc(base, (doc) => {
				const household = doc.caseTypes?.find(
					(type) => type.name === "household",
				);
				if (!household) throw new Error("Expected a household case type.");
				delete household.parent_type;
				household.properties.push({
					name: "region",
					label: proseText("Region"),
				});
				doc.modules[chosen.households].caseListConfig = resolveCaseListConfig({
					columns: [
						plainColumn(testUuid("village-region"), "region", "Region", {
							via: [{ identifier: "parent" }],
						}),
					],
					searchInputs: [],
				});
				for (const [form, caseType, targetType, identifier, answer] of [
					[chosen.villageForm, "household", "village", "home", note],
					[chosen.householdForm, "member", "household", "parent", name.uuid],
				] as const)
					doc.forms[form].caseOperations?.push({
						uuid: testUuid(`new-${caseType}`),
						id: `new_${caseType}`,
						action: "create",
						caseType,
						target: { kind: "new" },
						name: term(formField(answer)),
						links: [
							{
								identifier,
								targetType,
								target: { kind: "session" },
								relationship: "child",
							},
						],
					});
				doc.forms[chosen.householdForm].formLinks = [
					{
						uuid: testUuid("open-member"),
						target: {
							type: "form",
							moduleUuid: chosen.members,
							formUuid: chosen.memberForm,
						},
					},
				];
			}),
		);
		const readsHousehold = (current: BlueprintDoc) =>
			referencingCarrierUuids(
				current,
				casePropertyTargetKey("household", "region"),
			).includes(chosen.households);
		const add = (current: BlueprintDoc, field: ReturnType<typeof question>) =>
			produce(current, (draft) => {
				applyMutations(draft, [
					{ kind: "addField", parentUuid: chosen.householdForm, field },
				]);
			});
		// The advanced selection follows home. Supplying the missing answer
		// makes a basic subcase possible, so parent now reaches the village.
		expect(readsHousehold(doc)).toBe(true);
		const basic = add(doc, name);
		expect(readsHousehold(basic)).toBe(false);
		expect(basic.refIndex).toEqual(buildReferenceIndex(basic));
		const advanced = add(basic, question("subcase_0"));
		expect(readsHousehold(advanced)).toBe(true);
		expect(advanced.refIndex).toEqual(buildReferenceIndex(advanced));

		// A new question can itself supply a relation without changing a
		// case position or requiring either parent menu's layout.
		const hint = {
			...question("region_note"),
			relevant: eq(
				prop(
					"household",
					"region",
					ancestorPath({
						identifier: "parent",
						throughCaseType: "village",
					}),
				),
				literal("east"),
			),
		};
		const plan = planReferenceIndexMaintenance(advanced, {
			kind: "addField",
			parentUuid: chosen.householdForm,
			field: hint,
		});
		expect([...(plan.previousRelationEvidence?.keys() ?? [])]).toEqual([
			hint.uuid,
		]);
		const withHint = add(advanced, hint);
		expect(readsHousehold(withHint)).toBe(false);
		expect(withHint.refIndex).toEqual(buildReferenceIndex(withHint));
	});

	function memberConversion(reader: "column" | "filter") {
		const form = testUuid("household-visit");
		const members = testUuid("all-members");
		const answer = testUuid("name-answer");
		const group = testUuid("visits-only");
		const position = (id: string) => ({
			kind: "case_change" as const,
			uuid: testUuid(`${id}-position`),
			id,
			operationUuid: testUuid(`${id}-operation`),
		});
		const convert = position("convert");
		const link = position("assign");
		const target = { kind: "op", opUuid: testUuid("new-member") } as const;
		const built = buildDoc(
			{
				caseTypes: [
					{ name: "member", properties: [] },
					{ name: "visit", properties: [] },
					...["clinic", "household"].map((name) => ({
						name,
						properties: [{ name: "status", label: proseText("Status") }],
					})),
				],
				modules: [
					{
						name: "Households",
						caseType: "household",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								uuid: form,
								name: "Visit",
								type: "followup",
								fields: [
									f({ kind: "text", uuid: answer, id: "member_name" }),
									f({
										kind: "group",
										uuid: group,
										id: "visits_only",
										children: [f({ kind: "text", id: "visit_note" }), convert],
									}),
									link,
								],
							},
						],
					},
					{
						uuid: members,
						name: "Members",
						caseType: "member",
						caseListMenuItem: {},
						caseListConfig: {
							columns: [
								plainColumn(testUuid("guardian-status"), "status", "Status", {
									via: [{ identifier: "guardian" }],
								}),
							],
							searchInputs: [],
						},
					},
				],
			},
			(current) => {
				if (reader === "filter") {
					const visits = current.fields[group];
					if (visits.kind !== "group") throw new Error("Missing visits group.");
					visits.relevant = neq(formField(answer), literal("join"));
					current.modules[members].caseListConfig = {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						filter: exists(ancestorPath(relationStep("guardian"))),
					};
				}
				current.forms[form].caseOperations = [
					{
						uuid: target.opUuid,
						id: "enroll",
						action: "create",
						caseType: "member",
						target: { kind: "new" },
						name: term(formField(answer)),
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "enroll"],
						},
					},
					{
						uuid: convert.operationUuid,
						id: convert.id,
						action: "update",
						caseType: "member",
						target,
						retype: "visit",
					},
					{
						uuid: link.operationUuid,
						id: link.id,
						action: "update",
						caseType: "visit",
						target,
						links: [
							{
								identifier: "guardian",
								targetType: "household",
								target: { kind: "session" },
								relationship: "child",
							},
						],
					},
				];
			},
		);
		const doc = withIndex(built);
		return { doc, form, members, group, answer, link, convert };
	}

	it("rechecks another menu's filter when only visits can receive the guardian link", () => {
		const { doc, group, members } = memberConversion("filter");
		assertAdmittedDoc(doc);
		const edit: Mutation[] = [
			{
				kind: "updateField",
				targetKind: "group",
				uuid: group,
				patch: { relevant: null },
			},
		];
		const full = mutationCommitVerdict(doc, edit, LOOKUP_CONTEXT_UNAVAILABLE);
		expect(full.ok ? [] : full.findings).toContainEqual(
			expect.objectContaining({
				code: "CASE_LIST_FILTER_TYPE_ERROR",
				location: expect.objectContaining({ moduleUuid: members }),
			}),
		);
		const incremental = mutationCommitVerdictWithPrevalidation(
			doc,
			edit,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(incremental).toEqual(full);
	});

	it("derives the destination again when the link moves into the conversion group", () => {
		const { doc, group, link, convert } = memberConversion("filter");
		const moved = produce(doc, (draft) => {
			applyMutations(draft, [
				{
					kind: "moveField",
					uuid: link.uuid,
					toParentUuid: group,
					after: convert.uuid,
				},
			]);
		});
		shareInferenceAcrossMove(doc, moved, new Set([link.uuid]));
		expect(inferenceFingerprint(moved)).not.toBe(inferenceFingerprint(doc));
	});

	it.each(["text", "single_select"] as const)(
		"rechecks links in separate groups when their common %s answer arrives",
		(kind) => {
			const { doc, form, members, group, link } = memberConversion("column");
			const second = testUuid("visit-links");
			const fieldUuid = testUuid("action");
			const option = {
				uuid: testUuid("visit-choice"),
				value: "visit",
				label: proseText("Visit"),
			};
			const other = {
				uuid: testUuid("skip"),
				value: "skip",
				label: proseText("Skip"),
			};
			const answer = formField(fieldUuid);
			const visit = eq(answer, literal("visit"));
			// Imported blocks can be placed separately and refer to a question
			// that arrives later in the same diff. The link writes only its ID.
			const waiting = produce(doc, (draft) => {
				applyMutations(draft, [
					{
						kind: "updateField",
						uuid: group,
						targetKind: "group",
						patch: { relevant: visit },
					},
					{
						kind: "addField",
						parentUuid: form,
						field: {
							kind: "group",
							uuid: second,
							id: "visit_links",
							relevant:
								kind === "text"
									? visit
									: eq(answer, {
											kind: "choice",
											field: fieldUuid,
											options: [option.uuid],
										}),
						},
					},
					{
						kind: "moveField",
						uuid: link.uuid,
						toParentUuid: second,
						after: null,
					},
					{
						kind: "holdPlacements",
						holds: [
							{
								target: "case-operation",
								formUuid: form,
								operationUuid: link.operationUuid,
								placement: {
									kind: "save-to-case",
									parent: second,
									path: [link.id],
									noImplicitUpdate: true,
								},
							},
						],
					},
				]);
			});
			const check = (current: BlueprintDoc, together: boolean) => {
				// When both groups run together, only visits get a guardian.
				// Members then have an open column that can reach a clinic too.
				const readers = referencingCarrierUuids(
					current,
					casePropertyTargetKey("clinic", "status"),
				);
				expect(readers.includes(members)).toBe(together);
				expect(current.refIndex).toEqual(buildReferenceIndex(current));
			};
			check(waiting, false);
			const base = {
				uuid: fieldUuid,
				id: "action",
				label: proseText("Action"),
			};
			const supplied = edit(waiting, {
				kind: "addField",
				parentUuid: form,
				after: null,
				field:
					kind === "text"
						? { ...base, kind }
						: {
								...base,
								kind,
								optionsSource: { kind: "inline", options: [option, other] },
							},
			});
			check(supplied, true);
			if (kind === "text") return;
			const missing = edit(supplied, {
				kind: "removeOption",
				fieldUuid,
				uuid: option.uuid,
			});
			check(missing, false);
			check(edit(missing, { kind: "addOption", fieldUuid, option }), true);
			const changed = edit(supplied, {
				kind: "updateOption",
				fieldUuid,
				uuid: option.uuid,
				option: { ...option, value: "call" },
			});
			check(changed, false);
			check(
				edit(changed, {
					kind: "updateField",
					targetKind: "single_select",
					uuid: fieldUuid,
					patch: {
						optionsSource: { kind: "inline", options: [option, other] },
					},
				}),
				true,
			);
		},
	);

	it("rebinds another menu's column when a group can skip changing a new case's type", () => {
		const { doc, form, members, group, answer, link, convert } =
			memberConversion("column");
		const owners = (current: BlueprintDoc) =>
			["clinic", "household"].filter((type) =>
				referencingCarrierUuids(
					current,
					casePropertyTargetKey(type, "status"),
				).includes(members),
			);
		// Only visits get a guardian, so the member column has an open link.
		expect(owners(doc)).toEqual(["clinic", "household"]);
		const conditional = apply(doc, [
			{
				kind: "updateField",
				targetKind: "group",
				uuid: group,
				patch: { relevant: neq(formField(answer), literal("join")) },
			},
		]);
		expect(owners(conditional)).toEqual(["household"]);
		expect(conditional.refIndex).toEqual(buildReferenceIndex(conditional));

		// Move the link into the same group. Both changes now run together.
		const together = apply(conditional, [
			{
				kind: "moveField",
				uuid: link.uuid,
				toParentUuid: group,
				after: convert.uuid,
			},
		]);
		expect(owners(together)).toEqual(["clinic", "household"]);
		expect(together.refIndex).toEqual(buildReferenceIndex(together));

		// Without its position the conversion runs in the generated root group.
		const atRoot = apply(conditional, [
			{ kind: "removeField", uuid: convert.uuid },
		]);
		expect(owners(atRoot)).toEqual(["clinic", "household"]);
		expect(atRoot.refIndex).toEqual(buildReferenceIndex(atRoot));
		const restored = apply(atRoot, [
			{ kind: "addField", parentUuid: group, field: convert },
		]);
		expect(owners(restored)).toEqual(["household"]);
		expect(restored.refIndex).toEqual(buildReferenceIndex(restored));

		// The last question puts data-only changes behind the questions
		// again. The link now follows the group despite its screen position.
		const question = (id: string) => ({
			kind: "text" as const,
			id,
			uuid: testUuid(id),
			label: proseText(id),
		});
		const reordered = apply(doc, [
			{ kind: "moveField", uuid: link.uuid, toParentUuid: form, after: answer },
			{
				kind: "addField",
				parentUuid: form,
				field: { ...question("away"), submissionPlacement: { parent: group } },
			},
			{ kind: "addField", parentUuid: form, field: question("local") },
		]);
		expect(owners(reordered)).toEqual(["clinic", "household"]);
		expect(reordered.refIndex).toEqual(buildReferenceIndex(reordered));

		// Removing the question the create stood before moves that block to
		// the next surviving sibling only after the last mutation has run.
		const anchor = question("anchor");
		const held = produce(conditional, (draft) => {
			draft.fields[anchor.uuid] = anchor;
			draft.fieldParent[anchor.uuid] = form;
			draft.fieldOrder[form].splice(1, 0, anchor.uuid);
			draft.forms[form].caseChangeGroups = [
				{
					group: "nova_operations",
					defaultPosition: "first",
					beforeDataField: anchor.uuid,
					beforeControlField: anchor.uuid,
				},
			];
			draft.refIndex = buildReferenceIndex(draft);
		});
		const rebased = apply(held, [{ kind: "removeField", uuid: anchor.uuid }]);
		expect(owners(rebased)).toEqual(["household"]);
		expect(rebased.refIndex).toEqual(buildReferenceIndex(rebased));
	});

	it("rebuilds an ordinary-object cache before queries and incremental edits", () => {
		const rich = richDoc();
		const inner = uuidByFieldId(rich, "inner");
		const watcher = uuidByFieldId(rich, "watcher");
		const stale = structuredClone(buildReferenceIndex(rich));
		stale.in[entityTargetKey(inner)] = { [watcher]: { stale_slot: true } };
		const doc = editDoc(rich, (doc) => {
			doc.refIndex = stale;
		});
		expect(
			new Set(referencingSlotsOf(doc, entityTargetKey(inner)).get(watcher)),
		).toEqual(new Set(["relevant", "label"]));
		const next = apply(doc, [{ kind: "setAppName", name: "Renamed" }]);
		expect(next.refIndex).toEqual(buildReferenceIndex(next));
		const index = next.refIndex;
		if (index === undefined) throw new Error("reference index missing");
		for (const record of [
			index.in,
			index.out,
			index.decl,
			index.ctx,
			...Object.values(index.in),
			...Object.values(index.in).flatMap(Object.values),
		]) {
			expect(Object.getPrototypeOf(record)).toBeNull();
		}
	});

	it("removals drop every trace of the removed subtree", () => {
		const doc = richDoc();
		const moduleUuid = doc.moduleOrder[0];
		const next = apply(doc, [{ kind: "removeModule", uuid: moduleUuid }]);
		expect(next.refIndex).toEqual(buildReferenceIndex(next));
		expect(next.refIndex?.in).toEqual({});
		expect(next.refIndex?.out).toEqual({});
		expect(next.refIndex?.decl).toEqual({});
	});

	it("rekeys parent and host automation edges when source ancestry changes", () => {
		const automationUuid = testUuid("automation-meta-reference");
		const built = buildDoc({
			modules: [
				{
					name: "Survey",
					forms: [
						{
							name: "Notes",
							type: "survey",
							fields: [f({ kind: "text", id: "notes" })],
						},
					],
				},
			],
			caseTypes: [
				{
					name: "visit",
					parent_type: "household",
					relationship: "extension",
					properties: [],
				},
				{
					name: "household",
					properties: [
						{ name: "state", label: proseText("State"), data_type: "text" },
						{ name: "source", label: proseText("Source"), data_type: "text" },
						{ name: "target", label: proseText("Target"), data_type: "text" },
					],
				},
				{
					name: "patient",
					properties: [
						{ name: "state", label: proseText("State"), data_type: "text" },
						{ name: "source", label: proseText("Source"), data_type: "text" },
						{ name: "target", label: proseText("Target"), data_type: "text" },
					],
				},
			],
		});
		const automation = automationSchema.parse({
			uuid: automationUuid,
			kind: "case-update",
			name: "Move household values",
			caseType: "visit",
			criteriaOperator: "all",
			criteria: [
				{
					uuid: testUuid("automation-meta-criterion"),
					kind: "match-property",
					scope: "parent",
					property: "state",
					matchType: "has-value",
				},
			],
			setupOnlyCriteria: [],
			updates: [
				{
					uuid: testUuid("automation-meta-update"),
					target: { scope: "parent", property: "target" },
					value: {
						kind: "case-property",
						source: { scope: "host", property: "source" },
					},
				},
			],
			closeCase: false,
		});
		const doc = withIndex(
			editDoc(built, (doc) => {
				doc.automations = { [automationUuid]: automation };
				doc.automationOrder = [automationUuid];
			}),
		);

		const next = apply(doc, [
			{ kind: "setCaseTypeMeta", caseType: "visit", parent_type: "patient" },
		]);

		expect(next.refIndex).toEqual(buildReferenceIndex(next));
		expect(slotsFor(next, casePropertyTargetKey("household", "state"))).toEqual(
			{},
		);
		expect(
			slotsFor(next, casePropertyTargetKey("household", "source")),
		).toEqual({});
		expect(
			slotsFor(next, casePropertyTargetKey("household", "target")),
		).toEqual({});
		for (const property of ["state", "source", "target"]) {
			expect(
				Object.keys(slotsFor(next, casePropertyTargetKey("patient", property))),
			).toContain(automationUuid);
		}
	});
});

describe("a calculated value in a text", () => {
	const valueForm = () =>
		buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Round",
							type: "survey",
							fields: [
								f({ kind: "text", id: "name", label: proseText("Name") }),
								f({
									kind: "text",
									id: "summary",
									label: {
										parts: [
											{ kind: "text", text: "Hello " },
											{
												kind: "value",
												expression: "concat(#form/name, '!')",
											},
										],
									},
								}),
							],
						},
					],
				},
			],
		});

	it("indexes the answer a value reads under the text's slot", () => {
		const doc = valueForm();
		expect(
			slotsFor(doc, entityTargetKey(uuidByFieldId(doc, "name")))[
				uuidByFieldId(doc, "summary")
			],
		).toEqual({ label: true });
	});

	it("keeps the question a value reads from being removed", () => {
		const doc = valueForm();
		const verdict = mutationCommitVerdict(
			doc,
			[{ kind: "removeField", uuid: uuidByFieldId(doc, "name") }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(false);
	});

	it("maintains the value's edges incrementally as a rebuild finds them", () => {
		const doc = valueForm();
		const summary = uuidByFieldId(doc, "summary");
		const next = produce(doc, (draft) => {
			applyMutations(draft, [
				{
					kind: "updateField",
					uuid: summary,
					targetKind: "text",
					patch: { label: proseText("Hello") },
				},
			]);
		});
		expect(next.refIndex).toEqual(buildReferenceIndex(next));
		expect(
			slotsFor(next, entityTargetKey(uuidByFieldId(next, "name")))[summary],
		).toBeUndefined();
		const restored = produce(next, (draft) => {
			applyMutations(draft, [
				{
					kind: "updateField",
					uuid: summary,
					targetKind: "text",
					patch: {
						label: (doc.fields[summary] as { label?: ProseTemplate }).label,
					},
				},
			]);
		});
		expect(restored.refIndex).toEqual(buildReferenceIndex(restored));
		expect(
			slotsFor(restored, entityTargetKey(uuidByFieldId(restored, "name")))[
				summary
			],
		).toEqual({ label: true });
	});
});
