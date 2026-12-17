import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc as buildFixtureDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { menuScreenDocArbitrary } from "@/lib/commcare/__tests__/menuScreenDocArbitrary";
import { inspectSelectStartingValueRisks } from "@/lib/commcare/validator/runner";
import {
	mutationCommitVerdict,
	mutationCommitVerdictWithPrevalidation,
	prepareMutationCandidate,
} from "@/lib/doc/commitVerdicts";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { incrementalValidationScope as actualScope } from "@/lib/doc/incrementalValidationScope";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { asUuid, type BlueprintDocShape, type Mutation } from "@/lib/doc/types";
import {
	type CaseOperation,
	type Column,
	dateColumn,
	NEW_APP_SETTINGS,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	chosen,
	chosenCaseDoc,
	chosenCaseProperty,
} from "@/lib/domain/__tests__/chosenCaseFixture";
import {
	concat,
	dateCoerce,
	eq,
	formField,
	input,
	isBlank,
	literal,
	not,
	now,
	prop,
	sessionContext,
	term,
} from "@/lib/domain/expression/builders";
import { proseText } from "@/lib/domain/prose";
import { TriggerDag } from "@/lib/preview/engine/triggerDag";
import { assertAdmittedDoc } from "./admittedDoc";
import {
	addOwnCases,
	addOwnWrite,
	ownCaseUuidFor,
	removeOwnWrite,
} from "./ownCaseFixture";
import {
	DISCHARGE,
	FOLLOWUP,
	holdVisits,
	U as MOVE_U,
	moveFixture,
	PATIENTS,
	PATIENTS_BY_ENTERED_ID,
	withPlannedHolds,
} from "./placementMoveFixture";

/** `buildDoc`, with the own case every case form holds first. */
function buildDoc(
	...[spec, configure]: Parameters<typeof buildFixtureDoc>
): ReturnType<typeof buildFixtureDoc> {
	return buildFixtureDoc(spec, (doc) => {
		configure?.(doc);
		addOwnCases(doc);
	});
}

const answer = (uuid: string) => term(formField(asUuid(uuid)));

/** The footprint the Builder gate computes: over the valid snapshot and the
 * candidate the batch produces from it. */
function incrementalValidationScope(
	doc: ReturnType<typeof buildDoc>,
	mutations: Mutation[],
) {
	assertAdmittedDoc(doc);
	const { nextDoc } = prepareMutationCandidate(
		doc,
		admitMutationBatch(mutations),
	);
	return actualScope(doc, mutations, nextDoc);
}
const PARENT_MODULE = asUuid("00000000-0000-4000-8000-000000000101");
const CHILD_MODULE = asUuid("00000000-0000-4000-8000-000000000102");
const CHILD_FORM = asUuid("00000000-0000-4000-8000-000000000103");
const LINK_MODULE = asUuid("00000000-0000-4000-8000-000000000104");
const LINK_FORM = asUuid("00000000-0000-4000-8000-000000000105");
const SECOND_MODULE = asUuid("00000000-0000-4000-8000-000000000106");
const SECOND_FORM = asUuid("00000000-0000-4000-8000-000000000107");

const MULTIPLE_FIVE = { kind: "multiple" as const, maximum: 5 };

