import { Immer } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { addFixtureField, buildDoc, f } from "@/lib/__tests__/docHelpers";
import { expectAdmittedDoc } from "@/lib/agent/__tests__/admittedFixture";
import {
	placementIneligibility,
	planPlacements,
} from "@/lib/commcare/placement";
import { placementsToHold } from "@/lib/commcare/placementHolds";
import { planFieldCaseWrite } from "@/lib/doc/fieldCaseWriteMutations";
import {
	LOOKUP_CONTEXT_UNAVAILABLE,
	type LookupValidationContext,
} from "@/lib/doc/lookupReferences";
import { applyMutations } from "@/lib/doc/mutations";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import {
	type BlueprintDoc,
	CASE_OPERATION_IDENTIFIER_FORMAT_MESSAGE,
	CASE_OPERATION_PROPERTY_FORMAT_MESSAGE,
	type CaseOperation,
	effectiveCaseTypes,
	FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES,
	formCaseWriteViews,
	heldOnlyCaseWriteNameSentence,
	isHeldOnlyCaseWriteName,
	lookupColumnIdSchema,
	lookupTableIdSchema,
	plainColumn,
	type TargetedCaseOperation,
	type Uuid,
} from "@/lib/domain";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";
import { openingDayWriteNeedsMark } from "@/lib/domain/caseWriteMark";
import {
	arith,
	concat,
	count,
	dateAdd,
	dateCoerce,
	double,
	eq,
	exists,
	fixedLocation,
	formField,
	idOf,
	ifExpr,
	isBlank,
	literal,
	lt,
	match,
	neq,
	not,
	now,
	or,
	ownerLocationAtLevel,
	prop,
	subcasePath,
	tableLookup,
	term,
	today,
} from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import { parseLookupRevision } from "@/lib/lookup/schema";
import type { ValidationErrorCode } from "../errors";
import { runValidation } from "../runner";
import { ownArms } from "./ownArms";

const CREATE = testUuid("11111111-1111-4111-8111-111111111111");
const SECOND = testUuid("22222222-2222-4222-8222-222222222222");
const THIRD = testUuid("33333333-3333-4333-8333-333333333333");
const TEXT = testUuid("44444444-4444-4444-8444-444444444444");
const NUMBER = testUuid("55555555-5555-4555-8555-555555555555");
const REPEAT_A = testUuid("66666666-6666-4666-8666-666666666666");
const REPEAT_A_TEXT = testUuid("77777777-7777-4777-8777-777777777777");
const REPEAT_B = testUuid("88888888-8888-4888-8888-888888888888");
const REPEAT_B_TEXT = testUuid("99999999-9999-4999-8999-999999999999");
const HIDDEN_ID = testUuid("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
const MULTI = testUuid("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
const REPEAT_CHILD = testUuid("cccccccc-cccc-4ccc-8ccc-cccccccccccc");
const REPEAT_CHILD_TEXT = testUuid("dddddddd-dddd-4ddd-8ddd-dddddddddddd");
const REPEAT_SIBLING = testUuid("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
const REPEAT_SIBLING_TEXT = testUuid("ffffffff-ffff-4fff-8fff-ffffffffffff");
const CASE_POSITION = testUuid("test-case-change-position");
const LOOKUP_TABLE = lookupTableIdSchema.parse(
	"00000000-0000-7000-8000-0000000000a1",
);
const LOOKUP_COLUMN = lookupColumnIdSchema.parse(
	"10000000-0000-7000-8000-0000000000a1",
);

const LOOKUP_CONTEXT: LookupValidationContext = {
	kind: "available",
	projectId: "project",
	projectRevision: parseLookupRevision("1"),
	definitions: [
		{
			id: LOOKUP_TABLE,
			name: "Owners",
			tag: "owners",
			definitionRevision: parseLookupRevision("1"),
			columns: [
				{
					id: LOOKUP_COLUMN,
					wireName: "owner",
					label: "Owner",
					dataType: "text",
				},
			],
		},
	],
};
// Complete document admission and diagnostic attribution. Native Core/HQ execution
// and Postgres storage semantics are exercised by their respective integration corpora.
function validateCandidate(
	doc: BlueprintDoc,
	context: LookupValidationContext = LOOKUP_CONTEXT_UNAVAILABLE,
) {
	// Tests assemble candidates imperatively; production documents have a new root per revision.
	const candidate = { ...doc };
	const errors = runValidation(candidate, context);
	if (errors.length === 0) expectAdmittedDoc(candidate, context);
	return errors;
}

it("admits authored writes before an appended Basic action, including shared properties", () => {
	const { doc, formUuid } = fixture();
	const form = doc.forms[formUuid];
	const own = form.caseOperations?.find(
		(operation) => operation.action === "own",
	);
	if (!own) throw new Error("Expected the form's own managed operation.");
	const positioned = (property: string): CaseOperation => ({
		uuid: SECOND,
		id: "at_position",
		action: "update",
		caseType: "patient",
		target: { kind: "expression", expr: term(literal("possible-same-case")) },
		writes: [{ property, value: term(literal("from positioned block")) }],
	});
	addFixtureField(doc, formUuid, {
		uuid: CASE_POSITION,
		id: "at_position",
		kind: "case_change",
		operationUuid: SECOND,
	});
	const managed: CaseOperation = {
		...own,
		placement: { kind: "basic", slot: "own" },
		writes: [{ property: "nickname", value: term(formField(TEXT)) }],
	};
	form.caseOperations = [managed, positioned("mixed")];
	expect(validateCandidate(doc)).toEqual([]);
	form.caseOperations = [managed, positioned("nickname")];
	expect(validateCandidate(doc)).toEqual([]);

	// Both blocks update the case, so a device and HQ's server apply them in
	// the submitted order wherever the plan puts the Basic write.
	doc.fields[TEXT] = { ...doc.fields[TEXT], id: "first.name" };
	expect(validateCandidate(doc).map(({ code }) => code)).toEqual([
		"INVALID_FIELD_ID",
	]);
});

describe("a positioned case change beside a Case Management action", () => {
	function positionedBeside(
		positioned: TargetedCaseOperation,
		managed: (own: CaseOperation) => readonly CaseOperation[],
	) {
		const { doc, formUuid } = fixture();
		const form = doc.forms[formUuid];
		const own = form.caseOperations?.find(
			(operation) => operation.action === "own",
		);
		if (!own) throw new Error("Expected the form's own managed operation.");
		addFixtureField(doc, formUuid, {
			uuid: CASE_POSITION,
			id: "at_position",
			kind: "case_change",
			operationUuid: positioned.uuid,
		});
		form.caseOperations = [...managed(own), positioned];
		return { doc, formUuid };
	}
	const basicOwn = (patch: Partial<CaseOperation>) => (own: CaseOperation) => [
		{
			...own,
			placement: { kind: "basic", slot: "own" },
			...patch,
		} as CaseOperation,
	];
	const possiblySameCase = {
		uuid: SECOND,
		id: "at_position",
		caseType: "patient",
		target: { kind: "expression", expr: term(literal("possible-same-case")) },
	} as const;

	it("holds a rename, an owner and a close of a case the Basic update renames", () => {
		for (const positioned of [
			{
				...possiblySameCase,
				action: "update",
				rename: term(literal("From the positioned block")),
			},
			{
				...possiblySameCase,
				action: "update",
				owner: term(literal("positioned-owner")),
			},
			{ ...possiblySameCase, action: "close" },
		] satisfies TargetedCaseOperation[]) {
			const { doc } = positionedBeside(
				positioned,
				basicOwn({
					name: term(formField(TEXT)),
					owner: term(formField(TEXT)),
				}),
			);
			expect(validateCandidate(doc)).toEqual([]);
		}
	});

	it("keeps a child case out of Case Management when a positioned block updates it first", () => {
		// Case Management opens a child case only of a type the app's menus
		// hold, so the child is a patient of the selected patient.
		const child = create({
			caseType: "patient",
			name: term(formField(TEXT)),
			placement: { kind: "basic", slot: "subcase", index: 0 },
			links: [
				{
					identifier: "parent",
					targetType: "patient",
					target: { kind: "session" },
					relationship: "child",
				},
			],
		});
		const positioned: TargetedCaseOperation = {
			uuid: SECOND,
			id: "at_position",
			action: "update",
			caseType: "patient",
			target: { kind: "op", opUuid: CREATE },
			writes: [{ property: "nickname", value: term(literal("early")) }],
		};
		// HQ appends a Basic child's create after the authored block, and a
		// device refuses an update of a case it doesn't hold yet
		// (`CaseXmlParser.loadCase`), so a held Basic slot can't stay...
		const { doc } = positionedBeside(positioned, (own) => [
			{ ...own, placement: { kind: "basic", slot: "own" } },
			child,
		]);
		expect(
			validateCandidate(doc).map(({ code, details }) => [
				code,
				details?.reason,
			]),
		).toEqual([["HELD_PLACEMENT_INEXPRESSIBLE", "case-changed-before-create"]]);
		// ...and with no held slot the child is saved ahead of the block.
		const { placement: _held, ...unplaced } = child;
		const fresh = positionedBeside(positioned, (own) => [
			{ ...own, placement: { kind: "basic", slot: "own" } },
			unplaced,
		]);
		expect(validateCandidate(fresh.doc)).toEqual([]);
	});
});

it("admits one action for a closing block that only saves case properties", () => {
	const { doc, formUuid } = fixture();
	const form = doc.forms[formUuid];
	const own = form.caseOperations ?? [];
	const common = {
		uuid: SECOND,
		id: "close_after_note",
		caseType: "patient",
		target: {
			kind: "expression",
			expr: term(literal("other-person")),
		} as const,
		writes: [
			{ property: "nickname", value: term(literal("Saved before close")) },
		],
	};
	form.caseOperations = [...own, { ...common, action: "close" }];
	expect(validateCandidate(doc)).toEqual([]);
	form.caseOperations = [
		...own,
		{ ...common, action: "update", closeAfter: true },
	];
	expect(validateCandidate(doc)).toEqual([
		expect.objectContaining({ code: "CASE_OPERATION_CLOSE_ACTION_REQUIRED" }),
	]);
	form.caseOperations = [
		...own,
		{
			...common,
			action: "update",
			closeAfter: true,
			rename: term(literal("Updated name")),
		},
	];
	expect(validateCandidate(doc)).toEqual([]);
});

interface Fixture {
	readonly doc: BlueprintDoc;
	readonly moduleUuid: Uuid;
	readonly formUuid: Uuid;
}

function fixture(
	formType: "followup" | "registration" | "close" = "followup",
): Fixture {
	const doc = buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "nickname", label: proseText("Nickname"), data_type: "text" },
					{ name: "score", label: proseText("Score"), data_type: "int" },
					{ name: "weight", label: proseText("Weight"), data_type: "decimal" },
					{
						name: "visited_at",
						label: proseText("Visited at"),
						data_type: "datetime",
					},
					{
						name: "next_visit_at",
						label: proseText("Next visit at"),
						data_type: "datetime",
					},
					{
						name: "visited_on",
						label: proseText("Visited on"),
						data_type: "date",
					},
					{
						name: "next_visit_on",
						label: proseText("Next visit on"),
						data_type: "date",
					},
					{ name: "tags", label: proseText("Tags"), data_type: "multi_select" },
					{ name: "mixed", label: proseText("Mixed") },
				],
			},
			{
				name: "visit",
				parent_type: "patient",
				properties: [{ name: "source_id", label: proseText("Source ID") }],
			},
			{
				name: "lead",
				properties: [{ name: "legacy", label: proseText("Legacy") }],
			},
			{
				name: "lead_copy",
				properties: [{ name: "legacy", label: proseText("Legacy") }],
			},
			{
				name: "client",
				properties: [
					{
						name: "enrolled",
						label: proseText("Enrolled"),
					},
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					columns: [
						plainColumn(testUuid("case-ops-column"), "case_name", "Name"),
					],
					searchInputs: [],
				},
				forms: [
					{
						name: "Edit",
						type: formType,
						fields: [
							f({
								uuid: TEXT,
								kind: "text",
								id: "text",
								label: proseText("Text"),
								...(formType === "registration" && {
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
							}),
							f({
								uuid: NUMBER,
								kind: "int",
								id: "number",
								label: proseText("Number"),
							}),
							f({
								uuid: HIDDEN_ID,
								kind: "hidden",
								id: "created_case_id",
								default_value: "uuid()",
							}),
							f({
								uuid: MULTI,
								kind: "multi_select",
								id: "choices",
								label: proseText("Choices"),
								options: [
									{ value: "a", label: "A" },
									{ value: "b", label: "B" },
								],
							}),
							f({
								uuid: REPEAT_A,
								kind: "repeat",
								id: "rows_a",
								label: proseText("Rows A"),
								repeat_mode: "user_controlled",
								children: [
									f({
										uuid: REPEAT_A_TEXT,
										kind: "text",
										id: "row_a_text",
										label: proseText("Row A text"),
									}),
								],
							}),
							f({
								uuid: REPEAT_B,
								kind: "repeat",
								id: "rows_b",
								label: proseText("Rows B"),
								repeat_mode: "user_controlled",
								children: [
									f({
										uuid: REPEAT_B_TEXT,
										kind: "text",
										id: "row_b_text",
										label: proseText("Row B text"),
									}),
								],
							}),
						],
					},
				],
			},
		],
	});

	// Retype-order examples retain source properties; separate tests below use
	// lead/client to exercise intentionally nonportable catalog transitions.
	const patient = doc.caseTypes?.find((entry) => entry.name === "patient");
	const visit = doc.caseTypes?.find((entry) => entry.name === "visit");
	const client = doc.caseTypes?.find((entry) => entry.name === "client");
	if (patient === undefined || visit === undefined || client === undefined)
		throw new Error("Missing fixture case catalog");
	visit.properties = [...patient.properties, ...visit.properties];
	client.properties = [...visit.properties, ...client.properties];
	const moduleUuid = doc.moduleOrder[0];
	expectAdmittedDoc(doc);
	return { doc, moduleUuid, formUuid: doc.formOrder[moduleUuid][0] };
}

