import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { expectAdmittedDoc } from "@/lib/agent/__tests__/admittedFixture";
import {
	entrySessionDatums,
	formLinkProjectionContext,
} from "@/lib/commcare/formLinkProjection";
import { serializeWire } from "@/lib/commcare/xpath";
import { parseFormExpression } from "@/lib/commcare/xpath/expressionAst";
import { possibleFinalSessionCaseTypes } from "@/lib/doc/caseOperationOrder";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch } from "@/lib/doc/mutations";
import {
	type CaseOperation,
	collectTranslationUnits,
	NEW_APP_SETTINGS,
} from "@/lib/domain";
import {
	eq,
	formField,
	ifExpr,
	literal,
	neq,
	sessionContext,
	term,
} from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import { runValidation } from "../runner";
import { ownArms } from "./ownArms";

const KEY = testUuid("11111111-1111-4111-8111-111111111111");
const SESSION_UPDATE = testUuid("22222222-2222-4222-8222-222222222222");
const CREATE = testUuid("33333333-3333-4333-8333-333333333333");
const SESSION_RESTORE = testUuid("88888888-8888-4888-8888-888888888888");
const SOURCE_MODULE = testUuid("44444444-4444-4444-8444-444444444444");
const SOURCE_FORM = testUuid("55555555-5555-4555-8555-555555555555");
const TARGET_MODULE = testUuid("66666666-6666-4666-8666-666666666666");
const TARGET_FORM = testUuid("77777777-7777-4777-8777-777777777777");

function multipleConfig(maximum = 10) {
	return {
		...caseListConfig([{ field: "case_name", header: "Name" }]),
		selection: { kind: "multiple" as const, maximum },
	};
}

function directCollectionLinkDoc(
	caseOperations: readonly CaseOperation[] = [],
) {
	const doc = buildDoc({
		caseTypes: [
			{ name: "patient", properties: [] },
			{ name: "visit", properties: [] },
			{ name: "client", properties: [] },
		],
		modules: [
			{
				uuid: SOURCE_MODULE,
				name: "Source",
				caseType: "patient",
				caseListConfig: multipleConfig(10),
				forms: [
					{
						uuid: SOURCE_FORM,
						name: "Source form",
						type: "followup",
						fields: [f({ uuid: KEY, kind: "text", id: "decision" })],
						formLinks: [
							{
								target: {
									type: "form",
									moduleUuid: TARGET_MODULE,
									formUuid: TARGET_FORM,
								},
							},
						],
					},
				],
			},
			{
				uuid: TARGET_MODULE,
				name: "Target",
				caseType: "patient",
				caseListConfig: multipleConfig(10),
				forms: [
					{
						uuid: TARGET_FORM,
						name: "Target form",
						type: "followup",
						fields: [f({ kind: "text", id: "note" })],
					},
				],
			},
		],
	});
	expectAdmittedDoc(doc);
	const own = ownArms(doc.forms[SOURCE_FORM]);
	return editDoc(doc, (doc) => {
		doc.forms[SOURCE_FORM].caseOperations = [...own, ...caseOperations];
	});
}

function retypeSelected(condition?: CaseOperation["condition"]): CaseOperation {
	return {
		uuid: SESSION_UPDATE,
		id: "retype_selected",
		action: "update",
		caseType: "patient",
		target: { kind: "session" },
		retype: "visit",
		...(condition !== undefined && { condition }),
	};
}

function restoreSelected(): CaseOperation {
	return {
		uuid: SESSION_RESTORE,
		id: "restore_selected",
		action: "update",
		caseType: "visit",
		target: { kind: "session" },
		retype: "patient",
	};
}

function retypePossiblySelectedExpression(): CaseOperation {
	return {
		uuid: SESSION_UPDATE,
		id: "retype_possible_selected_case",
		action: "update",
		caseType: "patient",
		target: {
			kind: "expression",
			expr: term(literal("runtime-patient-id")),
		},
		retype: "visit",
	};
}

function restorePossiblySelectedExpression(): CaseOperation {
	return {
		uuid: SESSION_RESTORE,
		id: "restore_possible_selected_case",
		action: "update",
		caseType: "visit",
		target: {
			kind: "expression",
			expr: term(literal("runtime-patient-id")),
		},
		retype: "patient",
	};
}