function expectCommitParity(
	doc: ReturnType<typeof buildDoc>,
	mutations: Mutation[],
) {
	assertAdmittedDoc(doc);
	const absolute = mutationCommitVerdict(
		doc,
		mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	const incremental = mutationCommitVerdictWithPrevalidation(
		doc,
		mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(incremental).toEqual(absolute);
	return absolute;
}

function fixture() {
	const doc = buildDoc({
		appName: "Incremental validation",
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "Visit",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Visit form",
						type: "followup",
						fields: [
							f({ kind: "text", id: "name" }),
							f({ kind: "text", id: "age" }),
						],
					},
				],
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	if (moduleUuid === undefined) throw new Error("fixture module missing");
	const formUuid = doc.formOrder[moduleUuid]?.[0];
	if (formUuid === undefined) throw new Error("fixture form missing");
	const fieldUuid = doc.fieldOrder[formUuid]?.[0];
	if (fieldUuid === undefined) throw new Error("fixture field missing");
	return { doc, moduleUuid, formUuid, fieldUuid };
}

describe("incrementalValidationScope", () => {
	it("scopes ordinary field patches and option-owned edits to their form", () => {
		const { doc, formUuid, fieldUuid } = fixture();
		const scope = incrementalValidationScope(doc, [
			{
				kind: "updateField",
				uuid: fieldUuid,
				targetKind: "text",
				patch: { id: "full_name" },
			},
		]);
		expect(scope).toEqual({ formUuids: new Set([formUuid]) });
	});

	it("checks a new leaf's sibling names and keeps richer additions on the absolute gate", () => {
		const { doc: base, formUuid } = fixture();
		const doc = hydratePersistedBlueprint(base);
		const field = {
			uuid: testUuid("new-question"),
			kind: "text",
			id: "age",
			label: proseText("Age"),
		} as const;
		const add = { kind: "addField", parentUuid: formUuid, field } as const;
		expect(incrementalValidationScope(doc, [add])).toEqual({
			formUuids: new Set([formUuid]),
		});
		const verdict = expectCommitParity(doc, [add]);
		expect(verdict.ok).toBe(false);
		if (!verdict.ok)
			expect(verdict.findings.map((finding) => finding.code)).toContain(
				"DUPLICATE_FIELD_ID",
			);
		expect(
			incrementalValidationScope(doc, [
				{ ...add, field: { ...field, relevant: isBlank(answer(field.uuid)) } },
			]),
		).toBeUndefined();
		expect(
			incrementalValidationScope(doc, [
				add,
				{ kind: "setAppName", name: "New" },
			]),
		).toBeUndefined();
	});

	it("refuses a loose question on a paged form and accepts it on the page", () => {
		const form = testUuid("paged");
		const page = testUuid("page");
		const doc = hydratePersistedBlueprint(
			buildDoc({
				appName: "Pages",
				modules: [
					{
						name: "Survey",
						forms: [
							{
								uuid: form,
								name: "Answers",
								type: "survey",
								fields: [
									f({
										kind: "section",
										uuid: page,
										id: "page",
										children: [f({ kind: "text", id: "name" })],
									}),
								],
							},
						],
					},
				],
			}),
		);
		const add = {
			kind: "addField",
			parentUuid: form,
			field: {
				uuid: testUuid("number"),
				kind: "int",
				id: "age",
				label: proseText("Age"),
			},
		} as const;
		const nested = { ...add, parentUuid: page };
		for (const mutation of [add, nested])
			expect(incrementalValidationScope(doc, [mutation])).toEqual({
				formUuids: new Set([form]),
			});
		const verdict = expectCommitParity(doc, [add]);
		expect(verdict.ok).toBe(false);
		if (!verdict.ok)
			expect(verdict.findings.map((finding) => finding.code)).toContain(
				"FORM_SECTIONS_INCOMPLETE",
			);
		expect(expectCommitParity(doc, [nested]).ok).toBe(true);
	});

	it.each(
		[4, 16].flatMap((count) => [
			{ count, edit: "rename" },
			{ count, edit: "add" },
		]),
	)(
		"only rechecks the changed destination and its incoming link among $count linked menus ($edit)",
		({ count, edit }) => {
			const menu = (i: number) => testUuid(`menu-${i}`);
			const form = (i: number) => testUuid(`form-${i}`);
			const base = buildDoc({
				appName: "Linked surveys",
				modules: Array.from({ length: count }, (_, i) => ({
					uuid: menu(i),
					name: `Menu ${i}`,
					forms: [
						{
							uuid: form(i),
							name: `Survey ${i}`,
							type: "survey" as const,
							fields: [f({ kind: "text", id: "name" })],
							formLinks: [
								{
									target: {
										type: "form" as const,
										moduleUuid: menu((i + 1) % count),
										formUuid: form((i + 1) % count),
									},
								},
							],
						},
					],
				})),
			});
			const doc = hydratePersistedBlueprint(base);
			const mutations: Mutation[] =
				edit === "add"
					? [
							{
								kind: "addField",
								parentUuid: form(1),
								after: null,
								field: {
									kind: "int",
									uuid: testUuid("age"),
									id: "age",
									label: proseText("Age"),
								},
							},
						]
					: [
							{
								kind: "updateField",
								uuid: doc.fieldOrder[form(1)][0],
								targetKind: "text",
								patch: { label: proseText("Full name") },
							},
						];
			assertAdmittedDoc(doc);
			const absolute = mutationCommitVerdict(
				doc,
				mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(absolute.ok).toBe(true);
			const walks = vi.spyOn(TriggerDag.prototype, "reportCycles");
			try {
				expect(
					mutationCommitVerdictWithPrevalidation(
						doc,
						mutations,
						LOOKUP_CONTEXT_UNAVAILABLE,
					),
				).toEqual(absolute);
				expect(walks.mock.calls.map(([, uuid]) => uuid)).toEqual([
					form(0),
					form(1),
				]);
			} finally {
				walks.mockRestore();
			}
		},
	);

	it("rechecks a child's form when a required case choice can stop supplying its parent link", () => {
		// Registration links each child through parent. A patient visit
		// can replace that ID and also link the child to a guardian.
		const choice = MOVE_U("parent_id");
		const group = MOVE_U("extra");
		const doc = editDoc(moveFixture(), (doc) => {
			addFixtureField(doc, group, {
				kind: "single_select",
				uuid: choice,
				id: "parent_id",
				label: proseText("Parent"),
				required: { kind: "match-all" },
				optionsSource: {
					kind: "cases",
					caseType: "patient",
					labelProperty: "case_name",
				},
			});
			doc.forms[FOLLOWUP].caseOperations?.push({
				action: "update",
				uuid: testUuid("scope-update-child"),
				id: "update_child",
				caseType: "kid",
				target: { kind: "expression", expr: answer(MOVE_U("remark")) },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "update_child"],
				},
				links: [
					{
						identifier: "parent",
						targetType: "patient",
						relationship: "child",
						target: { kind: "expression", expr: answer(choice) },
						keepTargetId: true,
					},
					{
						identifier: "guardian",
						targetType: "patient",
						relationship: "child",
						target: { kind: "session" },
					},
				],
			});
			const note = doc.fields[MOVE_U("kid_note")];
			if (note.kind !== "text") throw new Error("Missing the child's note.");
			note.relevant = isBlank({
				kind: "form-case",
				caseType: "patient",
				property: "remark",
			});
		});

		for (const edit of [
			{
				kind: "updateField",
				targetKind: "single_select",
				uuid: choice,
				patch: { required: null },
			},
			{
				kind: "updateField",
				targetKind: "group",
				uuid: group,
				patch: { relevant: not(isBlank(formField(MOVE_U("remark")))) },
			},
		] satisfies Mutation[]) {
			const verdict = expectCommitParity(doc, [edit]);
			expect(verdict.ok ? [] : verdict.findings).toContainEqual(
				expect.objectContaining({
					code: "FORM_CASE_READ_ACROSS_SEVERAL_LINKS",
					location: expect.objectContaining({
						fieldUuid: MOVE_U("kid_note"),
					}),
				}),
			);
		}
		const label: Mutation = {
			kind: "updateField",
			targetKind: "single_select",
			uuid: choice,
			patch: { label: proseText("New parent") },
		};
		expect(incrementalValidationScope(doc, [label])?.formUuids).toEqual(
			new Set(doc.formOrder[PATIENTS]),
		);
	});

	it("rechecks the whole module, every module rule and every form with case changes when a write changes and every inferred fact stays", () => {
		/* Two text writes of one declared text property: dropping one leaves
		 * the catalog and every writer opinion as they were. */
		const NOTE = testUuid("scope-two-writers-note");
		const REMARK = testUuid("scope-two-writers-remark");
		const doc = buildDoc(
			{
				appName: "Two writers",
				caseTypes: [
					{
						name: "patient",
						properties: [{ name: "note", label: "Note", data_type: "text" }],
					},
				],
				modules: [
					{
						uuid: LINK_MODULE,
						name: "Visit",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								uuid: LINK_FORM,
								name: "Visit form",
								type: "followup",
								fields: [f({ uuid: NOTE, kind: "text", id: "note" })],
							},
							{
								uuid: SECOND_FORM,
								name: "Review form",
								type: "followup",
								fields: [f({ uuid: REMARK, kind: "text", id: "remark" })],
							},
						],
					},
				],
			},
			(draft) => {
				draft.forms[LINK_FORM].caseOperations = [
					{
						uuid: ownCaseUuidFor(LINK_FORM),
						id: "patient",
						action: "own",
						writes: [{ property: "note", value: answer(NOTE) }],
					},
				];
				draft.forms[SECOND_FORM].caseOperations = [
					{
						uuid: ownCaseUuidFor(SECOND_FORM),
						id: "patient",
						action: "own",
						writes: [{ property: "note", value: answer(REMARK) }],
					},
				];
			},
		);
		const mutations: Mutation[] = [
			removeOwnWrite(doc, LINK_FORM, { property: "note" }),
		];
		expect(incrementalValidationScope(doc, mutations)).toEqual({
			moduleUuids: new Set([LINK_MODULE]),
			formUuids: new Set([LINK_FORM, SECOND_FORM]),
		});
		expect(expectCommitParity(doc, mutations).ok).toBe(true);
	});

	it("takes the whole-module scope for an open or close condition and every form of the module", () => {
		const FLAG = testUuid("scope-condition-flag");
		const doc = buildDoc({
			appName: "Conditions",
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					uuid: LINK_MODULE,
					name: "Visit",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: LINK_FORM,
							name: "Discharge",
							type: "close",
							fields: [f({ uuid: FLAG, kind: "text", id: "flag" })],
						},
						{
							uuid: SECOND_FORM,
							name: "Review form",
							type: "followup",
							fields: [f({ kind: "text", id: "remark" })],
						},
					],
				},
			],
		});
		for (const patch of [
			{ closeCondition: eq(answer(FLAG), term(literal("done"))) },
			{ openCondition: null },
		] as const) {
			expect(
				incrementalValidationScope(doc, [
					{ kind: "updateForm", uuid: LINK_FORM, patch },
				]),
			).toEqual({
				moduleUuids: new Set([LINK_MODULE]),
				formUuids: new Set([LINK_FORM, SECOND_FORM]),
			});
		}
	});

	it("takes the whole-module scope for an own case's patch and keeps the absolute gate for a type change", () => {
		const { doc, moduleUuid, formUuid } = fixture();
		const scope = incrementalValidationScope(doc, [
			{
				kind: "updateForm",
				uuid: formUuid,
				patch: {},
				caseOperationPatch: {
					operation: "update",
					uuid: ownCaseUuidFor(formUuid),
					targetAction: "own",
					patch: { owner: term(literal("owner-id")) },
				},
			},
		]);
		expect(scope).toEqual({
			moduleUuids: new Set([moduleUuid]),
			formUuids: new Set([formUuid]),
		});
		expect(
			incrementalValidationScope(doc, [
				{ kind: "updateForm", uuid: formUuid, patch: { type: "close" } },
			]),
		).toBeUndefined();
	});

	it("takes the absolute gate when a write changes an operation's inferred writer types", () => {
		let doc = buildDoc({
			appName: "Writer and operation dependency",
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "nickname", label: "Nickname", data_type: "text" },
						{ name: "mixed", label: "Mixed" },
					],
				},
			],
			modules: [
				{
					name: "Author",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Edit field",
							type: "followup",
							fields: [f({ kind: "text", id: "nickname" })],
						},
					],
				},
				{
					name: "Automation",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Run operation",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
			],
		});
		const authorModuleUuid = doc.moduleOrder[0];
		const operationModuleUuid = doc.moduleOrder[1];
		if (authorModuleUuid === undefined || operationModuleUuid === undefined) {
			throw new Error("operation dependency modules missing");
		}
		const authorFormUuid = doc.formOrder[authorModuleUuid]?.[0];
		const operationFormUuid = doc.formOrder[operationModuleUuid]?.[0];
		const fieldUuid =
			authorFormUuid === undefined
				? undefined
				: doc.fieldOrder[authorFormUuid]?.[0];
		if (
			authorFormUuid === undefined ||
			operationFormUuid === undefined ||
			fieldUuid === undefined
		) {
			throw new Error("operation dependency fixture missing");
		}
		const operation: CaseOperation = {
			uuid: asUuid("00000000-0000-4000-8000-000000000077"),
			id: "write_mixed",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			// The cross-form writer pair now shares lexical text storage.
			// The incremental verdict must still check both writers.
			writes: [
				{
					property: "mixed",
					value: {
						kind: "term",
						term: {
							kind: "literal",
							value: "2026-01-02T10:30:00Z",
							data_type: "datetime",
						},
					},
				},
			],
		};
		doc = editDoc(doc, (doc) => {
			doc.forms[operationFormUuid] = {
				...doc.forms[operationFormUuid],
				caseOperations: [
					...(doc.forms[operationFormUuid].caseOperations ?? []),
					operation,
				],
			};
		});
		const mutations: Mutation[] = [
			addOwnWrite(doc, authorFormUuid, {
				property: "mixed",
				value: answer(fieldUuid),
			}),
		];

		expect(incrementalValidationScope(doc, mutations)).toBeUndefined();
		assertAdmittedDoc(doc);
		const absolute = mutationCommitVerdict(
			doc,
			mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		const incremental = mutationCommitVerdictWithPrevalidation(
			doc,
			mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(absolute.ok).toBe(true);
		expect(incremental).toEqual(absolute);
	});

	it("unions form and module footprints across a safe batch", () => {
		const { doc, moduleUuid, formUuid, fieldUuid } = fixture();
		const scope = incrementalValidationScope(doc, [
			{
				kind: "setFieldMedia",
				fieldUuid,
				slot: "label",
				media: null,
			},
			{
				kind: "setCaseListMeta",
				uuid: moduleUuid,
				patch: { filter: null },
			},
		]);
		expect(scope).toEqual({
			moduleUuids: new Set([moduleUuid]),
			formUuids: new Set([formUuid]),
		});
	});

	it("uses the bounded dependency closure for selection edits and unions it across the batch", () => {
		const doc = editDoc(
			buildDoc({
				caseTypes: [{ name: "patient", properties: [] }],
				modules: [
					{
						uuid: PARENT_MODULE,
						name: "Choose patients",
						caseType: "patient",
						caseListMenuItem: {},
						caseListConfig: {
							...caseListConfig([{ field: "case_name", header: "Name" }]),
							selection: MULTIPLE_FIVE,
						},
						forms: [],
					},
					{
						uuid: CHILD_MODULE,
						name: "Review patients",
						caseType: "patient",
						caseListConfig: {
							...caseListConfig([{ field: "case_name", header: "Name" }]),
							selection: MULTIPLE_FIVE,
						},
						forms: [
							{
								uuid: CHILD_FORM,
								name: "Review",
								type: "followup",
								fields: [f({ kind: "text", id: "note" })],
							},
						],
					},
					{
						uuid: LINK_MODULE,
						name: "Linked workflow",
						caseType: "patient",
						caseListConfig: {
							...caseListConfig([{ field: "case_name", header: "Name" }]),
							selection: MULTIPLE_FIVE,
						},
						forms: [
							{
								uuid: LINK_FORM,
								name: "Continue",
								type: "followup",
								fields: [f({ kind: "text", id: "decision" })],
								formLinks: [
									{
										target: {
											type: "form",
											moduleUuid: CHILD_MODULE,
											formUuid: CHILD_FORM,
										},
									},
								],
							},
						],
					},
					{
						uuid: SECOND_MODULE,
						name: "Second workflow",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								uuid: SECOND_FORM,
								name: "Second review",
								type: "followup",
								fields: [f({ kind: "text", id: "note" })],
							},
						],
					},
				],
			}),
			(doc) => {
				doc.modules[CHILD_MODULE].parentModuleUuid = PARENT_MODULE;
			},
		);

		expect(
			incrementalValidationScope(doc, [
				{
					kind: "setCaseListMeta",
					uuid: CHILD_MODULE,
					patch: { selection: { kind: "multiple", maximum: 4 } },
				},
				{
					kind: "setCaseListMeta",
					uuid: SECOND_MODULE,
					patch: { selection: MULTIPLE_FIVE },
				},
			]),
		).toEqual({
			moduleUuids: new Set([CHILD_MODULE, PARENT_MODULE, SECOND_MODULE]),
			formUuids: new Set([CHILD_FORM, LINK_FORM, SECOND_FORM]),
		});
	});

	it("uses app-only scope for presentation scalars", () => {
		const { doc } = fixture();
		expect(
			incrementalValidationScope(doc, [
				{ kind: "setAppName", name: "Renamed" },
			]),
		).toEqual({});
	});

	it("keeps a home-screen switch app-only and takes the whole document for a declaration change", () => {
		const { doc } = fixture();
		expect(
			incrementalValidationScope(doc, [
				{ kind: "setAppSettings", settings: { showSavedForms: true } },
			]),
		).toEqual({});
		for (const runsOnlyOn of ["android", "web-apps", null] as const)
			expect(
				incrementalValidationScope(doc, [
					{ kind: "setAppSettings", settings: { runsOnlyOn } },
				]),
			).toBeUndefined();
	});

	it("scopes ordinary form and module settings to the owning module", () => {
		const { doc, moduleUuid, formUuid } = fixture();
		expect(
			incrementalValidationScope(doc, [
				{
					kind: "updateForm",
					uuid: formUuid,
					patch: { postSubmit: "app_home" },
				},
				{
					kind: "updateModule",
					uuid: moduleUuid,
					patch: { purpose: "Collect visit information" },
				},
			]),
		).toEqual({
			moduleUuids: new Set([moduleUuid]),
			formUuids: new Set([formUuid]),
		});
	});

	it("falls back when form/module changes alter cross-form session shape", () => {
		const { doc, moduleUuid, formUuid } = fixture();
		expect(
			incrementalValidationScope(doc, [
				{
					kind: "updateForm",
					uuid: formUuid,
					patch: { type: "followup" },
				},
			]),
		).toBeUndefined();
		expect(
			incrementalValidationScope(doc, [
				{
					kind: "updateModule",
					uuid: moduleUuid,
					patch: { caseType: "person" },
				},
			]),
		).toBeUndefined();
		/* Turning Forms read the search on or off gives or takes the module's
		 * search instance from a submenu or a parent-select child, whose own
		 * rules must run, so either takes the whole-document gate. */
		expect(
			incrementalValidationScope(doc, [
				{
					kind: "updateModule",
					uuid: moduleUuid,
					patch: {},
					caseSearchConfigPatch: { formsReadSearch: true },
				},
			]),
		).toBeUndefined();
		expect(
			incrementalValidationScope(doc, [
				{
					kind: "updateModule",
					uuid: moduleUuid,
					patch: {},
					caseSearchConfigPatch: { formsReadSearch: null },
				},
			]),
		).toBeUndefined();
		/* Any other Search setting keeps the module's footprint: it can withdraw
		 * what the search supplies from every form in the module, so each one's
		 * rules run. */
		expect(
			incrementalValidationScope(doc, [
				{
					kind: "updateModule",
					uuid: moduleUuid,
					patch: {},
					caseSearchConfigPatch: { workflow: "skipToResults" },
				},
			]),
		).toEqual({
			moduleUuids: new Set([moduleUuid]),
			formUuids: new Set(doc.formOrder[moduleUuid]),
		});
	});

	it("falls back to the absolute gate for structural or cross-scope work", () => {
		const { doc, fieldUuid } = fixture();
		const conversion = {
			kind: "convertField",
			uuid: fieldUuid,
			toKind: "int",
		} satisfies Mutation;
		expect(incrementalValidationScope(doc, [conversion])).toBeUndefined();
		expect(
			incrementalValidationScope(doc, [
				{ kind: "setAppName", name: "Renamed" },
				conversion,
			]),
		).toBeUndefined();
	});

	it("falls back when a target cannot be placed in the proven footprint", () => {
		const { doc } = fixture();
		expect(
			incrementalValidationScope(doc, [
				{
					kind: "updateField",
					uuid: asUuid("00000000-0000-4000-8000-000000000099"),
					targetKind: "text",
					patch: { id: "missing" },
				},
			]),
		).toBeUndefined();
	});

	it("matches the absolute gate for accepted and rejected field edits", () => {
		const { doc, fieldUuid } = fixture();
		for (const [id, accepted] of [
			["full_name", true],
			["age", false],
		] as const) {
			const mutations: Mutation[] = [
				{
					kind: "updateField",
					uuid: fieldUuid,
					targetKind: "text",
					patch: { id },
				},
			];
			assertAdmittedDoc(doc);
			const absolute = mutationCommitVerdict(
				doc,
				mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			const incremental = mutationCommitVerdictWithPrevalidation(
				doc,
				mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(absolute.ok).toBe(accepted);
			expect(incremental.ok).toBe(accepted);
			if (!absolute.ok && !incremental.ok) {
				expect(incremental.findings.map((finding) => finding.code)).toEqual(
					absolute.findings.map((finding) => finding.code),
				);
			}
		}
	});

	it("matches the absolute gate when changing between one and several cases", () => {
		for (const startsMultiple of [false, true]) {
			const config = caseListConfig([{ field: "case_name", header: "Name" }]);
			if (startsMultiple) config.selection = MULTIPLE_FIVE;
			// Several-case selection runs in Web Apps alone, so the app declares
			// it before either commit.
			const doc = editDoc(
				buildDoc({
					appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
					caseTypes: [
						{
							name: "patient",
							properties: [{ name: "note", label: "Note" }],
						},
					],
					modules: [
						{
							name: "Patients",
							caseType: "patient",
							caseListConfig: config,
							forms: [
								{
									name: "Review",
									type: "followup",
									fields: [
										f({
											kind: "text",
											id: "note",
											caseWrite: {
												caseType: "patient",
												property: "note",
											},
										}),
									],
								},
							],
						},
					],
				}),
				(doc) => {
					// The note saves to each selected case without opening with one
					// case's value, so both selection modes admit the form.
					for (const field of Object.values(doc.fields))
						if ("default_value" in field) delete field.default_value;
				},
			);
			const moduleUuid = doc.moduleOrder[0];
			const mutation: Mutation = {
				kind: "setCaseListMeta",
				uuid: moduleUuid,
				patch: { selection: startsMultiple ? null : MULTIPLE_FIVE },
			};

			expect(expectCommitParity(doc, [mutation]).ok).toBe(true);
		}
	});

	it("matches the absolute gate when a menu whose chosen case another list reads switches to several cases", () => {
		// Members' list reads the household chosen before it; a switch of
		// Households to several cases refuses that read in Members' rules,
		// which the selection footprint must reach.
		const doc = editDoc(chosenCaseDoc(), (doc) => {
			const members = doc.modules[chosen.members];
			doc.modules[chosen.members] = {
				...members,
				caseListConfig: {
					...(members.caseListConfig ?? caseListConfig([])),
					filter: eq(
						term(prop("member", "village_name")),
						chosenCaseProperty(chosen.households, "household", "village_name"),
					),
				},
			};
		});
		const mutation: Mutation = {
			kind: "setCaseListMeta",
			uuid: chosen.households,
			patch: { selection: MULTIPLE_FIVE },
		};
		expect(incrementalValidationScope(doc, [mutation])?.moduleUuids).toContain(
			chosen.members,
		);
		const verdict = expectCommitParity(doc, [mutation]);
		expect(verdict.ok).toBe(false);
	});

	it("matches the absolute gate when a destination maximum becomes too small", () => {
		const doc = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					uuid: LINK_MODULE,
					name: "Source",
					caseType: "patient",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						selection: { kind: "multiple", maximum: 10 },
					},
					forms: [
						{
							uuid: LINK_FORM,
							name: "Source form",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
							formLinks: [
								{
									target: {
										type: "form",
										moduleUuid: CHILD_MODULE,
										formUuid: CHILD_FORM,
									},
								},
							],
						},
					],
				},
				{
					uuid: CHILD_MODULE,
					name: "Target",
					caseType: "patient",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						selection: { kind: "multiple", maximum: 10 },
					},
					forms: [
						{
							uuid: CHILD_FORM,
							name: "Target form",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
			],
		});
		const verdict = expectCommitParity(doc, [
			{
				kind: "setCaseListMeta",
				uuid: CHILD_MODULE,
				patch: { selection: MULTIPLE_FIVE },
			},
		]);

		expect(verdict.ok).toBe(false);
		if (!verdict.ok) {
			expect(verdict.findings).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						code: "FORM_LINK_SELECTION_CARDINALITY",
						location: expect.objectContaining({ formUuid: LINK_FORM }),
					}),
				]),
			);
		}
	});

	it("matches the absolute gate when a child no longer accepts its parent's complete selection", () => {
		const doc = editDoc(
			buildDoc({
				caseTypes: [{ name: "patient", properties: [] }],
				modules: [
					{
						uuid: PARENT_MODULE,
						name: "Choose patients",
						caseType: "patient",
						caseListMenuItem: {},
						caseListConfig: {
							...caseListConfig([{ field: "case_name", header: "Name" }]),
							selection: MULTIPLE_FIVE,
						},
						forms: [],
					},
					{
						uuid: CHILD_MODULE,
						name: "Review patients",
						caseType: "patient",
						caseListConfig: {
							...caseListConfig([{ field: "case_name", header: "Name" }]),
							selection: MULTIPLE_FIVE,
						},
						forms: [
							{
								uuid: CHILD_FORM,
								name: "Review",
								type: "followup",
								fields: [f({ kind: "text", id: "note" })],
							},
						],
					},
				],
			}),
			(doc) => {
				doc.modules[CHILD_MODULE].parentModuleUuid = PARENT_MODULE;
			},
		);
		const verdict = expectCommitParity(doc, [
			{
				kind: "setCaseListMeta",
				uuid: CHILD_MODULE,
				patch: { selection: { kind: "multiple", maximum: 4 } },
			},
		]);

		expect(verdict.ok).toBe(false);
		if (!verdict.ok) {
			expect(verdict.findings).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						code: "MULTI_SELECT_NO_BATCH_CONSUMER",
						location: expect.objectContaining({ moduleUuid: PARENT_MODULE }),
					}),
				]),
			);
		}
	});

	it("matches the absolute gate when a writer changes another module's case list", () => {
		const NICKNAME = testUuid("scope-writer-nickname");
		const UPDATE_FORM = testUuid("scope-writer-update-form");
		const doc = buildDoc(
			{
				appName: "Writer dependency",
				caseTypes: [{ name: "patient", properties: [] }],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "nickname", header: "Nickname" },
						]),
						forms: [
							{
								uuid: UPDATE_FORM,
								name: "Update patient",
								type: "followup",
								fields: [f({ uuid: NICKNAME, kind: "text", id: "nickname" })],
							},
						],
					},
					{
						name: "Patient records",
						caseType: "patient",
						caseListMenuItem: {},
						caseListConfig: caseListConfig([
							{ field: "nickname", header: "Nickname" },
						]),
						forms: [],
					},
				],
			},
			(draft) => {
				draft.forms[UPDATE_FORM].caseOperations = [
					{
						uuid: ownCaseUuidFor(UPDATE_FORM),
						id: "patient",
						action: "own",
						writes: [{ property: "nickname", value: answer(NICKNAME) }],
					},
				];
			},
		);
		const mutations: Mutation[] = [
			removeOwnWrite(doc, UPDATE_FORM, { property: "nickname" }),
		];
		assertAdmittedDoc(doc);
		const absolute = mutationCommitVerdict(
			doc,
			mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		const incremental = mutationCommitVerdictWithPrevalidation(
			doc,
			mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(absolute.ok).toBe(false);
		expect(incremental).toEqual(absolute);
	});
});