function nestedRepeatFixture(): Fixture {
	const doc = buildDoc({
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					columns: [
						plainColumn(testUuid("case-ops-column"), "case_name", "Name"),
					],
					searchInputs: [],
				},
				forms: [
					{
						name: "Edit",
						type: "followup",
						fields: [
							f({
								uuid: TEXT,
								kind: "text",
								id: "root",
								label: proseText("Root"),
							}),
							f({
								uuid: REPEAT_A,
								kind: "repeat",
								id: "outer",
								label: proseText("Outer"),
								children: [
									f({
										uuid: REPEAT_A_TEXT,
										kind: "text",
										id: "outer_text",
										label: proseText("Outer text"),
									}),
									f({
										uuid: REPEAT_B,
										kind: "repeat",
										id: "inner",
										label: proseText("Inner"),
										children: [
											f({
												uuid: REPEAT_B_TEXT,
												kind: "text",
												id: "inner_text",
												label: proseText("Inner text"),
											}),
											f({
												uuid: REPEAT_CHILD,
												kind: "repeat",
												id: "child",
												label: proseText("Child"),
												children: [
													f({
														uuid: REPEAT_CHILD_TEXT,
														kind: "text",
														id: "child_text",
														label: proseText("Child text"),
													}),
												],
											}),
										],
									}),
									f({
										uuid: REPEAT_SIBLING,
										kind: "repeat",
										id: "sibling",
										label: proseText("Sibling"),
										children: [
											f({
												uuid: REPEAT_SIBLING_TEXT,
												kind: "text",
												id: "sibling_text",
												label: proseText("Sibling text"),
											}),
										],
									}),
								],
							}),
						],
					},
				],
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	expectAdmittedDoc(doc);
	return { doc, moduleUuid, formUuid: doc.formOrder[moduleUuid][0] };
}

function create(
	patch: Partial<TargetedCaseOperation> = {},
): TargetedCaseOperation {
	return {
		uuid: CREATE,
		id: "create_visit",
		action: "create",
		caseType: "visit",
		target: { kind: "new" },
		name: term(literal("Visit")),
		...patch,
	};
}

function update(
	patch: Partial<TargetedCaseOperation> = {},
): TargetedCaseOperation {
	return {
		uuid: SECOND,
		id: "update_patient",
		action: "update",
		caseType: "patient",
		target: { kind: "session" },
		...patch,
	};
}

function errorsFor(
	operations: readonly CaseOperation[],
	formType: "followup" | "registration" | "close" = "followup",
): ReturnType<typeof validateCandidate> {
	const built = fixture(formType);
	built.doc.forms[built.formUuid].caseOperations = [
		...ownArms(built.doc.forms[built.formUuid]),
		...operations,
	];
	return validateCandidate(built.doc);
}

function codesFor(
	operations: readonly CaseOperation[],
	formType: "followup" | "registration" | "close" = "followup",
): ValidationErrorCode[] {
	return errorsFor(operations, formType).map((error) => error.code);
}

function expectCode(
	code: ValidationErrorCode,
	operations: readonly CaseOperation[],
	formType: "followup" | "registration" | "close" = "followup",
): void {
	expect(codesFor(operations, formType)).toContain(code);
}

/** Renames the field and saves its answer to `caseType`'s `property`, as
 * the builder's "Saves to" plans it, in place on the fixture. */
function mapFieldToCaseType(
	doc: BlueprintDoc,
	fieldUuid: Uuid,
	id: string,
	caseType: string,
	property: string = id,
): void {
	doc.fields[fieldUuid].id = id;
	const plan = planFieldCaseWrite({ ...doc }, fieldUuid, {
		caseType,
		property,
	});
	if (!plan.ok) throw new Error(plan.message);
	const next = FIXTURE_IMMER.produce(doc, (draft) => {
		applyMutations(draft, [...plan.mutations]);
	});
	doc.forms = next.forms;
	doc.fields = next.fields;
	doc.caseTypes = next.caseTypes;
}

/** Reduces fixture edits without freezing: the tests edit fixtures in place. */
const FIXTURE_IMMER = new Immer({ autoFreeze: false });

describe("case-operation on-device portability", () => {
	// These tests exercise the complete admission rule, including its emitter
	// dry run. Native execution belongs to the Core/HQ operation corpus.

	it.each(["fuzzy", "phonetic", "fuzzy-date"] as const)(
		"rejects the %s match mode a device cannot evaluate",
		(mode) => {
			expectCode("CASE_OPERATION_EXPRESSION_TYPE", [
				update({
					condition: match(
						prop("patient", mode === "fuzzy-date" ? "visited_on" : "nickname"),
						mode === "fuzzy-date" ? "2026-09-06" : "ali",
						mode,
					),
				}),
			]);
		},
	);

	it("rejects an unevaluable match mode nested in a count's where", () => {
		// `count` reaches the same emitter through the on-device expression
		// emitter's own relation arm, so the finding must survive nesting
		// inside a value slot rather than only at a condition's root.
		expectCode("CASE_OPERATION_EXPRESSION_TYPE", [
			update({
				writes: [
					{
						property: "nickname",
						value: concat(
							term(literal("n=")),
							count(
								subcasePath("parent", "visit"),
								match(prop("visit", "source_id"), "ali", "fuzzy"),
							),
						),
					},
				],
			}),
		]);
	});

	it("keeps the blank check, which is the portable answer", () => {
		expect(
			codesFor([
				update({ condition: isBlank(term(prop("patient", "nickname"))) }),
			]),
		).toEqual([]);
	});

	it("keeps starts-with, the one mode CommCare Core registers", () => {
		expect(
			codesFor([
				update({
					condition: match(prop("patient", "nickname"), "ali", "starts-with"),
				}),
			]),
		).toEqual([]);
	});
});

describe("case-operation activation and identity", () => {
	it("rejects duplicate UUIDs, duplicate ids, and unsafe wire ids", () => {
		expectCode("CASE_OPERATION_DUPLICATE_UUID", [
			create(),
			update({ uuid: CREATE }),
		]);
		expectCode("CASE_OPERATION_DUPLICATE_ID", [
			create(),
			update({ id: "create_visit" }),
		]);
		expectCode("CASE_OPERATION_INVALID_ID", [update({ id: "1bad" })]);
	});

	it("judges an id or link identifier that starts with __nova_ as any other leading underscore", () => {
		expect(codesFor([update({ id: "__nova_update" })])).toEqual(
			codesFor([update({ id: "_update" })]),
		);
		expect(codesFor([update({ id: "__nova_update" })])).toEqual([]);
		const linked = (identifier: string) =>
			update({
				links: [
					{
						identifier,
						targetType: "visit",
						target: null,
						relationship: "child",
					},
				],
			});
		expect(codesFor([linked("__nova_link")])).toEqual(
			codesFor([linked("_link")]),
		);
	});

	it("refuses an operation id and a link identifier HQ's form builder can't keep, offering a free name", () => {
		const linked = (identifier: string) =>
			update({
				links: [
					{
						identifier,
						targetType: "visit",
						target: null,
						relationship: "child",
					},
				],
			});
		const [idFinding] = errorsFor([update({ id: "instance" })]).filter(
			(candidate) => candidate.code === "CASE_OPERATION_INVALID_ID",
		);
		expect(idFinding?.details).toMatchObject({
			problem: "stops_form_builder",
			suggestedId: "q_instance",
		});
		expect(idFinding?.message).toContain(
			`"instance" is a name CommCare HQ's form builder can't open a form with. "q_instance" is free here.`,
		);
		for (const [identifier, problem] of [
			["bind", "stops_form_builder"],
			["parsererror", "stops_form_builder"],
			["close", "reads_as_case_action"],
			["create", "reads_as_case_action"],
		]) {
			const [finding] = errorsFor([linked(identifier)]).filter(
				(candidate) => candidate.code === "CASE_OPERATION_LINK_INVALID",
			);
			expect(finding?.details).toMatchObject({
				linkIdentifier: identifier,
				problem,
				suggestedId: `q_${identifier}`,
			});
		}
		// Underscored and differently cased neighbors stay admitted, and an
		// operation may be named close: its wrapper sits above the block's case.
		expect(codesFor([update({ id: "_close" })])).toEqual([]);
		expect(codesFor([update({ id: "close" })])).toEqual([]);
		expect(codesFor([update({ id: "_instance" })])).toEqual([]);
		expect(codesFor([linked("_parent")])).toEqual(codesFor([linked("parent")]));
		expect(codesFor([linked("_instance")])).toEqual(
			codesFor([linked("parent")]),
		);
		expect(codesFor([linked("Close")])).toEqual(codesFor([linked("parent")]));
	});

	it("keeps hyphens in link identifiers and preserves the separate operation and property rules", () => {
		expect(codesFor([update({ id: "_update_patient2" })])).toEqual([]);
		for (const id of ["update-patient", "update.patient"]) {
			const error = errorsFor([update({ id })]).find(
				(candidate) => candidate.code === "CASE_OPERATION_INVALID_ID",
			);
			expect(error?.message).toContain(
				CASE_OPERATION_IDENTIFIER_FORMAT_MESSAGE,
			);
		}
		for (const property of ["not.wire.safe", "-not-wire-safe"]) {
			const error = errorsFor([
				update({
					writes: [{ property, value: term(literal("not emitted as a node")) }],
				}),
			]).find(
				(candidate) => candidate.code === "CASE_OPERATION_UNKNOWN_PROPERTY",
			);
			expect(error?.message).toContain(CASE_OPERATION_PROPERTY_FORMAT_MESSAGE);
		}
		const updateWithLink = (identifier: string) =>
			update({
				links: [
					{
						identifier,
						targetType: "visit",
						target: null,
						relationship: "child",
					},
				],
			});
		expect(codesFor([updateWithLink("parent-link")])).toEqual([]);
		const error = errorsFor([updateWithLink("parent.link")]).find(
			(candidate) => candidate.code === "CASE_OPERATION_LINK_INVALID",
		);
		expect(error?.message).toContain("needs a Case Management action");
	});

	it("keeps repeated operations on an explicit in-form repeat", () => {
		expectCode("CASE_OPERATION_REPEAT_INVALID", [
			update({ forEach: { repeat: TEXT } }),
		]);
		expectCode("CASE_OPERATION_REPEAT_INVALID", [
			update({ forEach: { repeat: THIRD } }),
		]);
	});

	it("rejects authored order that the repeat-shaped wire tree cannot preserve", () => {
		expect(
			codesFor([
				update({
					uuid: THIRD,
					id: "update_each_row",
					forEach: { repeat: REPEAT_A },
				}),
				update(),
			]),
		).toContain("CASE_OPERATION_EXECUTION_ORDER");

		expect(
			codesFor([
				update({
					uuid: THIRD,
					id: "update_rows_b",
					forEach: { repeat: REPEAT_B },
				}),
				update({ forEach: { repeat: REPEAT_A } }),
			]),
		).toContain("CASE_OPERATION_EXECUTION_ORDER");
	});

	it("admits keyed creates and updates in the actual order of their scopes", () => {
		expect(
			codesFor([update(), create({ target: { kind: "new", idFrom: TEXT } })]),
		).toEqual([]);

		expect(
			codesFor([
				create({
					forEach: { repeat: REPEAT_A },
					target: { kind: "new", idFrom: REPEAT_A_TEXT },
				}),
				update({
					caseType: "visit",
					target: { kind: "op", opUuid: CREATE },
					forEach: { repeat: REPEAT_A },
				}),
			]),
		).toEqual([]);

		// Another row's raw key can equal the prefixed id of this row.
		expect(
			codesFor([
				create({
					forEach: { repeat: REPEAT_A },
					target: { kind: "new", idFrom: REPEAT_A_TEXT },
				}),
				update({
					caseType: "visit",
					target: {
						kind: "expression",
						expr: term(formField(REPEAT_A_TEXT)),
					},
					forEach: { repeat: REPEAT_A },
				}),
			]),
		).toEqual([]);
	});
});

describe("distinct targets of keyed creates", () => {
	it("keeps overlapping effects in separate branches of a shared text answer", () => {
		const rootChoice = eq(formField(TEXT), literal("new"));
		const alsoCreate = eq(literal("register"), formField(TEXT));
		const createCase = create({
			condition: or(rootChoice, alsoCreate),
			target: { kind: "new", expr: term(literal("shared-record")) },
		});
		const renameCase = update({
			caseType: createCase.caseType,
			condition: eq(formField(TEXT), literal("edit")),
			target: { kind: "expression", expr: term(literal("shared-record")) },
			rename: term(literal("Changed name")),
		});
		expect(codesFor([renameCase, createCase])).toEqual([]);
		expect(
			codesFor([{ ...renameCase, condition: alsoCreate }, createCase]),
		).toEqual([]);
		// Different conditions on a repeated answer can both run for one form.
		const sameRepeat = { repeat: REPEAT_A };
		expect(
			codesFor([
				{
					...renameCase,
					forEach: sameRepeat,
					condition: eq(formField(REPEAT_A_TEXT), literal("edit")),
				},
				{
					...createCase,
					forEach: sameRepeat,
					condition: eq(formField(REPEAT_A_TEXT), literal("register")),
				},
			]),
		).toEqual([]);
	});

	it("keeps mutually exclusive equality, inequality and compound root guards", () => {
		const otherMode = neq(formField(TEXT), literal("new"));
		const createCase = create({
			condition: not(otherMode),
			target: { kind: "new", expr: term(literal("shared-record")) },
		});
		const renameCase = update({
			caseType: createCase.caseType,
			condition: otherMode,
			target: { kind: "expression", expr: term(literal("shared-record")) },
			rename: term(literal("Changed name")),
		});
		expect(codesFor([renameCase, createCase])).toEqual([]);
		expect(
			codesFor([
				{
					...renameCase,
					condition: or(otherMode, eq(formField(TEXT), literal("new"))),
				},
				createCase,
			]),
		).toEqual([]);
	});

	it("keeps a later keyed create after an update of a disjoint literal or its own root key", () => {
		for (const expr of [
			term(literal("existing-visit")),
			term(formField(TEXT)),
		]) {
			expect(
				codesFor([
					update({ caseType: "visit", target: { kind: "expression", expr } }),
					create({ target: { kind: "new", idFrom: TEXT } }),
				]),
			).toEqual([]);
		}
	});

	it("keeps otherwise overlapping repeat effects on separate identities", () => {
		expect(
			codesFor([
				create({
					forEach: { repeat: REPEAT_A },
					target: { kind: "new", idFrom: REPEAT_A_TEXT },
				}),
				update({
					caseType: "visit",
					target: { kind: "expression", expr: term(literal("existing-visit")) },
					forEach: { repeat: REPEAT_A },
				}),
			]),
		).toEqual([]);
	});

	it("keeps a root close and overlapping writes before a same-type keyed repeat", () => {
		const close = update({
			action: "close",
			caseType: "visit",
			target: { kind: "expression", expr: term(formField(TEXT)) },
			placement: { kind: "save-to-case", path: ["nova_operations", "shut"] },
		});
		const repeated = create({
			forEach: { repeat: REPEAT_A },
			target: { kind: "new", idFrom: REPEAT_A_TEXT },
			placement: {
				kind: "save-to-case",
				repeat: REPEAT_A,
				path: ["nova_operations", "create_visit"],
			},
		});
		expect(codesFor([close, repeated])).toEqual([]);
		const sameProperty = {
			property: "source_id",
			value: term(literal("one value")),
		};
		expect(
			codesFor([
				{ ...close, writes: [sameProperty] },
				{
					...repeated,
					writes: [{ ...sameProperty, value: term(literal("another value")) }],
				},
			]),
		).toEqual([]);
	});

	it("holds an update of a disjoint property on the same existing keyed case", () => {
		const keyed = create({ target: { kind: "new", idFrom: TEXT } });
		const { doc, formUuid } = fixture();
		const prefix = authoredCaseIdPrefix({
			appId: doc.appId,
			formUuid,
			operationUuid: keyed.uuid,
			caseType: keyed.caseType,
		});
		const caseId = `${prefix}the same answer`;
		const previous = update({
			caseType: "visit",
			target: {
				kind: "expression",
				expr: term(literal(caseId)),
			},
			writes: [
				{ property: "source_id", value: term(literal("before create")) },
			],
		});
		expect(codesFor([previous, keyed])).toEqual([]);
		expect(
			codesFor([
				previous,
				{
					...keyed,
					writes: [{ property: "source_id", value: term(literal("create")) }],
				},
			]),
		).toEqual([]);
		expect(
			codesFor([
				{ ...previous, rename: term(literal("before create")) },
				keyed,
			]),
		).toEqual([]);
	});

	it("admits sibling scopes and nested effects interleaved across outer repeat rows", () => {
		const siblingScopes = fixture();
		siblingScopes.doc.forms[siblingScopes.formUuid].caseOperations = [
			...ownArms(siblingScopes.doc.forms[siblingScopes.formUuid]),
			create({
				forEach: { repeat: REPEAT_A },
				target: { kind: "new", idFrom: REPEAT_A_TEXT },
			}),
			update({
				caseType: "visit",
				target: {
					kind: "expression",
					expr: term(literal("nova-case-v1:possible-existing-id")),
				},
				forEach: { repeat: REPEAT_B },
			}),
		];
		expect(
			validateCandidate(siblingScopes.doc).map((error) => error.code),
		).toEqual([]);

		// Nested scopes share the outer repeat's runtime iteration. The inner
		// create and outer update therefore interleave again on the next outer
		// row even though their definition-level scope order is representable.
		const nestedScopes = fixture();
		nestedScopes.doc.fieldOrder[nestedScopes.formUuid] = (
			nestedScopes.doc.fieldOrder[nestedScopes.formUuid] ?? []
		).filter((uuid) => uuid !== REPEAT_B);
		nestedScopes.doc.fieldOrder[REPEAT_A] = [
			...(nestedScopes.doc.fieldOrder[REPEAT_A] ?? []),
			REPEAT_B,
		];
		nestedScopes.doc.forms[nestedScopes.formUuid].caseOperations = [
			...ownArms(nestedScopes.doc.forms[nestedScopes.formUuid]),
			create({
				forEach: { repeat: REPEAT_B },
				target: { kind: "new", idFrom: REPEAT_B_TEXT },
			}),
			update({
				caseType: "visit",
				target: {
					kind: "expression",
					expr: term(literal("nova-case-v1:possible-existing-id")),
				},
				forEach: { repeat: REPEAT_A },
			}),
		];
		expect(
			validateCandidate(nestedScopes.doc).map((error) => error.code),
		).toEqual([]);
	});
});

describe("case-operation action, catalog, and reserved vocabulary", () => {
	it("rejects unknown and platform-owned case types", () => {
		expectCode("CASE_OPERATION_UNKNOWN_CASE_TYPE", [
			update({ caseType: "missing" }),
		]);
		for (const caseType of [
			"commcare-user",
			"commcare-case-claim",
			"user-owner-mapping-case",
		]) {
			expectCode("CASE_OPERATION_RESERVED_CASE_TYPE", [
				update({
					caseType,
					target: { kind: "expression", expr: term(literal("case-id")) },
				}),
			]);
		}
	});

	it("applies the wire identifier grammar and length to every operation case type", () => {
		expectCode("CASE_OPERATION_INVALID_CASE_TYPE", [
			update({ caseType: "bad type" }),
		]);
		expectCode("CASE_OPERATION_INVALID_CASE_TYPE", [
			update({ caseType: `p${"x".repeat(255)}` }),
		]);
		expectCode("CASE_OPERATION_INVALID_CASE_TYPE", [
			update({ retype: "bad type" }),
		]);
		expectCode("CASE_OPERATION_INVALID_CASE_TYPE", [
			update({
				links: [
					{
						identifier: "related",
						targetType: "bad type",
						target: null,
						relationship: "child",
					},
				],
			}),
		]);
	});

	it("rejects undeclared, duplicate, malformed, and reserved metadata writes", () => {
		expectCode("CASE_OPERATION_UNKNOWN_PROPERTY", [
			update({ writes: [{ property: "missing", value: term(literal("x")) }] }),
		]);
		expectCode("CASE_WRITE_DUPLICATE_PROPERTY", [
			update({
				writes: [
					{ property: "nickname", value: term(literal("a")) },
					{ property: "nickname", value: term(literal("b")) },
				],
			}),
		]);
		expectCode("CASE_OPERATION_UNKNOWN_PROPERTY", [
			update({
				writes: [{ property: "not-wire-safe", value: term(literal("x")) }],
			}),
		]);
		for (const property of [
			"case_id",
			"case_name",
			"case_type",
			"owner_id",
			"date_modified",
		]) {
			expectCode("CASE_OPERATION_RESERVED_PROPERTY", [
				update({ writes: [{ property, value: term(literal("x")) }] }),
			]);
		}
	});

	it("allows writing an opening day with a date value", () => {
		const writeOpeningDay = (value: Expression) =>
			update({ writes: [{ property: "date_opened", value }] });
		expectCode("CASE_OPERATION_EXPRESSION_TYPE", [
			writeOpeningDay(term(literal("x"))),
		]);
		expect(
			codesFor([writeOpeningDay(dateCoerce(term(literal("2026-12-07"))))]),
		).toEqual([]);
	});

	it("admits external_id through the generic write slot without a catalog declaration", () => {
		const built = fixture();
		built.doc.forms[built.formUuid].caseOperations = [
			...ownArms(built.doc.forms[built.formUuid]),
			update({
				writes: [
					{
						property: "external_id",
						value: term(literal("patient-123")),
					},
				],
			}),
		];
		const codes = validateCandidate(built.doc).map((error) => error.code);
		expect(codes).toEqual([]);
	});

	it("admits location_id through the generic write slot without a catalog declaration", () => {
		// HQ's server keeps the key as the case's location column
		// (`update_strategy.py::_apply_update_action`), which the case store
		// holds as it holds the external id.
		const built = fixture();
		built.doc.forms[built.formUuid].caseOperations = [
			...ownArms(built.doc.forms[built.formUuid]),
			update({
				writes: [
					{ property: "location_id", value: term(literal("district-7")) },
				],
			}),
		];
		expect(validateCandidate(built.doc).map((error) => error.code)).toEqual([]);
	});

	it("admits case type changes with or without a new write, preserving older values", () => {
		for (const writes of [
			undefined,
			[{ property: "enrolled", value: term(literal("yes")) }],
			[
				{
					property: "enrolled",
					value: term(literal("yes")),
					condition: { kind: "match-all" as const },
				},
			],
		]) {
			expect(
				codesFor([
					update({
						caseType: "lead",
						target: { kind: "expression", expr: term(literal("lead-id")) },
						retype: "client",
						writes,
					}),
				]),
			).toEqual([]);
		}
		expect(
			codesFor([
				update({
					caseType: "lead",
					target: { kind: "expression", expr: term(literal("lead-id")) },
					retype: "lead_copy",
				}),
			]),
		).toEqual([]);
	});

	it("uses directional storage assignment for operation values", () => {
		for (const operation of [
			update({
				writes: [{ property: "tags", value: term(literal("one")) }],
			}),
			update({
				writes: [{ property: "score", value: term(literal(1.5)) }],
			}),
			update({
				writes: [{ property: "nickname", value: term(literal(null)) }],
			}),
			update({
				writes: [
					{
						property: "score",
						value: ifExpr(
							eq(formField(TEXT), literal("whole")),
							term(literal(1)),
							term(literal(1.5)),
						),
					},
				],
			}),
			update({
				writes: [
					{
						property: "tags",
						value: ifExpr(
							eq(formField(TEXT), literal("copy")),
							term(prop("patient", "tags")),
							term(literal("one")),
						),
					},
				],
			}),
			update({ owner: term(prop("patient", "tags")) }),
			update({ owner: concat(term(prop("patient", "tags"))) }),
			update({ owner: double(term(literal(true))) }),
			update({
				target: {
					kind: "expression",
					expr: term(prop("patient", "tags")),
				},
			}),
		]) {
			expectCode("CASE_OPERATION_EXPRESSION_TYPE", [operation]);
		}

		// An integer is a total subset of Nova's decimal JSON number shape.
		expect(
			codesFor([
				update({
					writes: [{ property: "weight", value: term(literal(1)) }],
				}),
			]),
		).toEqual([]);
		// Multi-select keeps its array representation end to end; the SQL
		// binding regression lives beside compileExpression's harness test.
		expect(
			codesFor([
				update({
					writes: [{ property: "tags", value: term(formField(MULTI)) }],
				}),
			]),
		).toEqual([]);
	});
});

describe("case-operation target and dependency safety", () => {
	it("loads the session case for a follow-up form in a mixed forms-first module", () => {
		const built = fixture("followup");
		const registrationUuid = testUuid("abababab-abab-4bab-8bab-abababababab");

		const registration = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Registration",
					caseType: "patient",
					forms: [
						{
							uuid: registrationUuid,
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "patient_name",
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
							],
						},
					],
				},
			],
		});
		built.doc.forms[registrationUuid] = registration.forms[registrationUuid];
		built.doc.fieldOrder[registrationUuid] =
			registration.fieldOrder[registrationUuid];
		Object.assign(built.doc.fields, registration.fields);
		Object.assign(built.doc.fieldParent, registration.fieldParent);

		built.doc.formOrder[built.moduleUuid] = [registrationUuid, built.formUuid];
		built.doc.forms[built.formUuid].caseOperations = [
			...ownArms(built.doc.forms[built.formUuid]),
			update({
				condition: eq(
					term(prop("patient", "nickname")),
					term(literal("ready")),
				),
			}),
		];

		expect(validateCandidate(built.doc).map((error) => error.code)).toEqual([]);
	});

	it("requires session targets to exist and match the module type", () => {
		expectCode(
			"CASE_OPERATION_SESSION_UNAVAILABLE",
			[update()],
			"registration",
		);
		expectCode("CASE_OPERATION_TARGET_TYPE_MISMATCH", [
			update({ caseType: "visit" }),
		]);
	});

	it("requires a loaded case for relationship expressions even without a property filter", () => {
		expectCode(
			"CASE_OPERATION_SESSION_UNAVAILABLE",
			[
				update({
					target: {
						kind: "expression",
						expr: term(literal("patient-id")),
					},
					condition: exists(subcasePath("parent", "visit")),
				}),
			],
			"registration",
		);
	});

	it("requires a loaded case for an owner-to-place reverse hop", () => {
		expectCode(
			"CASE_OPERATION_SESSION_UNAVAILABLE",
			[
				update({
					owner: term(
						ownerLocationAtLevel(
							testUuid("owner-destination-level"),
							"patient",
						),
					),
				}),
			],
			"registration",
		);
	});

	it("requires op/id-of references to name an earlier create of the expected type", () => {
		expectCode("CASE_OPERATION_REFERENCE_ORDER", [
			update({ target: { kind: "op", opUuid: CREATE } }),
			create(),
		]);
		expectCode("CASE_OPERATION_REFERENCE_ORDER", [
			update({ owner: idOf(CREATE) }),
			create(),
		]);
		expectCode("CASE_OPERATION_TARGET_TYPE_MISMATCH", [
			create(),
			update({ target: { kind: "op", opUuid: CREATE } }),
		]);
		expectCode("CASE_OPERATION_TARGET_INVALID", [
			create(),
			update({
				caseType: "visit",
				target: { kind: "expression", expr: idOf(CREATE) },
			}),
		]);
		expectCode("CASE_OPERATION_TARGET_INVALID", [
			create(),
			update({
				caseType: "visit",
				target: { kind: "expression", expr: concat(idOf(CREATE)) },
			}),
		]);
		expectCode("CASE_OPERATION_TARGET_INVALID", [
			create(),
			update({
				links: [
					{
						identifier: "created_visit",
						targetType: "visit",
						target: {
							kind: "expression",
							expr: concat(idOf(CREATE)),
						},
						relationship: "extension",
					},
				],
			}),
		]);
		const rawKeyIsNotCreatedId = codesFor([
			create({ target: { kind: "new", idFrom: TEXT } }),
			update({
				target: { kind: "expression", expr: term(formField(TEXT)) },
			}),
		]);
		expect(rawKeyIsNotCreatedId).toEqual([]);
	});

	it("rejects blank calculated case ids for operation and link targets", () => {
		expectCode("CASE_OPERATION_TARGET_INVALID", [
			update({
				target: { kind: "expression", expr: term(literal(" \t\r\n")) },
			}),
		]);
		expectCode("CASE_OPERATION_TARGET_INVALID", [
			update({
				links: [
					{
						identifier: "parent",
						targetType: "patient",
						target: {
							kind: "expression",
							expr: term(literal("\v\f")),
						},
						relationship: "child",
					},
				],
			}),
		]);
		expect(
			codesFor([
				update({
					target: {
						kind: "expression",
						expr: term(literal(` ${"x".repeat(300)} `)),
					},
				}),
			]),
		).toEqual([]);
	});

	it("tracks retypes across later operations on the same known target", () => {
		const transitionedCreate: CaseOperation[] = [
			create(),
			update({
				caseType: "visit",
				target: { kind: "op", opUuid: CREATE },
				retype: "client",
				writes: [{ property: "enrolled", value: term(literal("yes")) }],
			}),
			update({
				uuid: THIRD,
				id: "update_client",
				caseType: "client",
				target: { kind: "op", opUuid: CREATE },
			}),
		];
		expect(codesFor(transitionedCreate)).toEqual([]);
		expectCode("CASE_OPERATION_TARGET_TYPE_MISMATCH", [
			...transitionedCreate.slice(0, -1),
			update({
				uuid: THIRD,
				id: "stale_visit_update",
				caseType: "visit",
				target: { kind: "op", opUuid: CREATE },
			}),
		]);

		expect(
			codesFor([
				update({ retype: "visit" }),
				update({
					uuid: THIRD,
					id: "update_retyped_session_case",
					caseType: "visit",
				}),
			]),
		).toEqual([]);

		expect(
			codesFor([
				update({
					retype: "visit",
					condition: { kind: "match-all" },
				}),
				update({
					uuid: THIRD,
					id: "update_conditionally_retyped_case",
					caseType: "visit",
				}),
			]),
		).toEqual([]);
	});

	it("rejects runtime target aliases that could bypass rolling retype state", () => {
		const errors = errorsFor([
			update({ retype: "visit" }),
			update({
				uuid: THIRD,
				id: "stale_snapshot_alias",
				target: { kind: "expression", expr: term(prop("patient", "case_id")) },
			}),
		]);
		expect(errors.map((error) => error.code)).toContain(
			"CASE_OPERATION_TARGET_TYPE_MISMATCH",
		);
		expect(
			errors.find(
				(error) => error.code === "CASE_OPERATION_TARGET_TYPE_MISMATCH",
			)?.message,
		).toContain("same concrete case");

		// Distinct literals are one of the few dynamic identities Nova can prove
		// cannot alias, so unrelated work remains representable after a retype.
		expect(
			codesFor([
				update({
					target: {
						kind: "expression",
						expr: term(literal("patient-a")),
					},
					retype: "visit",
				}),
				update({
					uuid: THIRD,
					id: "different_patient",
					target: {
						kind: "expression",
						expr: term(literal("patient-b")),
					},
				}),
			]),
		).toEqual([]);

		expectCode("CASE_OPERATION_TARGET_TYPE_MISMATCH", [
			update({ retype: "visit" }),
			update({
				uuid: THIRD,
				id: "link_stale_snapshot_alias",
				caseType: "visit",
				links: [
					{
						identifier: "patient_alias",
						targetType: "patient",
						target: {
							kind: "expression",
							expr: term(prop("patient", "case_id")),
						},
						relationship: "child",
					},
				],
			}),
		]);
	});

	it("keeps selected-ID writes and checks typed subcase links after retype", () => {
		const primaryWrite = fixture();
		mapFieldToCaseType(primaryWrite.doc, TEXT, "nickname", "patient");
		primaryWrite.doc.forms[primaryWrite.formUuid].caseOperations = [
			...ownArms(primaryWrite.doc.forms[primaryWrite.formUuid]),
			update({ retype: "visit" }),
		];
		expect(validateCandidate(primaryWrite.doc)).toEqual([]);

		const primaryName = fixture();
		mapFieldToCaseType(
			primaryName.doc,
			TEXT,
			"friendly_name",
			"patient",
			"case_name",
		);
		primaryName.doc.forms[primaryName.formUuid].caseOperations = [
			...ownArms(primaryName.doc.forms[primaryName.formUuid]),
			update({ retype: "visit" }),
		];
		expect(
			formCaseWriteViews({ ...primaryName.doc }, primaryName.formUuid).get(
				TEXT,
			),
		).toEqual([
			expect.objectContaining({
				slot: "name",
				caseType: "patient",
				property: "case_name",
			}),
		]);
		expect(
			validateCandidate(primaryName.doc).map((error) => error.code),
		).not.toContain("CASE_OPERATION_TARGET_TYPE_MISMATCH");

		const runtimeAlias = fixture();
		mapFieldToCaseType(runtimeAlias.doc, TEXT, "nickname", "patient");
		runtimeAlias.doc.forms[runtimeAlias.formUuid].caseOperations = [
			...ownArms(runtimeAlias.doc.forms[runtimeAlias.formUuid]),
			update({
				target: {
					kind: "expression",
					expr: term(prop("patient", "case_id")),
				},
				retype: "visit",
			}),
		];
		expect(
			validateCandidate(runtimeAlias.doc).map((error) => error.code),
		).not.toContain("CASE_OPERATION_TARGET_TYPE_MISMATCH");

		const childCase = fixture();
		mapFieldToCaseType(childCase.doc, TEXT, "case_name", "visit");
		// The child's create links to this form's case after the retype.
		const childOperations =
			childCase.doc.forms[childCase.formUuid].caseOperations ?? [];
		childCase.doc.forms[childCase.formUuid].caseOperations = [
			...ownArms(childCase.doc.forms[childCase.formUuid]),
			update({ retype: "visit" }),
			...childOperations.filter((operation) => operation.action !== "own"),
		];
		expect(
			validateCandidate(childCase.doc).map((error) => error.code),
		).toContain("CASE_OPERATION_TARGET_TYPE_MISMATCH");
	});

	it("keeps conditional retype branches visible to the final ordinary update", () => {
		const built = fixture();
		mapFieldToCaseType(built.doc, TEXT, "nickname", "patient");
		built.doc.forms[built.formUuid].caseOperations = [
			...ownArms(built.doc.forms[built.formUuid]),
			update({
				retype: "visit",
				condition: eq(formField(TEXT), literal("transition")),
			}),
			update({
				uuid: THIRD,
				id: "restore_patient",
				caseType: "visit",
				retype: "patient",
				condition: eq(formField(NUMBER), literal(1)),
			}),
		];

		expect(
			validateCandidate(built.doc).map((error) => error.code),
		).not.toContain("CASE_OPERATION_TARGET_TYPE_MISMATCH");
	});

	it("keeps an ordinary close-only action type-agnostic", () => {
		expect(codesFor([update({ retype: "visit" })], "close")).toEqual([]);
	});

	it("sees a create guard's resulting type before a later block writes through the created ID", () => {
		expect(
			codesFor([
				create({
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "create_visit"],
						fixedRetypeGuardType: "client",
					},
				}),
				update({
					uuid: SECOND,
					id: "edit_new_client",
					caseType: "client",
					target: { kind: "op", opUuid: CREATE },
					writes: [{ property: "enrolled", value: term(literal("yes")) }],
				}),
				update({
					uuid: THIRD,
					id: "retype_selected_patient",
					retype: "visit",
				}),
			]),
		).toEqual([]);
	});

	it("validates repeated writes against a type set by the same block", () => {
		const updateCreated = update({
			caseType: "visit",
			target: { kind: "op", opUuid: CREATE },
			forEach: { repeat: REPEAT_A },
			retype: "client",
			writes: [{ property: "enrolled", value: term(literal("yes")) }],
		});
		expect(
			codesFor([create({ forEach: { repeat: REPEAT_A } }), updateCreated]),
		).toEqual([]);
		expect(codesFor([create(), updateCreated])).toEqual([]);

		expectCode("CASE_OPERATION_RETYPE_UNSAFE", [
			create({
				forEach: { repeat: REPEAT_A },
				target: { kind: "new", idFrom: REPEAT_A_TEXT },
			}),
			update({
				caseType: "visit",
				target: { kind: "op", opUuid: CREATE },
				forEach: { repeat: REPEAT_A },
				retype: "client",
				writes: [{ property: "enrolled", value: term(literal("yes")) }],
			}),
		]);
		const repeatedRetype = update({
			forEach: { repeat: REPEAT_A },
			retype: "visit",
			writes: [
				{ property: "source_id", value: term(formField(REPEAT_A_TEXT)) },
			],
		});
		expect(codesFor([repeatedRetype])).toEqual([]);
		const conditional = {
			...repeatedRetype,
			retypeCondition: eq(formField(REPEAT_A_TEXT), literal("retype")),
		};
		expect(codesFor([conditional])).toEqual([]);

		const { doc, formUuid } = fixture();
		const visitType = doc.caseTypes?.find((type) => type.name === "visit");
		if (!visitType) throw new Error("The fixture needs a visit case type.");
		visitType.properties.push({
			name: "score",
			label: proseText("Score"),
			data_type: "text",
		});
		doc.forms[formUuid].caseOperations = [
			...ownArms(doc.forms[formUuid]),
			{
				...conditional,
				writes: [{ property: "score", value: term(formField(REPEAT_A_TEXT)) }],
			},
		];
		expect(validateCandidate(doc).map((finding) => finding.code)).toContain(
			"FIELD_KIND_PROPERTY_TYPE_MISMATCH",
		);
	});

	it("checks the original case type of a deterministic ID even when an update relabels it", () => {
		const keyed = create({ target: { kind: "new", idFrom: TEXT } });
		const sameType = update({
			caseType: "visit",
			target: { kind: "op", opUuid: CREATE },
			retype: "visit",
		});
		expect(codesFor([keyed, sameType])).toEqual([]);
		expectCode("CASE_OPERATION_RETYPE_UNSAFE", [
			keyed,
			{ ...sameType, caseType: "client", retype: "client" },
		]);
	});

	it("keeps the false branch of a conditional guard on a keyed create", () => {
		const keyed = create({ target: { kind: "new", idFrom: TEXT } });
		const guarded = update({
			caseType: "visit",
			target: { kind: "op", opUuid: CREATE },
			retype: "client",
			retypeCondition: eq(formField(TEXT), literal("retype")),
		});
		expect(codesFor([keyed, guarded])).toEqual([]);
		const { doc, formUuid } = fixture();
		const destination = doc.caseTypes?.find((type) => type.name === "client");
		if (!destination) throw new Error("The fixture needs a client type.");
		destination.properties.push({
			name: "source_id",
			label: proseText("Source ID"),
		});
		const forEach = { repeat: REPEAT_A };
		doc.forms[formUuid].caseOperations = [
			...ownArms(doc.forms[formUuid]),
			{ ...keyed, forEach, target: { kind: "new", idFrom: REPEAT_A_TEXT } },
			{
				...guarded,
				forEach,
				retypeCondition: eq(formField(REPEAT_A_TEXT), literal("retype")),
				writes: [{ property: "source_id", value: term(literal("Kept")) }],
			},
		];
		expect(validateCandidate(doc)).toEqual([]);
		expectCode("CASE_OPERATION_RETYPE_UNSAFE", [
			keyed,
			{
				...guarded,
				placement: {
					kind: "save-to-case",
					path: ["guarded_change"],
					skippedRetypeGuardType: "client",
				},
			},
		]);
	});

	it("rejects ambiguous and cross-repeat create references", () => {
		expectCode("CASE_OPERATION_AMBIGUOUS_REFERENCE", [
			create({ forEach: { repeat: REPEAT_A } }),
			update({
				caseType: "visit",
				target: { kind: "op", opUuid: CREATE },
			}),
		]);
		expectCode("CASE_OPERATION_REPEAT_CORRELATION", [
			create({ forEach: { repeat: REPEAT_A } }),
			update({
				caseType: "visit",
				target: { kind: "op", opUuid: CREATE },
				forEach: { repeat: REPEAT_B },
			}),
		]);
	});

	it("refuses a filter step that reads every row of the change's own repeat", () => {
		// A change in each row of repeat A copies the name a root create gives,
		// read through a filter on the create's own name node. The filter's test
		// runs from that root node (Core's `XPathPathExpr::eval` places an
		// absolute or relative read against it), so a read of A's answer there
		// reads every row of A.
		const named = (spelling: "absolute" | "relative" | "current") =>
			update({
				forEach: { repeat: REPEAT_A },
				writes: [
					{
						property: "nickname",
						value: term({
							kind: "form-node",
							node: {
								kind: "form-case-effect",
								operation: CREATE,
								facet: { role: "case-name" },
							},
							spelling: "absolute",
							filters: [
								{
									step: {
										kind: "form-case-effect",
										operation: CREATE,
										facet: { role: "case-name" },
									},
									where: [
										eq(
											term({ kind: "field", uuid: REPEAT_A_TEXT, spelling }),
											literal("x"),
										),
									],
								},
							],
						}),
					},
				],
			});
		// The expression checker refuses the read once, with its own sentence,
		// on every editor; current() reads the change's own row.
		const findings = (spelling: "absolute" | "relative" | "current") =>
			errorsFor([create(), named(spelling)]).map((error) => [
				error.code,
				error.message,
			]);
		for (const spelling of ["absolute", "relative"] as const)
			expect(findings(spelling), spelling).toEqual([
				[
					"CASE_OPERATION_EXPRESSION_TYPE",
					'An expression in case operation "update_patient" is not valid here: This reads an answer from every entry of the repeat "rows_a" where it needs one value. You can count or join the entries, or read just one of them.',
				],
			]);
		expect(findings("current")).toEqual([]);
	});

	it("correlates authored create ids and repeated field reads exactly", () => {
		expect(
			codesFor([create({ target: { kind: "new", idFrom: HIDDEN_ID } })]),
		).toEqual([]);
		expect(
			codesFor([
				create({ target: { kind: "new", idFrom: HIDDEN_ID } }),
				create({
					uuid: SECOND,
					id: "create_distinct_namespaced_case",
					target: { kind: "new", idFrom: HIDDEN_ID },
				}),
			]),
		).toEqual([]);
		expect(
			codesFor([create({ target: { kind: "new", idFrom: NUMBER } })]),
		).toEqual([]);
		expect(
			codesFor([create({ target: { kind: "new", idFrom: MULTI } })]),
		).toEqual([]);
		expectCode("CASE_OPERATION_REPEAT_CORRELATION", [
			create({
				target: { kind: "new", idFrom: REPEAT_B_TEXT },
				forEach: { repeat: REPEAT_A },
			}),
		]);
		// Root Text can only key a repeated create with explicit same-case intent.
		expectCode("CASE_OPERATION_REPEAT_CORRELATION", [
			create({
				target: { kind: "new", idFrom: TEXT },
				forEach: { repeat: REPEAT_A },
			}),
		]);
		expect(
			codesFor([
				create({
					target: { kind: "new", idFrom: TEXT, shareKeyAcrossRows: true },
					forEach: { repeat: REPEAT_A },
				}),
			]),
		).toEqual([]);
		expect(
			codesFor([
				create({
					target: { kind: "new", idFrom: NUMBER, shareKeyAcrossRows: true },
					forEach: { repeat: REPEAT_A },
				}),
			]),
		).toEqual([]);
		expectCode("CASE_OPERATION_REPEAT_CORRELATION", [
			create({
				target: { kind: "new", idFrom: NUMBER, shareKeyAcrossRows: true },
			}),
		]);
		expectCode("CASE_OPERATION_AMBIGUOUS_REFERENCE", [
			update({ owner: term(formField(REPEAT_A_TEXT)) }),
		]);
		expectCode("CASE_OPERATION_REPEAT_CORRELATION", [
			update({
				owner: term(formField(REPEAT_B_TEXT)),
				forEach: { repeat: REPEAT_A },
			}),
		]);
	});

	it("reads a parent row in both lookup filters and direct case effects", () => {
		const built = nestedRepeatFixture();
		const repeatCodes = (
			fieldUuid: Uuid,
			mode: "repeated" | "singular" = "repeated",
		): ValidationErrorCode[] => {
			built.doc.forms[built.formUuid].caseOperations = [
				...ownArms(built.doc.forms[built.formUuid]),
				update({
					...(mode === "repeated" && {
						forEach: { repeat: REPEAT_B },
					}),
					owner: tableLookup(
						LOOKUP_TABLE,
						LOOKUP_COLUMN,
						eq(formField(fieldUuid), literal("eligible")),
					),
				}),
			];
			return validateCandidate(built.doc, LOOKUP_CONTEXT).map(
				(error) => error.code,
			);
		};

		for (const validField of [TEXT, REPEAT_A_TEXT, REPEAT_B_TEXT]) {
			const codes = repeatCodes(validField);
			expect(codes, validField).toEqual([]);
		}
		for (const invalidField of [REPEAT_CHILD_TEXT, REPEAT_SIBLING_TEXT]) {
			expect(repeatCodes(invalidField), invalidField).toContain(
				"CASE_OPERATION_REPEAT_CORRELATION",
			);
		}
		expect(repeatCodes(REPEAT_A_TEXT, "singular")).toContain(
			"CASE_OPERATION_AMBIGUOUS_REFERENCE",
		);

		const predicateCodes = (fieldUuid: Uuid): ValidationErrorCode[] => {
			built.doc.forms[built.formUuid].caseOperations = [
				...ownArms(built.doc.forms[built.formUuid]),
				update({
					forEach: { repeat: REPEAT_B },
					condition: eq(
						tableLookup(
							LOOKUP_TABLE,
							LOOKUP_COLUMN,
							eq(formField(fieldUuid), literal("eligible")),
						),
						literal("matched"),
					),
				}),
			];
			return validateCandidate(built.doc, LOOKUP_CONTEXT).map(
				(error) => error.code,
			);
		};
		expect(predicateCodes(REPEAT_A_TEXT)).toEqual([]);
		expect(predicateCodes(REPEAT_CHILD_TEXT)).toContain(
			"CASE_OPERATION_REPEAT_CORRELATION",
		);

		built.doc.forms[built.formUuid].caseOperations = [
			...ownArms(built.doc.forms[built.formUuid]),
			update({
				forEach: { repeat: REPEAT_B },
				owner: term(formField(REPEAT_A_TEXT)),
			}),
		];
		expect(
			validateCandidate(built.doc, LOOKUP_CONTEXT).map((error) => error.code),
		).toEqual([]);

		built.doc.forms[built.formUuid].caseOperations = [
			...ownArms(built.doc.forms[built.formUuid]),
			update({
				forEach: { repeat: REPEAT_B },
				condition: eq(formField(REPEAT_A_TEXT), literal("ordinary")),
			}),
		];
		expect(
			validateCandidate(built.doc, LOOKUP_CONTEXT).map((error) => error.code),
		).toEqual([]);
	});

	it("type-checks runtime targets and every value slot", () => {
		expectCode("CASE_OPERATION_EXPRESSION_TYPE", [
			update({ target: { kind: "expression", expr: term(literal(7)) } }),
		]);
		expectCode("CASE_OPERATION_EXPRESSION_TYPE", [
			update({
				writes: [{ property: "score", value: term(literal("seven")) }],
			}),
		]);
		expectCode("CASE_OPERATION_EXPRESSION_TYPE", [
			update({ owner: term(formField(NUMBER)) }),
		]);
	});

	it.each([
		{ declared: true, source: "literal", value: term(literal("pending")) },
		{ declared: false, source: "literal", value: term(literal("pending")) },
		{
			declared: true,
			source: "sum",
			value: arith("+", term(formField(NUMBER)), term(formField(TEXT))),
		},
	])(
		"assigns a $source alongside a choice writer (declared type: $declared)",
		({ declared, value }) => {
			const built = fixture();
			const caseType = built.doc.caseTypes?.find(
				(type) => type.name === "patient",
			);
			if (!caseType) throw new Error("Missing patient fixture");
			caseType.properties.push({
				name: "stage",
				label: proseText("Stage"),
				...(declared ? { data_type: "single_select" as const } : {}),
			});
			built.doc.fields[MULTI] = {
				uuid: MULTI,
				id: "stage",
				kind: "single_select",
				label: proseText("Stage"),
				optionsSource: {
					kind: "inline",
					options: [
						{
							uuid: testUuid("pending-option"),
							value: "pending",
							label: proseText("Pending"),
						},
						{
							uuid: testUuid("approved-option"),
							value: "approved",
							label: proseText("Approved"),
						},
					],
				},
			};
			mapFieldToCaseType(built.doc, MULTI, "stage", "patient");
			// The operation saves to the same property through a target Nova does
			// not prove is the form's own case, so the two writers stand apart.
			built.doc.forms[built.formUuid].caseOperations = [
				...(built.doc.forms[built.formUuid].caseOperations ?? []),
				update({
					target: {
						kind: "expression",
						expr: term(prop("patient", "case_id")),
					},
					writes: [{ property: "stage", value }],
				}),
			];
			expect(validateCandidate(built.doc)).toEqual([]);
			expect(
				effectiveCaseTypes({ ...built.doc })
					.find((type) => type.name === "patient")
					?.properties.find((property) => property.name === "stage")?.data_type,
			).toBe("single_select");
		},
	);

	it("uses destination storage types without hiding incompatible value branches", () => {
		const built = fixture();
		built.doc.forms[built.formUuid].caseOperations = [
			...ownArms(built.doc.forms[built.formUuid]),
			update({ writes: [{ property: "weight", value: term(literal(7)) }] }),
			update({
				uuid: THIRD,
				id: "weigh_again",
				writes: [{ property: "weight", value: term(literal(7.5)) }],
			}),
		];
		expect(validateCandidate(built.doc)).toEqual([]);
		built.doc.forms[built.formUuid].caseOperations = [
			...ownArms(built.doc.forms[built.formUuid]),
			update({
				writes: [
					{
						property: "score",
						value: ifExpr(
							eq(formField(TEXT), literal("yes")),
							term(literal(7)),
							term(literal(7.5)),
						),
					},
				],
			}),
		];
		expect(validateCandidate(built.doc).map((error) => error.code)).toContain(
			"CASE_OPERATION_EXPRESSION_TYPE",
		);
		built.doc.forms[built.formUuid].caseOperations = [
			...ownArms(built.doc.forms[built.formUuid]),
			update({
				writes: [
					{
						property: "nickname",
						value: ifExpr(
							eq(formField(TEXT), literal("yes")),
							term(literal("pending")),
							term(formField(MULTI)),
						),
					},
				],
			}),
		];
		expect(validateCandidate(built.doc)).toEqual([]);
	});

	it("retains a number and a timestamp as text when both writers use one property", () => {
		const built = fixture();
		built.doc.forms[built.formUuid].caseOperations = [
			...ownArms(built.doc.forms[built.formUuid]),
			update({
				writes: [{ property: "mixed", value: term(literal(7)) }],
			}),
			update({
				uuid: THIRD,
				id: "write_mixed_as_moment",
				writes: [
					{
						property: "mixed",
						value: term({
							kind: "literal",
							value: "2026-01-02T10:30:00Z",
							data_type: "datetime",
						}),
					},
				],
			}),
		];
		expect(validateCandidate(built.doc)).toEqual([]);
		const property = effectiveCaseTypes(built.doc)
			.find((type) => type.name === "patient")
			?.properties.find((candidate) => candidate.name === "mixed");
		expect(property).toBeDefined();
		expect(property?.data_type ?? "text").toBe("text");
	});

	it("saves operation writers that agree on no type as text where text holds each, a number beside text", () => {
		expect(
			codesFor([
				update({
					writes: [{ property: "mixed", value: term(literal(7)) }],
				}),
				update({
					uuid: THIRD,
					id: "write_mixed_as_text",
					writes: [{ property: "mixed", value: term(literal("seven")) }],
				}),
			]),
		).toEqual([]);
	});
});