function codes(doc: ReturnType<typeof buildDoc>): string[] {
	return runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(
		(error) => error.code,
	);
}

const CHILD_DATUM = "case_id_new_visit_0";

function linkExpressionDoc(options: {
	condition?: Expression;
	datumXpath?: Expression;
}) {
	const doc = buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [],
			},
			{
				name: "visit",
				parent_type: "patient",
				properties: [],
			},
			{
				name: "next_case",
				properties: [],
			},
		],
		modules: [
			{
				uuid: SOURCE_MODULE,
				name: "Patients",
				caseType: "patient",
				caseListConfig: multipleConfig(),
				forms: [
					{
						uuid: SOURCE_FORM,
						name: "Create visits",
						type: "followup",
						fields: [
							f({
								kind: "text",
								id: "visit_name",
								caseWrite: {
									caseType: "visit",
									property: "case_name",
								},
							}),
						],
						formLinks: [
							{
								...(options.condition !== undefined && {
									condition: options.condition,
								}),
								target: {
									type: "form",
									moduleUuid: TARGET_MODULE,
									formUuid: TARGET_FORM,
								},
								...(options.datumXpath !== undefined && {
									datums: [
										{
											name: { kind: "selected-case", module: TARGET_MODULE },
											xpath: options.datumXpath,
										},
									],
								}),
							},
						],
					},
				],
			},
			{
				uuid: TARGET_MODULE,
				name: "Next cases",
				caseType: "next_case",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: TARGET_FORM,
						name: "Review next case",
						type: "followup",
						fields: [
							f({
								kind: "text",
								id: "case_name",
								caseWrite: {
									caseType: "next_case",
									property: "case_name",
								},
							}),
						],
					},
				],
			},
		],
	});
	const child = buildDoc({
		caseTypes: [{ name: "visit", properties: [] }],
		modules: [
			{
				name: "Visits",
				caseType: "visit",
				caseListMenuItem: {},
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [],
			},
		],
	});
	const childUuid = child.moduleOrder[0];
	const linked = editDoc(doc, (doc) => {
		doc.moduleOrder.push(childUuid);
		doc.modules[childUuid] = child.modules[childUuid];
		doc.formOrder[childUuid] = [];
	});
	const baseline = editDoc(linked, (doc) => {
		delete doc.forms[SOURCE_FORM].formLinks;
		doc.forms[SOURCE_FORM].postSubmit = "app_home";
	});
	expectAdmittedDoc(baseline);
	return linked;
}