/* Inference is one fixpoint over every form, so a scoped commit is sound only
 * while it leaves every inferred fact where it was. Each batch below moves a
 * verdict in a form or module its own footprint never names, and the Builder
 * gate must refuse it exactly as the absolute gate does. */
describe("scoped commits under document-wide inference", () => {
	const AUTHOR_MODULE = testUuid("scope-author-module");
	const AUTHOR_FORM = testUuid("scope-author-form");
	const READER_MODULE = testUuid("scope-reader-module");
	const READER_FORM = testUuid("scope-reader-form");
	const WRITER = testUuid("scope-writer");
	const READER = testUuid("scope-reader");
	const NAME = testUuid("scope-name");
	const FLAG = testUuid("scope-flag");
	/* `concat('on ', #form/name)`: text where the writer used to save a date. */
	const textValue = concat(term(literal("on ")), term(formField(NAME)));

	function dateColumnConfig(property: string) {
		const column: Column = dateColumn(
			testUuid(`scope-column-${property}`),
			property,
			"Visit",
			"%d/%m/%Y",
		);
		return {
			...caseListConfig([]),
			columns: [column],
			listColumnOrder: [column.uuid],
			detailColumnOrder: [column.uuid],
		};
	}

	function twoModules(args: {
		readonly properties?: NonNullable<
			NonNullable<Parameters<typeof buildDoc>[0]>["caseTypes"]
		>[number]["properties"];
		readonly author: ReturnType<typeof f>[];
		readonly reader: ReturnType<typeof f>[];
		readonly readerCaseList?: ReturnType<typeof dateColumnConfig>;
		readonly configure?: (doc: BlueprintDocShape) => void;
	}) {
		return buildDoc(
			{
				appName: "Inference footprint",
				caseTypes: [{ name: "patient", properties: args.properties ?? [] }],
				modules: [
					{
						uuid: AUTHOR_MODULE,
						name: "Author",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								uuid: AUTHOR_FORM,
								name: "Author form",
								type: "followup",
								fields: args.author,
							},
						],
					},
					{
						uuid: READER_MODULE,
						name: "Reader",
						caseType: "patient",
						caseListConfig:
							args.readerCaseList ??
							caseListConfig([{ field: "case_name", header: "Name" }]),
						forms: [
							{
								uuid: READER_FORM,
								name: "Reader form",
								type: "followup",
								fields: args.reader,
							},
						],
					},
				],
			},
			args.configure,
		);
	}

	function expectAbsoluteRefusal(
		doc: ReturnType<typeof buildDoc>,
		mutations: Mutation[],
		code: string,
		anchoredAt: { readonly formUuid?: string; readonly moduleUuid?: string },
	) {
		expect(incrementalValidationScope(doc, mutations)).toBeUndefined();
		const verdict = expectCommitParity(doc, mutations);
		expect(verdict.ok).toBe(false);
		if (!verdict.ok)
			expect(verdict.findings).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						code,
						location: expect.objectContaining(anchoredAt),
					}),
				]),
			);
		return verdict;
	}

	it("refuses dropping the only writer of a property another form reads", () => {
		const doc = twoModules({
			author: [f({ uuid: WRITER, kind: "text", id: "nickname" })],
			reader: [
				f({
					kind: "text",
					id: "greeting",
					relevant: "#patient/nickname != ''",
				}),
			],
			configure: (draft) => {
				draft.forms[AUTHOR_FORM].caseOperations = [
					{
						uuid: ownCaseUuidFor(AUTHOR_FORM),
						id: "patient",
						action: "own",
						writes: [{ property: "nickname", value: answer(WRITER) }],
					},
				];
			},
		});
		const drop = removeOwnWrite(doc, AUTHOR_FORM, { property: "nickname" });
		expectAbsoluteRefusal(doc, [drop], "INVALID_CASE_REF", {
			formUuid: READER_FORM,
		});
	});

	it("refuses a Hidden Value calculation that retypes a property another module and form read", () => {
		let doc = twoModules({
			properties: [
				{ name: "visit", label: "Visit" },
				{ name: "last_visit", label: "Last visit", data_type: "date" },
			],
			author: [
				f({ uuid: NAME, kind: "text", id: "name", label: "Name" }),
				f({
					uuid: WRITER,
					kind: "hidden",
					id: "visit",
					calculate: "today()",
					caseWrite: { caseType: "patient", property: "visit" },
				}),
			],
			reader: [f({ kind: "text", id: "note" })],
			readerCaseList: dateColumnConfig("visit"),
		});
		/* The reader form copies the property into a date through a case
		 * operation, a form-logic read that its own type check holds. */
		const copy: CaseOperation = {
			uuid: testUuid("scope-copy-visit"),
			id: "copy_visit",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			writes: [
				{ property: "last_visit", value: term(prop("patient", "visit")) },
			],
		};
		doc = editDoc(doc, (doc) => {
			doc.forms[READER_FORM] = {
				...doc.forms[READER_FORM],
				caseOperations: [
					...(doc.forms[READER_FORM].caseOperations ?? []),
					copy,
				],
			};
		});
		const verdict = expectAbsoluteRefusal(
			doc,
			[
				{
					kind: "updateField",
					uuid: WRITER,
					targetKind: "hidden",
					patch: { calculate: textValue },
				},
			],
			"CASE_LIST_COLUMN_KIND_PROPERTY_TYPE_MISMATCH",
			{ moduleUuid: READER_MODULE },
		);
		if (!verdict.ok)
			expect(verdict.findings).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						code: "CASE_OPERATION_EXPRESSION_TYPE",
						location: expect.objectContaining({ formUuid: READER_FORM }),
					}),
				]),
			);
	});

	it("refuses a retype that reaches another form through a chain of Hidden Values", () => {
		const doc = twoModules({
			properties: [
				{ name: "visit", label: "Visit" },
				{ name: "last_seen", label: "Last seen" },
			],
			author: [
				f({ uuid: NAME, kind: "text", id: "name", label: "Name" }),
				f({
					uuid: WRITER,
					kind: "hidden",
					id: "visit",
					calculate: "today()",
					caseWrite: { caseType: "patient", property: "visit" },
				}),
			],
			reader: [
				f({
					kind: "hidden",
					id: "copy",
					calculate: "#patient/visit",
					caseWrite: { caseType: "patient", property: "last_seen" },
				}),
			],
			readerCaseList: dateColumnConfig("last_seen"),
		});
		expectAbsoluteRefusal(
			doc,
			[
				{
					kind: "updateField",
					uuid: WRITER,
					targetKind: "hidden",
					patch: { calculate: textValue },
				},
			],
			"CASE_LIST_COLUMN_KIND_PROPERTY_TYPE_MISMATCH",
			{ moduleUuid: READER_MODULE },
		);
	});

	it("refuses a Hidden Value whose new value no longer fits the type another form's question sets", () => {
		const doc = twoModules({
			properties: [{ name: "score", label: "Score", data_type: "int" }],
			author: [
				f({
					uuid: WRITER,
					kind: "hidden",
					id: "score_copy",
					calculate: "1",
					caseWrite: { caseType: "patient", property: "score" },
				}),
			],
			reader: [
				f({
					kind: "int",
					id: "score",
					caseWrite: { caseType: "patient", property: "score" },
				}),
			],
		});
		expectAbsoluteRefusal(
			doc,
			[
				{
					kind: "updateField",
					uuid: WRITER,
					targetKind: "hidden",
					patch: { calculate: term(literal("high")) },
				},
			],
			"HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
			{ formUuid: AUTHOR_FORM },
		);
	});

	it("admits a choice edit and audits the writer in another form", () => {
		const doc = twoModules({
			properties: [
				{ name: "level", label: "Level", data_type: "single_select" },
			],
			author: [
				f({
					uuid: WRITER,
					kind: "hidden",
					id: "level_seed",
					calculate: "'high'",
					caseWrite: { caseType: "patient", property: "level" },
				}),
			],
			reader: [
				f({
					uuid: READER,
					kind: "single_select",
					id: "level",
					caseWrite: { caseType: "patient", property: "level" },
					options: [
						{ uuid: "scope-level-high", value: "high", label: "High" },
						{ uuid: "scope-level-low", value: "low", label: "Low" },
						{ uuid: "scope-level-none", value: "none", label: "None" },
					],
				}),
			],
		});
		const removal: Mutation = {
			kind: "removeOption",
			fieldUuid: READER,
			uuid: testUuid("scope-level-high"),
		};
		/* The choice edit keeps a narrow footprint. The separate audit can
		 * still find a writer in another form. */
		expect(incrementalValidationScope(doc, [removal])).toEqual({
			formUuids: new Set([READER_FORM]),
		});
		const verdict = expectCommitParity(doc, [removal]);
		expect(verdict.ok).toBe(true);
		expect(
			inspectSelectStartingValueRisks(
				verdict.nextDoc,
				LOOKUP_CONTEXT_UNAVAILABLE,
			),
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "SELECT_PRELOAD_WRITE_NOT_AN_OPTION",
					location: expect.objectContaining({ formUuid: AUTHOR_FORM }),
				}),
			]),
		);
		const keep: Mutation = {
			kind: "removeOption",
			fieldUuid: READER,
			uuid: testUuid("scope-level-low"),
		};
		expect(expectCommitParity(doc, [keep]).ok).toBe(true);
	});

	it("refuses a Search prompt retype that a no-matches form's Hidden Value saves", () => {
		const SEARCH_MODULE = testUuid("scope-search-module");
		const REGISTER = testUuid("scope-search-register");
		const VISIT_INPUT = testUuid("scope-search-visit");
		const config = caseListConfig([{ field: "case_name", header: "Name" }]);
		config.searchInputs = [
			simpleSearchInputDef(VISIT_INPUT, "visit_on", "Visit on", "date", "seen"),
		];
		const doc = buildDoc({
			appName: "Case list registration footprint",
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: "Name" },
						{ name: "seen", label: "Seen", data_type: "date" },
					],
				},
			],
			modules: [
				{
					uuid: SEARCH_MODULE,
					name: "Patients",
					caseType: "patient",
					caseListConfig: config,
					caseSearchConfig: { formsReadSearch: true },
					caseListRegistrationForm: { formUuid: REGISTER },
					forms: [
						{
							uuid: testUuid("scope-search-visit-form"),
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
						},
						{
							uuid: REGISTER,
							name: "Register patient",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "case_name",
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
								f({
									kind: "hidden",
									id: "visit_on",
									default_value: term(input(VISIT_INPUT)),
									caseWrite: { caseType: "patient", property: "visit_on" },
								}),
							],
						},
					],
				},
				{
					uuid: READER_MODULE,
					name: "Reader",
					caseType: "patient",
					caseListConfig: dateColumnConfig("visit_on"),
					forms: [
						{
							uuid: READER_FORM,
							name: "Reader form",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
			],
		});
		const { uuid: _uuid, ...content } = simpleSearchInputDef(
			VISIT_INPUT,
			"visit_on",
			"Visit on",
			"text",
			"case_name",
		);
		expectAbsoluteRefusal(
			doc,
			[
				{
					kind: "updateSearchInput",
					moduleUuid: SEARCH_MODULE,
					uuid: VISIT_INPUT,
					searchInput: content,
				},
			],
			"CASE_LIST_COLUMN_KIND_PROPERTY_TYPE_MISMATCH",
			{ moduleUuid: READER_MODULE },
		);
	});

	it("keeps the narrow footprint for edits that move no inferred fact", () => {
		const doc = twoModules({
			properties: [{ name: "visit", label: "Visit" }],
			author: [
				f({ uuid: FLAG, kind: "text", id: "flag", label: "Flag" }),
				f({
					uuid: WRITER,
					kind: "hidden",
					id: "visit",
					calculate: "today()",
					caseWrite: { caseType: "patient", property: "visit" },
				}),
			],
			reader: [f({ kind: "text", id: "note" })],
			readerCaseList: dateColumnConfig("visit"),
		});
		for (const mutation of [
			{
				kind: "updateField",
				uuid: FLAG,
				targetKind: "text",
				patch: { label: proseText("Did we visit?") },
			},
			{
				kind: "updateField",
				uuid: WRITER,
				targetKind: "hidden",
				patch: { relevant: not(isBlank(formField(FLAG))) },
			},
			/* A different calculation that saves the same type. */
			{
				kind: "updateField",
				uuid: WRITER,
				targetKind: "hidden",
				patch: { calculate: dateCoerce(now()) },
			},
		] satisfies Mutation[]) {
			const mutations: Mutation[] = [mutation];
			expect(incrementalValidationScope(doc, mutations)).toEqual({
				formUuids: new Set([AUTHOR_FORM]),
			});
			expect(expectCommitParity(doc, mutations).ok).toBe(true);
		}
	});
});