describe("case-operation links and on-device totality", () => {
	it("rejects malformed/duplicate links, create targets, and statically-known self links", () => {
		expectCode("CASE_OPERATION_LINK_INVALID", [
			update({
				links: [
					{
						identifier: `i${"x".repeat(255)}`,
						targetType: "visit",
						target: null,
						relationship: "child",
					},
				],
			}),
		]);
		expectCode("CASE_OPERATION_LINK_INVALID", [
			update({
				links: [
					{
						identifier: "bad-link",
						targetType: "visit",
						target: { kind: "new" },
						relationship: "child",
					},
					{
						identifier: "bad-link",
						targetType: "patient",
						target: { kind: "session" },
						relationship: "child",
					},
				],
			}),
		]);
		expectCode("CASE_OPERATION_LINK_INVALID", [
			update({
				links: [
					{
						identifier: "self",
						targetType: "patient",
						target: { kind: "session" },
						relationship: "extension",
					},
				],
			}),
		]);
		expectCode("CASE_OPERATION_LINK_INVALID", [
			update({
				target: { kind: "expression", expr: term(literal("case-1")) },
				links: [
					{
						identifier: "self",
						targetType: "patient",
						target: {
							kind: "expression",
							expr: term(literal("case-1")),
						},
						relationship: "extension",
					},
				],
			}),
		]);
		expectCode("CASE_OPERATION_LINK_INVALID", [
			create(),
			update({
				caseType: "visit",
				target: { kind: "op", opUuid: CREATE },
				links: [
					{
						identifier: "self",
						targetType: "visit",
						target: { kind: "expression", expr: idOf(CREATE) },
						relationship: "extension",
					},
				],
			}),
		]);
	});

	it("tracks exact runtime target types across link assertions", () => {
		const runtimeTarget = {
			kind: "expression" as const,
			expr: term(literal("case-1")),
		};
		expectCode("CASE_OPERATION_TARGET_TYPE_MISMATCH", [
			update({
				links: [
					{
						identifier: "visit_link",
						targetType: "visit",
						target: runtimeTarget,
						relationship: "child",
					},
					{
						identifier: "patient_link",
						targetType: "patient",
						target: runtimeTarget,
						relationship: "child",
					},
				],
			}),
		]);
	});

	it("rejects statically blank or overlong name, rename, and owner facets", () => {
		for (const operation of [
			create({ name: term(literal(" \t\r\n ")) }),
			create({ owner: term(literal("")) }),
			update({ rename: term(literal("x".repeat(256))) }),
			update({ owner: term(literal("x".repeat(256))) }),
		]) {
			expectCode("CASE_OPERATION_EXPRESSION_TYPE", [operation]);
		}
	});

	it("admits a fixed place only as the complete owner expression", () => {
		const fixed = term(fixedLocation(testUuid("fixed-owner-location")));
		const whole = errorsFor([update({ owner: fixed })]);
		expect(whole.map((error) => error.code)).toEqual([]);
		expectCode("CASE_OPERATION_EXPRESSION_TYPE", [
			update({ owner: concat(fixed, term(literal("suffix"))) }),
		]);
		expectCode("CASE_OPERATION_EXPRESSION_TYPE", [create({ name: fixed })]);
	});

	it("rejects calendar-relative dates and non-scalar related-case values", () => {
		const calendarFindings = errorsFor([
			update({
				writes: [
					{
						property: "next_visit_on",
						value: dateAdd(today(), "months", term(literal(1))),
					},
				],
			}),
		]);
		expect(calendarFindings).toEqual([
			expect.objectContaining({
				code: "CASE_OPERATION_EXPRESSION_TYPE",
				details: expect.objectContaining({
					reason: "calendar-interval",
					interval: "months",
				}),
			}),
		]);
		expectCode("CASE_OPERATION_EXPRESSION_TYPE", [
			update({
				owner: term(prop("visit", "source_id", subcasePath("parent", "visit"))),
			}),
		]);
	});

	it("rejects a property-backed datetime calculation before it can lose the time", () => {
		const errors = errorsFor([
			update({
				writes: [
					{
						property: "next_visit_at",
						value: dateAdd(
							term(prop("patient", "visited_at")),
							"days",
							term(literal(1)),
						),
					},
				],
			}),
		]);
		const finding = errors.find(
			(error) => error.code === "CASE_OPERATION_EXPRESSION_TYPE",
		);
		expect(finding?.message).toContain("would discard the time");
		expect(finding?.details).toEqual(
			expect.objectContaining({ reason: "datetime-base", interval: "days" }),
		);

		const conditionFinding = errorsFor([
			update({
				condition: eq(
					dateAdd(
						term(prop("patient", "visited_at")),
						"hours",
						term(literal(1)),
					),
					term(prop("patient", "next_visit_at")),
				),
			}),
		]).find((error) => error.code === "CASE_OPERATION_EXPRESSION_TYPE");
		expect(conditionFinding?.message).toContain("would discard the time");
		expect(conditionFinding?.details).toEqual(
			expect.objectContaining({ reason: "datetime-base", interval: "hours" }),
		);
	});

	it("names a condition that compares when the case was opened with a moment", () => {
		const finding = errorsFor([
			update({
				condition: lt(term(prop("patient", "date_opened")), now()),
			}),
		]).find((error) => error.code === "CASE_OPERATION_EXPRESSION_TYPE");
		expect(finding?.details).toEqual(
			expect.objectContaining({
				checkCode: "incompatible-values",
				checkReason: "day-only-on-device",
				comparison: "ordering",
				systemDate: "date_opened",
			}),
		);
		// The write's own `reason: "clock-lost"` names a saved value, never this.
		expect(finding?.details?.reason).toBeUndefined();
		if (finding === undefined) throw new Error("Expected the finding.");
		expect(userFacingError(finding)).toBe(
			"This case operation compares when the case was opened with a moment. On a device CommCare keeps only the day a case was opened, so it can't tell. You can wrap both sides in date() to compare days.",
		);
	});

	it("keeps fixed-duration date arithmetic available in case operations", () => {
		const errors = errorsFor([
			update({
				writes: [
					{
						property: "next_visit_on",
						value: dateAdd(
							term(prop("patient", "visited_on")),
							"weeks",
							term(literal(2)),
						),
					},
				],
			}),
		]);
		expect(errors).toEqual([]);
	});
});