describe("multi-select absolute validation", () => {
	it.each([
		["close", 101],
		["close", 102],
		["followup", 101],
		["followup", 501],
		["followup", 2_147_483_647],
	] as const)(
		"allows a Web Apps %s form to choose %s cases",
		(type, maximum) => {
			const doc = buildDoc({
				appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
				caseTypes: [{ name: "patient", properties: [] }],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseListConfig: multipleConfig(maximum),
						forms: [
							{
								name: "Close selected cases",
								type,
								postSubmit: "app_home",
								fields:
									type === "close"
										? [f({ kind: "hidden", id: "ready", calculate: "'yes'" })]
										: [
												f({ kind: "text", id: "outcome" }),
												f({
													kind: "text",
													id: "note",
													required: "#form/outcome = 'followup'",
												}),
											],
							},
						],
					},
				],
			});
			expectAdmittedDoc(doc);
			const [module] = doc.moduleOrder;
			const [form] = doc.formOrder[module];
			const changed = produce(doc, (draft) => {
				draft.forms[form].postSubmit = "module";
			});
			expectAdmittedDoc(changed);
		},
	);

	it("requires a batch consumer for a list that also keeps its tile setting", () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: {
						...multipleConfig(),
						tile: { persistOnForms: true },
					},
					forms: [
						{
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "case_name",
									caseWrite: {
										caseType: "patient",
										property: "case_name",
									},
								}),
							],
						},
					],
				},
			],
		});
		const scalar = editDoc(doc, (doc) => {
			delete doc.modules[doc.moduleOrder[0]].caseListConfig?.selection;
			delete doc.modules[doc.moduleOrder[0]].caseListConfig?.tile;
		});
		expectAdmittedDoc(scalar);

		expect(codes(doc)).toEqual(
			expect.arrayContaining(["MULTI_SELECT_NO_BATCH_CONSUMER"]),
		);
	});

	it("lets a form-less case-list parent hand the complete set to a compatible child", () => {
		const built = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Choose patients",
					caseType: "patient",
					caseListMenuItem: {},
					caseListConfig: multipleConfig(5),
					forms: [],
				},
				{
					name: "Review patients",
					caseType: "patient",
					caseListConfig: multipleConfig(5),
					forms: [
						{
							name: "Review",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
			],
		});
		const [parentUuid, childUuid] = built.moduleOrder;
		const doc = editDoc(built, (doc) => {
			doc.modules[childUuid].parentModuleUuid = parentUuid;
		});

		expectAdmittedDoc(doc);

		const fewer = editDoc(doc, (doc) => {
			doc.modules[childUuid].caseListConfig = multipleConfig(4);
		});
		expect(codes(fewer)).toContain("MULTI_SELECT_NO_BATCH_CONSUMER");
	});

	it("allows primary writes while rejecting shared selected-case expressions", () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "note", label: proseText("Note") }],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: multipleConfig(),
					forms: [
						{
							name: "Review",
							type: "followup",
							fields: [
								f({
									kind: "text",
									id: "note",
									caseWrite: { caseType: "patient", property: "note" },
									default_value: term({
										kind: "form-case",
										caseType: "patient",
										property: "case_name",
									}),
								}),
							],
						},
					],
				},
			],
		});
		// Case name exists implicitly; shared expressions still cannot choose
		// one record from a multi-selection.
		expect(codes(doc)).toEqual(["MULTI_SELECT_SHARED_CASE_EXPRESSION"]);
		const plain = editDoc(doc, (doc) => {
			const field = Object.values(doc.fields)[0];
			if (field.kind !== "text")
				throw new Error("Fixture requires a text field");
			delete field.default_value;
		});
		expectAdmittedDoc({ ...plain });
	});

	it("rejects authored-key creates, session links, and scope-order reversals", () => {
		const built = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [],
				},
				{ name: "visit", properties: [] },
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: multipleConfig(),
					forms: [
						{
							name: "Review",
							type: "followup",
							fields: [f({ uuid: KEY, kind: "text", id: "key" })],
						},
					],
				},
			],
		});
		const moduleUuid = built.moduleOrder[0];
		const formUuid = built.formOrder[moduleUuid][0];
		expectAdmittedDoc({ ...built });
		const doc = editDoc(built, (doc) => {
			doc.forms[formUuid].caseOperations = [
				...ownArms(doc.forms[formUuid]),
				{
					uuid: SESSION_UPDATE,
					id: "update_selected",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
				},
				{
					uuid: CREATE,
					id: "create_visit",
					action: "create",
					caseType: "visit",
					target: { kind: "new", idFrom: KEY },
					name: term(literal("Visit")),
				},
				{
					uuid: SESSION_RESTORE,
					id: "update_found",
					action: "update",
					caseType: "visit",
					target: {
						kind: "expression",
						expr: term(literal("found-visit")),
					},
					links: [
						{
							identifier: "parent",
							targetType: "patient",
							target: { kind: "session" },
							relationship: "child",
						},
					],
				},
			] satisfies CaseOperation[];
		});

		const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
		expect(findings.map((finding) => finding.code)).toEqual(
			expect.arrayContaining([
				"MULTI_SELECT_SESSION_OPERATION_LINK",
				"MULTI_SELECT_OPERATION_ORDER",
			]),
		);
		// The session link is refused on the update that runs once for the
		// form, where "the selected case" names no one case.
		expect(
			findings
				.filter(
					(finding) => finding.code === "MULTI_SELECT_SESSION_OPERATION_LINK",
				)
				.map((finding) => finding.details?.operationId),
		).toEqual(["update_found"]);
	});

	it("requires a direct destination form to accept the complete set", () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [],
				},
			],
			modules: [
				{
					uuid: SOURCE_MODULE,
					name: "Source",
					caseType: "patient",
					caseListConfig: multipleConfig(10),
					forms: [
						{
							uuid: SOURCE_FORM,
							name: "Source form",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
							formLinks: [
								{
									target: {
										type: "form",
										moduleUuid: TARGET_MODULE,
										formUuid: TARGET_FORM,
									},
								},
							],
						},
					],
				},
				{
					uuid: TARGET_MODULE,
					name: "Target",
					caseType: "patient",
					caseListConfig: multipleConfig(5),
					forms: [
						{
							uuid: TARGET_FORM,
							name: "Target form",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
			],
		});
		expect(codes(doc)).toEqual(["FORM_LINK_SELECTION_CARDINALITY"]);
		const matched = editDoc(doc, (doc) => {
			doc.modules[TARGET_MODULE].caseListConfig = multipleConfig(10);
		});
		expectAdmittedDoc({ ...matched });
	});

	it("carries the full set of offered types to the next form", () => {
		const doc = editDoc(directCollectionLinkDoc(), (doc) => {
			for (const module of [SOURCE_MODULE, TARGET_MODULE]) {
				const list = doc.modules[module].caseListConfig;
				if (!list) throw new Error("Expected a case list.");
				list.additionalCaseTypes = ["visit"];
			}
		});
		expectAdmittedDoc(doc);
	});

	it.each([false, true])(
		"carries records into a menu listing shared forms (%s)",
		(ownList) => {
			const listing = testUuid("linked-form-listing");
			const doc = editDoc(directCollectionLinkDoc(), (doc) => {
				for (const module of [SOURCE_MODULE, TARGET_MODULE]) {
					const list = doc.modules[module].caseListConfig;
					if (!list) throw new Error("Expected a case list.");
					list.additionalCaseTypes = ["visit"];
				}
				doc.modules[listing] = {
					uuid: listing,
					id: "visit_route",
					name: "Visit route",
					formsFromMenu: { menuUuid: TARGET_MODULE },
					...(ownList && {
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Visit" },
						]),
					}),
				};
				doc.moduleOrder.push(listing);
				doc.formOrder[listing] = [];
				const link = doc.forms[SOURCE_FORM].formLinks?.[0];
				if (!link) throw new Error("Expected the collection link.");
				link.target = {
					type: "form",
					moduleUuid: listing,
					formUuid: TARGET_FORM,
				};
			});
			if (ownList) expectAdmittedDoc(doc);
			else expect(codes(doc)).toEqual(["MISSING_CASE_LIST_COLUMNS"]);
			const datum = entrySessionDatums(
				doc,
				formLinkProjectionContext(doc),
				listing,
				TARGET_FORM,
			).find((value) => value.nodeset);
			if (!datum?.nodeset)
				throw new Error("Expected the listing's selection datum.");
			expect(datum.maxSelectValue).toBe(10);
			expect(serializeWire(datum.nodeset, { target: "suite" }).text).toContain(
				"@case_type = 'visit'",
			);
		},
	);

	it("allows a selected case to change to an additional type the next form opens", () => {
		const doc = editDoc(
			directCollectionLinkDoc([
				retypeSelected(eq(formField(KEY), literal("change"))),
			]),
			(doc) => {
				const list = doc.modules[TARGET_MODULE].caseListConfig;
				if (!list) throw new Error("Expected a case list.");
				list.additionalCaseTypes = ["visit"];
			},
		);
		expectAdmittedDoc(doc);
	});

	it("refuses to carry selected cases after a session operation can change their type", () => {
		const doc = directCollectionLinkDoc([
			retypeSelected(eq(formField(KEY), literal("change"))),
		]);
		const finding = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).find(
			(error) => error.code === "FORM_LINK_SELECTION_CASE_TYPE_CHANGED",
		);

		expect(finding).toMatchObject({
			location: { formUuid: SOURCE_FORM, formName: "Source form" },
			details: {
				expectedCaseType: "patient",
				possibleFinalCaseTypes: "visit, patient",
			},
		});
	});

	it("keeps both the unchanged selection and a native type assignment inside a repeat", () => {
		const repeat = testUuid("retained-case-type-repeat");
		const operation: CaseOperation = {
			uuid: SESSION_UPDATE,
			id: "retype_selected",
			action: "update",
			caseType: "visit",
			target: { kind: "session" },
			retype: "visit",
			forEach: { repeat },
			placement: {
				kind: "save-to-case",
				repeat,
				path: ["retype_selected"],
				noRetypeKeyGuard: true,
			},
		};
		const doc = editDoc(directCollectionLinkDoc(), (doc) => {
			addFixtureField(doc, SOURCE_FORM, {
				kind: "repeat",
				repeat_mode: "user_controlled",
				uuid: repeat,
				id: "rounds",
				label: proseText("Rounds"),
			});
			addFixtureField(doc, repeat, {
				kind: "case_change",
				uuid: testUuid("retained-retype-position"),
				id: operation.id,
				operationUuid: operation.uuid,
			});
		});
		expect(
			[...possibleFinalSessionCaseTypes(doc, SOURCE_FORM, [operation])].sort(),
		).toEqual(["patient", "visit"]);
	});

	it("checks the case type set by a saved guard before carrying a multiple selection", () => {
		const operation: CaseOperation = {
			uuid: SESSION_UPDATE,
			id: "rename_selected",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			rename: term(literal("Renamed")),
			placement: { kind: "save-to-case", path: ["rename_selected"] },
			guardTypeExpressions: [
				{
					guard: "text",
					value: ifExpr(
						eq(formField(KEY), literal("change")),
						term(literal("visit")),
						term(literal("patient")),
					),
				},
			],
		};
		const doc = directCollectionLinkDoc([operation]);
		expect([...possibleFinalSessionCaseTypes(doc, SOURCE_FORM)].sort()).toEqual(
			["patient", "visit"],
		);
		expect(
			runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).find(
				(error) => error.code === "FORM_LINK_SELECTION_CASE_TYPE_CHANGED",
			),
		).toMatchObject({ details: { expectedCaseType: "patient" } });
	});

	it("allows the carry when an inherited unconditional operation restores every changed case", () => {
		const doc = directCollectionLinkDoc([
			retypeSelected(eq(formField(KEY), literal("change"))),
			restoreSelected(),
		]);

		expectAdmittedDoc(doc);
	});

	it("refuses the carry when an expression-target retype may address a selected case", () => {
		const doc = directCollectionLinkDoc([retypePossiblySelectedExpression()]);
		const finding = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).find(
			(error) => error.code === "FORM_LINK_SELECTION_CASE_TYPE_CHANGED",
		);

		expect(finding).toMatchObject({
			details: {
				expectedCaseType: "patient",
				possibleFinalCaseTypes: "visit, patient",
			},
		});
	});

	it("allows the carry when the same possible alias unconditionally restores its type", () => {
		const doc = directCollectionLinkDoc([
			retypePossiblySelectedExpression(),
			restorePossiblySelectedExpression(),
		]);

		expectAdmittedDoc(doc);
	});

	it("ignores a retype of a generated case that cannot alias the selection", () => {
		const doc = directCollectionLinkDoc([
			{
				uuid: CREATE,
				id: "create_separate_patient",
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				name: term(literal("Separate patient")),
			},
			{
				uuid: SESSION_UPDATE,
				id: "retype_separate_patient",
				action: "update",
				caseType: "patient",
				target: { kind: "op", opUuid: CREATE },
				retype: "visit",
			},
		]);

		expectAdmittedDoc(doc);
	});

	it("the conservative type analysis excludes generated identities when alias branches overflow", () => {
		const generated = testUuid("overflow-generated");
		const operations: CaseOperation[] = [
			{
				uuid: generated,
				id: "create_generated_patient",
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				name: term(literal("Generated patient")),
			},
			{
				uuid: testUuid("overflow-distinct-retype"),
				id: "retype_generated_patient",
				action: "update",
				caseType: "patient",
				target: { kind: "op", opUuid: generated },
				retype: "client",
			},
			...Array.from({ length: 14 }, (_, index): CaseOperation => {
				const patientToVisit = index % 2 === 0;
				return {
					uuid: testUuid(`overflow-alias-${index}`),
					id: `retype_possible_alias_${index}`,
					action: "update",
					caseType: patientToVisit ? "patient" : "visit",
					target: {
						kind: "expression",
						expr: term(literal(`runtime-case-${index}`)),
					},
					retype: patientToVisit ? "visit" : "patient",
				};
			}),
		];
		const doc = directCollectionLinkDoc(operations);

		expect([...possibleFinalSessionCaseTypes(doc, SOURCE_FORM)].sort()).toEqual(
			["patient", "visit"],
		);
	});

	it("admits a child case per selected parent, linked to each selected case", () => {
		// A create linked to the loaded case runs once per selected case, so
		// "the case this form opened" names the current selected case in each
		// iteration: one child under each, as the wire makes it.
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [],
				},
				{
					name: "visit",
					parent_type: "patient",
					properties: [],
				},
			],
			modules: [
				{
					uuid: SOURCE_MODULE,
					name: "Patients",
					caseType: "patient",
					caseListConfig: multipleConfig(),
					forms: [
						{
							uuid: SOURCE_FORM,
							name: "Create visits",
							type: "followup",
							fields: [
								f({
									kind: "text",
									id: "visit_name",
									caseWrite: {
										caseType: "visit",
										property: "case_name",
									},
								}),
							],
							formLinks: [
								{
									target: {
										type: "form",
										moduleUuid: TARGET_MODULE,
										formUuid: TARGET_FORM,
									},
								},
							],
						},
					],
				},
				{
					uuid: TARGET_MODULE,
					name: "Visits",
					caseType: "visit",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: TARGET_FORM,
							name: "Review visit",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
			],
		});

		const create = doc.forms[SOURCE_FORM].caseOperations?.find(
			(operation) => operation.action === "create",
		);
		expect(create?.links).toEqual([
			expect.objectContaining({
				identifier: "parent",
				target: { kind: "session" },
			}),
		]);
		// The form makes a child per selected parent, so no one new visit can
		// be carried into the visit form, which opens one visit.
		expect(codes(doc)).not.toContain("MULTI_SELECT_SESSION_OPERATION_LINK");
		expect(codes(doc)).toContain("FORM_LINK_SELECTION_CARDINALITY");
		expectAdmittedDoc(
			editDoc(doc, (doc) => {
				delete doc.forms[SOURCE_FORM].formLinks;
				doc.forms[SOURCE_FORM].postSubmit = "app_home";
			}),
		);
	});

	it.each([
		{
			surface: "condition",
			options: {
				condition: neq(
					{
						kind: "session-datum",
						datum: { kind: "new-child-case", caseType: "visit" },
					},
					literal(""),
				),
			},
		},
		{
			surface: "carried value",
			options: {
				datumXpath: term({
					kind: "session-datum",
					datum: { kind: "new-child-case", caseType: "visit" },
				}),
			},
		},
	])(
		"refuses a link $surface that reads the one new child a form makes per selected parent",
		({ options }) => {
			// The form makes a visit under each selected patient, so its entry
			// supplies no one new visit for a link to read.
			expect(codes(linkExpressionDoc({}))).not.toContain(
				"SESSION_DATUM_NOT_SUPPLIED",
			);
			expect(codes(linkExpressionDoc(options))).toContain(
				"SESSION_DATUM_NOT_SUPPLIED",
			);
		},
	);

	it.each([
		"count(instance('commcaresession')/session/data/*) > 0",
		"instance('commcaresession')/session/data/*",
		"count(instance('commcaresession')/session/data/unrelated/following-sibling::*) > 0",
		"count(instance('commcaresession')/session/context/userid[../../data[count(*) = 2]]) > 0",
		`instance('commcaresession')/session/context/userid[../../data/${CHILD_DATUM}/following-sibling::*]`,
	])(
		"refuses broad or filtered session access before storage: %s",
		(source) => {
			const doc = linkExpressionDoc({});
			const link = doc.forms[SOURCE_FORM].formLinks?.[0];
			if (link === undefined) throw new Error("Fixture requires a form link");
			const result = parseFormExpression(source, {
				doc,
				lookup: "unavailable",
				slot: {
					entity: "form",
					uuid: SOURCE_FORM,
					slot: "form_link_condition",
					member: { linkUuid: link.uuid },
				},
			});
			expect(result.ok).toBe(false);
		},
	);

	it("allows plain unrelated exact session reads without filters", () => {
		const doc = linkExpressionDoc({
			condition: neq(sessionContext("userid"), literal("")),
		});

		const toModule = editDoc(doc, (doc) => {
			const link = doc.forms[SOURCE_FORM].formLinks?.[0];
			if (link === undefined) throw new Error("Fixture requires a form link");
			link.target = { type: "module", moduleUuid: TARGET_MODULE };
		});
		expectAdmittedDoc({ ...toModule });
	});

	it("preserves ordinary one-case links between different case types", () => {
		const doc = buildDoc({
			caseTypes: [
				{ name: "patient", properties: [] },
				{ name: "household", properties: [] },
			],
			modules: [
				{
					uuid: SOURCE_MODULE,
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: SOURCE_FORM,
							name: "Review patient",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
							formLinks: [
								{
									datums: [
										{
											name: { kind: "selected-case", module: TARGET_MODULE },
											xpath: term(literal("household-id")),
										},
									],
									target: {
										type: "form",
										moduleUuid: TARGET_MODULE,
										formUuid: TARGET_FORM,
									},
								},
							],
						},
					],
				},
				{
					uuid: TARGET_MODULE,
					name: "Households",
					caseType: "household",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: TARGET_FORM,
							name: "Inspect household",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
			],
		});

		expectAdmittedDoc(doc);
	});
});