describe("scoped commits over held placements", () => {
	/** The identity-move fixture as a publish holds it: every case change of
	 *  its follow-up and close forms, and the follow-up's query repeat. */
	function held() {
		let doc = holdVisits(moveFixture(), "model-iteration");
		for (const form of [FOLLOWUP, DISCHARGE]) doc = withPlannedHolds(doc, form);
		return doc;
	}
	const wholeModule = (doc: ReturnType<typeof moveFixture>) => ({
		moduleUuids: new Set([PATIENTS]),
		formUuids: new Set(doc.formOrder[PATIENTS]),
	});
	const remarkHint: Mutation = {
		kind: "updateField",
		uuid: MOVE_U("remark"),
		targetKind: "text",
		patch: { hint: proseText("Anything else") },
	};

	it("takes the whole module of each target's form for a hold", () => {
		const doc = held();
		const ownUuid = doc.forms[FOLLOWUP].caseOperations?.[0]?.uuid;
		if (ownUuid === undefined) throw new Error("The follow-up has its case.");
		for (const hold of [
			{
				target: "case-operation",
				formUuid: FOLLOWUP,
				operationUuid: ownUuid,
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "patient"],
				},
			},
			{ target: "own-close", formUuid: DISCHARGE, placement: null },
			{
				target: "query-repeat",
				fieldUuid: MOVE_U("visits"),
				placement: "count",
			},
		] as const)
			expect(
				incrementalValidationScope(doc, [
					{ kind: "holdPlacements", holds: [hold] } as Mutation,
				]),
			).toEqual(wholeModule(doc));
	});

	it("takes the whole module for a field edit in a form that holds a placement, and the form alone where none is held", () => {
		const doc = held();
		expect(incrementalValidationScope(doc, [remarkHint])).toEqual(
			wholeModule(doc),
		);
		expect(incrementalValidationScope(moveFixture(), [remarkHint])).toEqual({
			formUuids: new Set([FOLLOWUP]),
		});
	});

	it("keeps the whole-module scope for a selection change and the absolute gate for a case type change", () => {
		const doc = held();
		const selection = incrementalValidationScope(doc, [
			{
				kind: "setCaseListMeta",
				uuid: PATIENTS,
				patch: { selection: { kind: "multiple", maximum: 5 } },
			},
		]);
		expect(selection?.moduleUuids?.has(PATIENTS)).toBe(true);
		for (const formUuid of doc.formOrder[PATIENTS] ?? [])
			expect(selection?.formUuids?.has(formUuid)).toBe(true);
		expect(
			incrementalValidationScope(doc, [
				{ kind: "updateModule", uuid: PATIENTS, patch: { caseType: "kid" } },
			]),
		).toBeUndefined();
	});

	it("refuses a field edit that strands a hold exactly as the absolute gate does, and admits it with the move", () => {
		const doc = held();
		const strand: Mutation = {
			kind: "updateField",
			uuid: MOVE_U("visits"),
			targetKind: "repeat",
			patch: { data_source: { ids_query: PATIENTS_BY_ENTERED_ID } },
		} as Mutation;
		const refused = expectCommitParity(doc, [strand]);
		expect(refused.ok ? [] : refused.findings.map((f) => f.code)).toContain(
			"QUERY_REPEAT_MODEL_ITERATION_SHAPE",
		);
		expect(
			expectCommitParity(doc, [
				strand,
				{
					kind: "holdPlacements",
					holds: [
						{
							target: "query-repeat",
							fieldUuid: MOVE_U("visits"),
							placement: "count",
						},
					],
				},
			]).ok,
		).toBe(true);
	});
});