describe("a captured file's link saved as a standard case value", () => {
	const PHOTO = testUuid("capture-standard-photo");
	function captureWrite(property: string) {
		const doc = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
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
									uuid: PHOTO,
									kind: "image",
									id: "photo",
									label: proseText("Photo"),
								}),
							],
						},
					],
				},
			],
		});
		const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
		doc.forms[formUuid].caseOperations = [
			...ownArms(doc.forms[formUuid]),
			{
				uuid: SECOND,
				id: "update_patient",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [
					{ property, value: term({ kind: "capture-link", field: PHOTO }) },
				],
			},
		];
		return validateCandidate(doc).filter(
			(error) => error.code === "CAPTURE_CASE_WRITE_STANDARD_PROPERTY",
		);
	}

	it.each([
		["external_id", "external id"],
		["location_id", "location ID"],
	])("names %s as the value it is", (property, words) => {
		const [error] = captureWrite(property);
		if (error === undefined) throw new Error("The write should be refused.");
		expect(error.message).toContain(`as the case's ${words},`);
		expect(userFacingError(error)).toContain(`as the case's ${words},`);
	});
});

describe("a write to a name CommCare keeps for a case's own information", () => {
	// A first publish records a Save to Case place on every update it carries
	// (`placementHolds.ts::placementsToHold`). Whether the gate admits such a
	// write is the document's own fact, the reading's mark, never that record.
	const heldOnly = [
		...[...FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES].filter(
			isHeldOnlyCaseWriteName,
		),
		"name",
	];

	/** The fixture with `operation` beside its own case, before and after a
	 *  publish records where each change is kept. */
	function beforeAndAfterPublish(operation: CaseOperation): {
		readonly before: BlueprintDoc;
		readonly after: BlueprintDoc;
	} {
		const built = fixture();
		built.doc.forms[built.formUuid].caseOperations = [
			...ownArms(built.doc.forms[built.formUuid]),
			operation,
		];
		// A fresh object: the placement plans are memoized per document.
		const holds = placementsToHold({ ...built.doc });
		const after = FIXTURE_IMMER.produce(built.doc, (draft) => {
			applyMutations(draft, [
				{ kind: "holdPlacements", holds: structuredClone([...holds]) },
			]);
		});
		const recorded = after.forms[built.formUuid].caseOperations?.find(
			(candidate) => candidate.uuid === operation.uuid,
		);
		expect(recorded?.placement?.kind).toBe("save-to-case");
		return { before: built.doc, after };
	}

	/** `doc` with `write` added to the change `uuid`, as an editor adds it. */
	function withWrite(
		doc: BlueprintDoc,
		uuid: Uuid,
		write: NonNullable<CaseOperation["writes"]>[number],
	): BlueprintDoc {
		return FIXTURE_IMMER.produce(doc, (draft) => {
			const formUuid = draft.formOrder[draft.moduleOrder[0]][0];
			const operation = draft.forms[formUuid].caseOperations?.find(
				(candidate) => candidate.uuid === uuid,
			);
			if (operation === undefined) throw new Error("Missing case change.");
			operation.writes = [...(operation.writes ?? []), write];
		});
	}

	const findings = (doc: BlueprintDoc) =>
		validateCandidate(doc).map(({ code, message }) => ({ code, message }));

	it.each(heldOnly)(
		"refuses an added %s write the same way before and after a publish",
		(property) => {
			const { before, after } = beforeAndAfterPublish(
				update({
					writes: [{ property: "nickname", value: term(literal("Ada")) }],
				}),
			);
			const write = { property, value: term(literal("x")) };
			const refusedBefore = findings(withWrite(before, SECOND, write));
			const refusedAfter = findings(withWrite(after, SECOND, write));
			expect(refusedBefore).toContainEqual({
				code: "CASE_OPERATION_RESERVED_PROPERTY",
				message: heldOnlyCaseWriteNameSentence(property),
			});
			expect(refusedAfter).toEqual(refusedBefore);
		},
	);

	it.each(["status", "last_modified"])(
		"refuses an added %s write on the worker's record the same way before and after a publish",
		(property) => {
			const worker = update({
				caseType: "commcare-user",
				target: { kind: "worker-record" },
				writes: [{ property: "nickname", value: term(literal("Ada")) }],
			});
			const { before, after } = beforeAndAfterPublish(worker);
			const write = { property, value: term(literal("x")) };
			const refusedBefore = findings(withWrite(before, SECOND, write));
			expect(
				refusedBefore.some(
					({ code, message }) =>
						code === "CASE_OPERATION_UNKNOWN_PROPERTY" &&
						message.includes(heldOnlyCaseWriteNameSentence(property)),
				),
			).toBe(true);
			expect(findings(withWrite(after, SECOND, write))).toEqual(refusedBefore);
		},
	);

	it.each(heldOnly)(
		"admits a %s write the reading marked where the change is a Save to Case block",
		(property) => {
			const { after } = beforeAndAfterPublish(update());
			const held = findings(
				withWrite(after, SECOND, {
					property,
					reservedName: true,
					value: term(literal("x")),
				}),
			).filter(({ code }) => code === "CASE_OPERATION_RESERVED_PROPERTY");
			expect(held).toEqual([]);
		},
	);

	// Case Management can't save a held-only name as a leaf of that name
	// (`basicCaseSlots.ts::writesHeldOnlyCaseWriteName`), so the own case that
	// saves one is planned as a Save to Case block even with no recorded hold
	// and a value Case Management could save, and only the mark decides.
	it("plans the own case's held write as Save to Case and judges it by its mark alone", () => {
		const built = fixture();
		const [own] = ownArms(built.doc.forms[built.formUuid]);
		const withOwn = (reservedName: boolean): BlueprintDoc => ({
			...built.doc,
			forms: {
				...built.doc.forms,
				[built.formUuid]: {
					...built.doc.forms[built.formUuid],
					caseOperations: [
						{
							...own,
							writes: [
								{
									property: "status",
									...(reservedName && { reservedName: true as const }),
									value: term(formField(TEXT)),
								},
							],
						} as CaseOperation,
					],
				},
			},
		});
		const held = withOwn(true);
		expect(
			held.forms[built.formUuid].caseOperations?.[0]?.placement,
		).toBeUndefined();
		expect(
			planPlacements(held, built.formUuid).placements.get(own.uuid)?.placement
				.kind,
		).toBe("save-to-case");
		expect(
			placementIneligibility(
				held,
				built.formUuid,
				{ kind: "operation", operationUuid: own.uuid },
				{ kind: "basic", slot: "own" },
			).map(({ reason }) => reason),
		).toEqual(["reserved-property-name"]);
		const reserved = (doc: BlueprintDoc) =>
			findings(doc).filter(
				({ code }) => code === "CASE_OPERATION_RESERVED_PROPERTY",
			);
		expect(reserved(held)).toEqual([]);
		expect(reserved(withOwn(false))).toEqual([
			{
				code: "CASE_OPERATION_RESERVED_PROPERTY",
				message: heldOnlyCaseWriteNameSentence("status"),
			},
		]);
	});

	// A Save to Case block from CommCare HQ's form builder saves any question,
	// or any value, to the recorded opening day; a case change of Nova's own
	// saves a day there. The reading's mark tells the two apart, never where a
	// publish recorded the change is kept.
	it.each([
		[
			"a text question",
			term(formField(TEXT)),
			"FIELD_KIND_PROPERTY_TYPE_MISMATCH",
		],
		[
			"a calculated text",
			concat(term(literal("2024")), term(literal("-01-01"))),
			"CASE_OPERATION_EXPRESSION_TYPE",
		],
	] as const)(
		"refuses %s saved to date_opened the same way before and after a publish, and holds it marked",
		(_label, value, code) => {
			const { before, after } = beforeAndAfterPublish(
				update({
					writes: [{ property: "nickname", value: term(literal("Ada")) }],
				}),
			);
			const write = { property: "date_opened", value };
			const refusedBefore = findings(withWrite(before, SECOND, write));
			expect(refusedBefore.map((finding) => finding.code)).toContain(code);
			expect(findings(withWrite(after, SECOND, write))).toEqual(refusedBefore);
			const marked = { ...write, reservedName: true as const };
			expect(findings(withWrite(before, SECOND, marked))).toEqual([]);
			expect(findings(withWrite(after, SECOND, marked))).toEqual([]);
			const doc = withWrite(before, SECOND, write);
			const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
			const operation = doc.forms[formUuid].caseOperations?.find(
				(candidate) => candidate.uuid === SECOND,
			);
			if (operation === undefined) throw new Error("Missing case change.");
			expect(openingDayWriteNeedsMark(doc, formUuid, operation, write)).toBe(
				true,
			);
		},
	);

	it("leaves a day saved to date_opened unmarked, as Nova's own change saves it", () => {
		const { before } = beforeAndAfterPublish(update());
		const write = { property: "date_opened", value: today() };
		const doc = withWrite(before, SECOND, write);
		expect(findings(doc)).toEqual([]);
		const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
		const operation = doc.forms[formUuid].caseOperations?.find(
			(candidate) => candidate.uuid === SECOND,
		);
		if (operation === undefined) throw new Error("Missing case change.");
		expect(openingDayWriteNeedsMark(doc, formUuid, operation, write)).toBe(
			false,
		);
	});
});