describe("a translation that shows values of its own in a form over a set of cases", () => {
	const GREET = testUuid("greet-over-a-set");
	function withSpanishLabel(readsCase: boolean) {
		const doc = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: multipleConfig(),
					forms: [
						{
							name: "Review",
							type: "followup",
							fields: [
								f({ uuid: GREET, kind: "label", id: "greet", label: "Hello" }),
							],
						},
					],
				},
			],
		});
		// The label's unit is the same in every language, so it is found in
		// the document before Spanish is added.
		const unit = collectTranslationUnits(doc).find(
			(one) =>
				one.owner.kind === "field" &&
				one.owner.fieldUuid === GREET &&
				one.role === "field-label",
		);
		const spanish = appliedBatch(doc, [
			{ kind: "addLanguage", language: { language: "spa" }, wireCode: "es" },
		]).doc;
		return produce(spanish, (draft) => {
			if (unit === undefined || draft.localization === undefined)
				throw new Error("Missing the label's translation unit.");
			draft.localization.translations.spa[unit.id] = {
				value: {
					parts: [
						{ kind: "text", text: "Hola " },
						...(readsCase
							? [
									{
										kind: "case-ref" as const,
										caseType: "patient",
										property: "case_name",
									},
								]
							: []),
					],
				},
				valueMode: "independent-values",
				sourceFingerprint: unit.sourceFingerprint,
				origin: "human",
				review: "reviewed",
				translatedFrom: "eng",
			};
		});
	}

	it("refuses a case read only the translation holds, as it refuses one in the source", () => {
		expect(codes(withSpanishLabel(false))).not.toContain(
			"MULTI_SELECT_SHARED_CASE_EXPRESSION",
		);
		expect(codes(withSpanishLabel(true))).toContain(
			"MULTI_SELECT_SHARED_CASE_EXPRESSION",
		);
	});
});

it("refuses Search on clear on a list that chooses every match automatically", () => {
	const doc = editDoc(directCollectionLinkDoc(), (doc) => {
		doc.modules[SOURCE_MODULE].caseListConfig = {
			...multipleConfig(),
			selection: { kind: "multiple", maximum: 10, autoSelect: true },
		};
	});
	expect(codes(doc)).not.toContain("MULTI_SELECT_SEARCH_ON_CLEAR");
	const searched = editDoc(doc, (doc) => {
		doc.modules[SOURCE_MODULE].caseSearchConfig = { searchOnClear: true };
	});
	expect(codes(searched)).toContain("MULTI_SELECT_SEARCH_ON_CLEAR");
});