describe("edits that decide a menu's kind", () => {
	/* Which creates a form's links carry decides its menu's kind and the
	 * session values its entry gives, which links from other forms read, so
	 * a held kind, a link, and a new case change of a form with links each
	 * take the absolute gate; a new case change of a form without links
	 * keeps its bounded footprint. */
	it("takes the absolute gate for a held menu kind, a link, and a linked form's case changes", () => {
		const { doc, moduleUuid, formUuid } = fixture();
		expect(
			incrementalValidationScope(doc, [
				{
					kind: "holdPlacements",
					holds: [{ target: "module-kind", moduleUuid, placement: "advanced" }],
				} as Mutation,
			]),
		).toBeUndefined();
		const link: Mutation = {
			kind: "addFormLink",
			formUuid,
			link: {
				uuid: testUuid("kind-scope-link"),
				target: { type: "module", moduleUuid },
			},
		};
		expect(incrementalValidationScope(doc, [link])).toBeUndefined();

		const removeOwn: Mutation = {
			kind: "updateForm",
			uuid: formUuid,
			patch: {},
			caseOperationChange: {
				operation: "remove",
				uuid: ownCaseUuidFor(formUuid),
			},
		} as Mutation;
		expect(incrementalValidationScope(doc, [removeOwn])).not.toBeUndefined();
		const linked = editDoc(doc, (draft) => {
			draft.forms[formUuid].formLinks = [
				{
					uuid: testUuid("kind-scope-held-link"),
					target: { type: "module", moduleUuid },
				},
			];
		});
		expect(actualScope(linked, [removeOwn], linked)).toBeUndefined();
	});
});

describe("menus that list forms on one screen", () => {
	const CLINIC = testUuid("scope-screen-clinic");
	const CLINIC_VISIT = testUuid("scope-screen-clinic-visit");
	const EXTRAS = testUuid("scope-screen-extras");

	/** A case-first menu whose form's display condition reads the chosen
	 *  case, and a submenu that shows its forms on that menu's screen. */
	function sharedScreenDoc(): ReturnType<typeof buildDoc> {
		const doc = editDoc(
			buildDoc({
				appName: "Shared screen",
				caseTypes: [
					{
						name: "patient",
						properties: [{ name: "status", label: proseText("Status") }],
					},
				],
				modules: [
					{
						uuid: CLINIC,
						name: "Clinic",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								uuid: CLINIC_VISIT,
								name: "Clinic visit",
								type: "followup",
								displayCondition: eq(
									prop("patient", "status"),
									literal("open"),
								),
								fields: [f({ kind: "text", id: "note", label: "Note" })],
							},
						],
					},
					{
						uuid: EXTRAS,
						name: "Extras",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								name: "Extra visit",
								type: "followup",
								fields: [f({ kind: "text", id: "extra", label: "Extra" })],
							},
						],
					},
				],
			}),
			(doc) => {
				doc.modules[EXTRAS].parentModuleUuid = CLINIC;
				doc.modules[EXTRAS].formsInMenuAbove = true;
			},
		);
		return doc;
	}

	it("takes the whole-document gate to show a menu's forms in the menu above or to clear it", () => {
		const doc = sharedScreenDoc();
		for (const on of [true, null])
			expect(
				incrementalValidationScope(doc, [
					{
						kind: "updateModule",
						uuid: EXTRAS,
						patch: { formsInMenuAbove: on },
					} as Mutation,
				]),
			).toBeUndefined();
	});

	it("checks the forms of every menu on the touched menu's screen", () => {
		const doc = sharedScreenDoc();
		const scope = incrementalValidationScope(doc, [
			{ kind: "setModuleMedia", uuid: EXTRAS, icon: null, audioLabel: null },
		]);
		expect(scope?.moduleUuids).toEqual(new Set([EXTRAS, CLINIC]));
		expect(scope?.formUuids).toContain(CLINIC_VISIT);
	});

	it("sees a finding another menu on the screen takes from the touched menu's edit", () => {
		const doc = sharedScreenDoc();
		const batch: Mutation[] = [
			{
				kind: "setCaseListMeta",
				uuid: EXTRAS,
				patch: { selection: MULTIPLE_FIVE },
			},
		];
		expect(incrementalValidationScope(doc, batch)).not.toBeUndefined();
		const verdict = expectCommitParity(doc, batch);
		expect(verdict.ok ? [] : verdict.findings.map((f) => f.code)).toContain(
			"FORM_DISPLAY_CONDITION_CASE_DATA_UNAVAILABLE",
		);
	});

	it("takes the whole-document gate where a batch turns whether every form above opens one case", () => {
		// Two top-level menus show their forms on the first menu and "Under
		// A" keeps its screen beneath the first. Letting B's list choose
		// several cases gives B's form another first selection than A's, so
		// the forms above no longer open one case, which Under A's forms'
		// after-submit reads.
		const A = testUuid("scope-first-menu-a");
		const B = testUuid("scope-first-menu-b");
		const UNDER_A = testUuid("scope-first-menu-under-a");
		const menu = (uuid: string, name: string) => ({
			uuid,
			name,
			caseType: "patient",
			caseListConfig: caseListConfig([{ field: "case_name", header: "Name" }]),
			forms: [
				{
					name: `${name} visit`,
					type: "followup" as const,
					fields: [f({ kind: "text", id: "note", label: "Note" })],
				},
			],
		});
		const doc = buildDoc(
			{
				appName: "First menu",
				caseTypes: [{ name: "patient", properties: [] }],
				modules: [menu(A, "A"), menu(UNDER_A, "Under A"), menu(B, "B")],
			},
			(draft) => {
				draft.modules[A].formsInMenuAbove = true;
				draft.modules[B].formsInMenuAbove = true;
				draft.modules[UNDER_A].parentModuleUuid = A;
			},
		);
		const batch: Mutation[] = [
			{ kind: "setCaseListMeta", uuid: B, patch: { selection: MULTIPLE_FIVE } },
		];
		expect(incrementalValidationScope(doc, batch)).toBeUndefined();
		expectCommitParity(doc, batch);
	});

	it("agrees with the whole-document verdict over the menu-screens corpus", {
		timeout: 60_000,
	}, () => {
		let scoped = 0;
		for (const doc of fc.sample(menuScreenDocArbitrary, {
			seed: 20261117,
			numRuns: 30,
		})) {
			for (const moduleUuid of doc.moduleOrder) {
				const mod = doc.modules[moduleUuid];
				if (mod?.caseType === undefined) continue;
				const batches: Mutation[][] = [
					[
						{
							kind: "setCaseListMeta",
							uuid: moduleUuid,
							patch: {
								selection:
									mod.caseListConfig?.selection === undefined
										? MULTIPLE_FIVE
										: null,
							},
						},
					],
					[
						{
							kind: "setCaseListMenuItem",
							uuid: moduleUuid,
							item: mod.caseListMenuItem === undefined ? {} : null,
						} as Mutation,
					],
				];
				for (const batch of batches) {
					if (incrementalValidationScope(doc, batch) !== undefined) scoped++;
					expectCommitParity(doc, batch);
				}
			}
		}
		expect(scoped).toBeGreaterThan(20);
	});
});

// A Search button condition that reads the session holds only where every
// entry showing the list declares it, which a follow-up returning to the list
// with its case does (`suite/case-search/buttonCondition.ts`). Sending that
// form home instead is an edit of the form alone, yet it refuses the menu's
// condition, so the scoped gate refuses it as the whole-document gate does.
describe("a Search button condition's menu in every footprint", () => {
	const VISIT_MENU = asUuid("00000000-0000-4000-8000-000000000301");
	const VISIT = asUuid("00000000-0000-4000-8000-000000000302");
	const doc = buildDoc({
		appName: "Search button scopes",
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "Register",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Register",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "case_name",
								label: "Name",
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
						],
					},
				],
			},
			{
				uuid: VISIT_MENU,
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				caseSearchConfig: {
					searchButtonDisplayCondition: eq(
						sessionContext("username"),
						literal("A"),
					),
				},
				forms: [
					{
						uuid: VISIT,
						name: "Visit",
						type: "followup",
						postSubmit: "previous",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
				],
			},
		],
	});

	it("re-runs the menu's rules when a form showing its list is sent home", () => {
		const mutations: Mutation[] = [
			{ kind: "updateForm", uuid: VISIT, patch: { postSubmit: "app_home" } },
		];
		expect(
			incrementalValidationScope(doc, mutations)?.moduleUuids?.has(VISIT_MENU),
		).toBe(true);
		expect(expectCommitParity(doc, mutations)).toMatchObject({ ok: false });
	});
});
