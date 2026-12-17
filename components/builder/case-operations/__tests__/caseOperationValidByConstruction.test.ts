import { scalarDataType, typeOf } from "@/lib/domain/expression";
/** Finite menu/seed corpus for the case-operation surface, checked against
 * the complete absolute commit gate. These are local editor candidates, not
 * native device or exhaustive app proofs. No finding class is exempted. */

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { firstComparisonDefault } from "@/components/builder/shared/cards/comparisonSeed";
import {
	STRUCTURE_ENTRIES,
	subjectOf,
	VERB_ENTRIES,
	verbEntryAdmitted,
} from "@/components/builder/shared/cards/PredicateVerbMenu";
import { editorAxesOf } from "@/components/builder/shared/editorAxes";
import {
	isPredicateCardValue,
	type PredicateEditContext,
	predicateCardSchemas,
} from "@/components/builder/shared/editorSchemas";
import {
	type ExpressionEditContext,
	expressionCardSchemaList,
	isAuthorableExpressionKind,
} from "@/components/builder/shared/expressionEditorSchemas";
import {
	buildStructure,
	STRUCTURE_KINDS,
} from "@/components/builder/shared/PredicateWorkbench";
import { defaultExpressionForSlot } from "@/components/builder/shared/primitives/ExpressionPicker";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { evaluateCommit } from "@/lib/commcare/validator/gate";
import { formFieldEntriesFor } from "@/lib/doc/formFieldEntries";
import { expressionEditVerdict } from "@/lib/doc/hooks/predicateVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	type CaseOperation,
	effectiveCaseTypes,
	type Form,
	isCaseFirstModule,
	type TargetedCaseOperation,
	type UserProperty,
	type Uuid,
} from "@/lib/domain";
import {
	actingUser,
	admitsValueExpressionKind,
	checkExpression,
	dateLiteral,
	type Expression,
	type ExpressionContext,
	type ExpressionSlotRef,
	eq,
	literal,
	type ScalarType,
	type SlotConstraint,
	slotContext,
	storageAssignmentConstraint,
	term,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import {
	caseOperationRuntimeTargetConstraint,
	caseOperationTextConstraint,
	RUNTIME_TARGET_OPERATION_SCOPE,
} from "../editorScope";
import { operationFormFieldDecls } from "../formFieldScope";
import {
	seedCaseOperationWrite,
	seedRenameValue,
	seedWriteValue,
	writePickerProperties,
} from "../seeds";

const CREATE = testUuid("11111111-1111-4111-8111-111111111111");
const SUBJECT = testUuid("22222222-2222-4222-8222-222222222222");
const TEXT = testUuid("33333333-3333-4333-8333-333333333333");
const NUMBER = testUuid("44444444-4444-4444-8444-444444444444");
const WHEN = testUuid("55555555-5555-4555-8555-555555555555");
const CHOICES = testUuid("66666666-6666-4666-8666-666666666666");
const WORKER_PROPERTY = testUuid("77777777-7777-4777-8777-777777777777");

const WORKER: UserProperty = {
	uuid: WORKER_PROPERTY,
	slug: "district",
	label: "District",
};

/**
 * One module, one case type, and every answer shape an operation might
 * read. The module's form TYPE is the whole variable: a module holding
 * only case-loading forms is case-first, and one holding a registration
 * form is not, which is exactly the axis `validateCaseSnapshotUse`
 * branches on.
 */
type FixtureKind = "case-first-followup" | "mixed-followup" | "registration";

function fixture(kind: FixtureKind): {
	readonly doc: BlueprintDoc;
	readonly moduleUuid: Uuid;
	readonly formUuid: Uuid;
	readonly caseFirst: boolean;
	readonly sessionCaseAvailable: boolean;
	readonly kind: FixtureKind;
} {
	const formType: Form["type"] =
		kind === "registration" ? "registration" : "followup";
	const forms: Array<{
		name: string;
		type: Form["type"];
		fields: Array<ReturnType<typeof f>>;
	}> = [
		...(kind === "mixed-followup"
			? [
					{
						name: "Register",
						type: "registration" as const,
						fields: [
							f({
								kind: "text",
								id: "name",
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
						],
					},
				]
			: []),
		{
			name: "Visit",
			type: formType,
			fields: [
				f({
					uuid: testUuid("case-operation-subject-answer"),
					kind: "text",
					id: "subject",
					label: proseText("Subject"),
					...(formType === "registration" && {
						caseWrite: { caseType: "patient", property: "case_name" },
					}),
				}),
				f({
					uuid: TEXT,
					kind: "text",
					id: "note",
					label: proseText("Note"),
				}),
				f({
					uuid: NUMBER,
					kind: "int",
					id: "rating",
					label: proseText("Rating"),
				}),
				f({
					uuid: WHEN,
					kind: "date",
					id: "held_on",
					label: proseText("Held on"),
				}),
				f({
					uuid: CHOICES,
					kind: "multi_select",
					id: "choices",
					label: proseText("Choices"),
					options: [
						{ value: "a", label: "A" },
						{ value: "b", label: "B" },
					],
				}),
			],
		},
	];
	const built = buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "nickname", label: proseText("Nickname"), data_type: "text" },
					{ name: "score", label: proseText("Score"), data_type: "int" },
					{ name: "seen_on", label: proseText("Seen on"), data_type: "date" },
					{ name: "tags", label: proseText("Tags"), data_type: "multi_select" },
					{ name: "place", label: proseText("Place"), data_type: "geopoint" },
				],
			},
			{
				name: "visit",
				parent_type: "patient",
				properties: [
					{ name: "note", label: proseText("Note"), data_type: "text" },
					{ name: "rating", label: proseText("Rating"), data_type: "int" },
					{ name: "held_on", label: proseText("Held on"), data_type: "date" },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "nickname", header: "Nickname" },
				]),
				forms,
			},
		],
	});
	const doc = editDoc(built, (doc) => {
		doc.userProperties = { [WORKER_PROPERTY]: WORKER };
		doc.userPropertyOrder = [WORKER_PROPERTY];
	});
	const moduleUuid = doc.moduleOrder[0];
	const formUuid = doc.formOrder[moduleUuid][forms.length - 1];
	return {
		doc,
		moduleUuid,
		formUuid,
		caseFirst: isCaseFirstModule(
			forms.map((form) => form.type),
			true,
		),
		sessionCaseAvailable: CASE_LOADING_FORM_TYPES.has(formType),
		kind,
	};
}

/**
 * The vocabulary the detail canvas mounts every slot with: assembled
 * from the SAME functions the canvas calls, so a change to either the
 * canvas or the scope rule moves this test with it.
 */
function editorVocabulary(shape: ReturnType<typeof fixture>) {
	const entries = formFieldEntriesFor(shape.doc, shape.formUuid);
	const expressionContext = operationContext(shape, subjectOperation(), {
		entity: "form",
		uuid: shape.formUuid,
		slot: "case_operation_condition",
		member: { operationUuid: SUBJECT },
	});
	return {
		caseTypes: effectiveCaseTypes(shape.doc),
		currentCaseType: shape.doc.modules[shape.moduleUuid]?.caseType ?? "",
		knownInputs: [],
		userProperties: [WORKER],
		formFields: operationFormFieldDecls(entries, undefined),
		operationScope: { creates: [{ uuid: CREATE, label: "create_visit" }] },
		// The axes the editor reads from the slot, as every mount does.
		...editorAxesOf(expressionContext),
		expressionContext,
	} as const;
}

/** The prior create every fixture carries, so `id-of` is genuinely on
 *  offer in the slots that admit it and genuinely withheld where it is
 *  not. */
function priorCreate(): CaseOperation {
	return {
		uuid: CREATE,
		id: "create_visit",
		action: "create",
		caseType: "visit",
		target: { kind: "new" },
		name: term(literal("Visit")),
	};
}

/**
 * The operation under test. It targets the earlier create rather than
 * the session so the baseline also works in a registration form, which
 * has no selected case before its primary case is created.
 */
function subjectOperation(
	patch: Partial<TargetedCaseOperation> = {},
): TargetedCaseOperation {
	return {
		uuid: SUBJECT,
		id: "update_visit",
		action: "update",
		caseType: "visit",
		target: { kind: "op", opUuid: CREATE },
		...patch,
	};
}

/** The form's own case, which every case form keeps first: the operations
 *  under test follow it. */
function ownCase(doc: BlueprintDoc, formUuid: Uuid): CaseOperation[] {
	return (doc.forms[formUuid]?.caseOperations ?? []).filter(
		(operation) => operation.action === "own",
	);
}

function operationContext(
	shape: ReturnType<typeof fixture>,
	operation: CaseOperation,
	ref: ExpressionSlotRef,
): ExpressionContext {
	const doc = {
		...shape.doc,
		forms: {
			...shape.doc.forms,
			[shape.formUuid]: {
				...shape.doc.forms[shape.formUuid],
				caseOperations: [
					...ownCase(shape.doc, shape.formUuid),
					priorCreate(),
					operation,
				],
			},
		},
	};
	const context = slotContext(doc, ref, new Map());
	if (context === undefined)
		throw new Error("The operation fixture has no expression slot.");
	return context;
}

/** Every finding the commit gate would report for this operation. */
function gateFindings(
	shape: ReturnType<typeof fixture>,
	operation: CaseOperation,
): readonly string[] {
	const built = fixture(shape.kind);
	const operations = [
		...ownCase(built.doc, built.formUuid),
		priorCreate(),
		operation,
	];
	const nextDoc = editDoc(built.doc, (doc) => {
		(doc.forms[built.formUuid] as Form).caseOperations = operations;
	});
	const verdict = evaluateCommit({
		nextDoc,
		lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
	});
	return verdict.ok
		? []
		: verdict.findings.map((error) => `${error.code}: ${error.message}`);
}

// ── The slots ──────────────────────────────────────────────────────────

interface PredicateSlot {
	readonly reference: (formUuid: Uuid) => ExpressionSlotRef;
	readonly name: string;
	readonly place: (candidate: Expression) => CaseOperation;
}

interface ExpressionSlot {
	readonly reference: (formUuid: Uuid) => ExpressionSlotRef;
	readonly name: string;
	readonly constraint: SlotConstraint;
	/** A runtime target mounts a DIFFERENT operation scope from every
	 *  other slot: see `editorScope.ts`. */
	readonly runtimeTarget: boolean;
	/**
	 * Whether the editor mounts the owner-value axis on this slot. It governs
	 * `acting-user` and `unowned`, and nothing else does, so it has to be
	 * part of the slot table or the one slot those sentinels live on is driven
	 * with the opposite of what the canvas mounts
	 * (`CaseOperationDetailCanvas.tsx:441`) and never exercised at all.
	 */
	readonly ownerValues: boolean;
	/** Place one already-admitted expression in its actual operation facet. */
	readonly place: (candidate: Expression) => CaseOperation;
}

const PREDICATE_SLOTS: readonly PredicateSlot[] = [
	{
		name: "when this runs",
		reference: (formUuid) => ({
			entity: "form",
			uuid: formUuid,
			slot: "case_operation_condition",
			member: { operationUuid: SUBJECT },
		}),
		place: (condition) => subjectOperation({ condition }),
	},
	{
		name: "when a write is saved",
		reference: (formUuid) => ({
			entity: "form",
			uuid: formUuid,
			slot: "case_operation_write_condition",
			member: { operationUuid: SUBJECT, property: "note" },
		}),
		place: (condition) =>
			subjectOperation({
				writes: [{ property: "note", value: term(literal("x")), condition }],
			}),
	},
];

const TEXT_STORAGE = storageAssignmentConstraint(["text"]);
/** What the three text facets actually mount with: the blank-refusing
 *  constraint, so this drives the real offered set. */
const TEXT_FACET = caseOperationTextConstraint();

const EXPRESSION_SLOTS: readonly ExpressionSlot[] = [
	{
		name: "which case to change",
		reference: (formUuid) => ({
			entity: "form",
			uuid: formUuid,
			slot: "case_operation_target_expression",
			member: { operationUuid: SUBJECT },
		}),
		constraint: caseOperationRuntimeTargetConstraint(),
		runtimeTarget: true,
		ownerValues: false,
		place: (expr) => subjectOperation({ target: { kind: "expression", expr } }),
	},
	{
		name: "a link's runtime target",
		reference: (formUuid) => ({
			entity: "form",
			uuid: formUuid,
			slot: "case_operation_link_target_expression",
			member: { operationUuid: SUBJECT, identifier: "parent" },
		}),
		constraint: caseOperationRuntimeTargetConstraint(),
		runtimeTarget: true,
		ownerValues: false,
		place: (expr) =>
			subjectOperation({
				links: [
					{
						identifier: "parent",
						targetType: "patient",
						target: { kind: "expression", expr },
						relationship: "child",
					},
				],
			}),
	},
	{
		name: "the case's name",
		reference: (formUuid) => ({
			entity: "form",
			uuid: formUuid,
			slot: "case_operation_name",
			member: { operationUuid: SUBJECT },
		}),
		constraint: TEXT_FACET,
		runtimeTarget: false,
		ownerValues: false,
		place: (name) =>
			subjectOperation({
				action: "create",
				caseType: "visit",
				target: { kind: "new" },
				name,
			}),
	},
	{
		name: "give the case a new name",
		reference: (formUuid) => ({
			entity: "form",
			uuid: formUuid,
			slot: "case_operation_rename",
			member: { operationUuid: SUBJECT },
		}),
		constraint: TEXT_FACET,
		runtimeTarget: false,
		ownerValues: false,
		place: (rename) => subjectOperation({ rename }),
	},
	{
		name: "who owns the case",
		reference: (formUuid) => ({
			entity: "form",
			uuid: formUuid,
			slot: "case_operation_owner",
			member: { operationUuid: SUBJECT },
		}),
		constraint: TEXT_FACET,
		runtimeTarget: false,
		ownerValues: true,
		place: (owner) => subjectOperation({ owner }),
	},
	{
		name: "what it saves",
		reference: (formUuid) => ({
			entity: "form",
			uuid: formUuid,
			slot: "case_operation_write_value",
			member: { operationUuid: SUBJECT, property: "note" },
		}),
		constraint: TEXT_STORAGE,
		runtimeTarget: false,
		ownerValues: false,
		place: (value) =>
			subjectOperation({ writes: [{ property: "note", value }] }),
	},
];

const SHAPES = [
	{ label: "a case-first module", kind: "case-first-followup" as const },
	{
		label: "a follow-up form in a mixed forms-first module",
		kind: "mixed-followup" as const,
	},
	{
		label: "a registration form",
		kind: "registration" as const,
	},
];

// ── 0. The fixtures are what they claim, and the baseline is clean ─────

describe("case-operation fixtures", () => {
	it.each(SHAPES)(
		"$label has the navigation and form-session shape it claims",
		({ kind }) => {
			const shape = fixture(kind);
			expect(shape.caseFirst).toBe(kind === "case-first-followup");
			expect(shape.sessionCaseAvailable).toBe(kind !== "registration");
			// The editor reads the form's case from the slot: a case-loading form
			// reads it even in a forms-first module, and a registration form reads
			// none, which is the line `validateCaseSnapshotUse` draws.
			expect(editorVocabulary(shape).caseDataScope).toBe(
				shape.sessionCaseAvailable ? "per-case" : "global",
			);
			// Any finding below is caused by the injected candidate, never by
			// the surrounding operations.
			expect(gateFindings(shape, subjectOperation())).toEqual([]);
		},
	);
});

// ── 1. Expression slots ─────────────────────────────────────────────────

describe("offered condition corpus passes the complete commit gate", () => {
	it.each(SHAPES)("$label", ({ kind }) => {
		const shape = fixture(kind);
		const vocabulary = editorVocabulary(shape);
		const editCtx: PredicateEditContext = vocabulary;
		const typeCtx = vocabulary.expressionContext;

		// Representative CURRENTs an author can already be looking at, so the
		// verb menu is driven from real starting points rather than one.
		const currents: Expression[] = [
			firstComparisonDefault(editCtx),
			eq(term(literal("a")), term(literal("a"))),
			...(shape.sessionCaseAvailable
				? [
						eq(
							{
								kind: "term",
								term: { kind: "prop", caseType: "patient", property: "score" },
							},
							term(literal(5)),
						) as Expression,
					]
				: []),
			eq(term({ kind: "field", uuid: NUMBER }), term(literal(5))),
			eq(term({ kind: "field", uuid: WHEN }), term(dateLiteral("2024-01-01"))),
		];

		// Exactly what "Add condition" offers: one comparison leaf plus the
		// structural shapes. Driving the whole schema registry instead
		// asserted a path the menu has no item for: `match` and
		// `within-distance` are reachable only as VERB switches on an
		// existing condition, and their registry seeds are deliberately
		// incomplete (a match against an empty value matches nothing).
		const candidates: { readonly why: string; readonly value: Expression }[] = [
			{
				why: "Add condition → Compare case information",
				value: firstComparisonDefault(editCtx),
			},
		];
		for (const kind of STRUCTURE_KINDS) {
			if (!predicateCardSchemas[kind].applicable(editCtx)) continue;
			candidates.push({
				why: `Add condition → ${kind}`,
				value: buildStructure(kind, editCtx),
			});
		}
		for (const current of currents) {
			const subject = subjectOf(current);
			const subjectType: ScalarType | undefined =
				subject === undefined
					? undefined
					: scalarDataType(typeOf(subject, typeCtx)?.data);
			for (const entry of [...VERB_ENTRIES, ...STRUCTURE_ENTRIES]) {
				if (!verbEntryAdmitted(entry, current, subjectType, editCtx)) continue;
				candidates.push({
					why: `verb "${entry.id}" from ${current.kind}`,
					value: entry.build(current, editCtx),
				});
			}
		}

		for (const slot of PREDICATE_SLOTS) {
			for (const candidate of candidates) {
				expect(
					checkExpression(
						candidate.value,
						operationContext(
							shape,
							slot.place(candidate.value),
							slot.reference(shape.formUuid),
						),
					),
					candidate.why,
				).toMatchObject({ errors: [] });
				expect(
					gateFindings(shape, slot.place(candidate.value)),
					`${slot.name}: ${candidate.why}`,
				).toEqual([]);
			}
		}
	});
});

// ── 2. Expression slots ────────────────────────────────────────────────

describe("offered value corpus passes the complete commit gate", () => {
	it.each(SHAPES)("$label", ({ kind }) => {
		const shape = fixture(kind);
		const vocabulary = editorVocabulary(shape);

		for (const slot of EXPRESSION_SLOTS) {
			const scope = slot.runtimeTarget
				? RUNTIME_TARGET_OPERATION_SCOPE
				: vocabulary.operationScope;
			const slotTypeCtx = operationContext(
				shape,
				slot.place(term(literal("value"))),
				slot.reference(shape.formUuid),
			);
			const editCtx: ExpressionEditContext = {
				...vocabulary,
				...editorAxesOf(slotTypeCtx),
				operationScope: scope,
				expressionContext: slotTypeCtx,
			};

			for (const schema of expressionCardSchemaList) {
				if (!isAuthorableExpressionKind(schema.kind, editCtx)) continue;
				// The picker's own type gate: a kind whose result class cannot
				// satisfy the slot is disabled, never selectable.
				if (!admitsValueExpressionKind(schema.kind, slot.constraint).admitted) {
					continue;
				}
				const candidate = defaultExpressionForSlot(
					schema,
					editCtx,
					slot.constraint,
					"value",
				);
				// The provider composes this oracle in front of every kind menu,
				// so a candidate it refuses is never selectable.
				if (!expressionEditVerdict(candidate, slotTypeCtx).ok) {
					continue;
				}
				expect(
					checkExpression(candidate, slotTypeCtx),
					`${slot.name}: ${schema.kind}`,
				).toMatchObject({ errors: [] });
				expect(
					gateFindings(shape, slot.place(candidate)),
					`${slot.name}: value kind "${schema.kind}"`,
				).toEqual([]);
			}
			// The type context a runtime-target slot resolves against must also
			// refuse `id-of` outright, so nothing can reach the gate by any
			// other route through that slot.
			if (slot.runtimeTarget) {
				expect(
					checkExpression({ kind: "id-of", opUuid: CREATE }, slotTypeCtx).errors
						.length === 0,
					`${slot.name} must not resolve an id-of`,
				).toBe(false);
			}
			// Everything else in the operation still offers it, or the scope
			// would have been dropped rather than shaped.
			if (!slot.runtimeTarget) {
				expect(
					checkExpression({ kind: "id-of", opUuid: CREATE }, slotTypeCtx).errors
						.length === 0,
				).toBe(true);
			}
			// The owner sentinels live on the owner slot and nowhere else: the
			// editor mounts `ownerValues` on exactly one section and the gate
			// passes it for exactly one facet, so the offered set and the
			// accepted set move together on that single axis.
			expect(
				checkExpression(actingUser(), slotTypeCtx).errors.length === 0,
			).toBe(slot.ownerValues);
			expect(isAuthorableExpressionKind("acting-user", editCtx)).toBe(
				slot.ownerValues,
			);
			expect(isAuthorableExpressionKind("unowned", editCtx)).toBe(
				slot.ownerValues,
			);
			expect(isAuthorableExpressionKind("id-of", editCtx)).toBe(
				!slot.runtimeTarget,
			);
		}
	});
});

// ── 3. The canvas's own committed seeds ────────────────────────────────
//
// These commit the instant the author presses the button: there is no
// intermediate state for them to be merely unfinished in, so they are
// held to the whole gate with no tolerance at all.

describe("canvas seed corpus passes the complete commit gate", () => {
	it.each(SHAPES)("$label", ({ kind }) => {
		const shape = fixture(kind);
		const vocabulary = editorVocabulary(shape);
		const editCtx: PredicateEditContext = vocabulary;
		const entries = formFieldEntriesFor(shape.doc, shape.formUuid);
		const writeFields = operationFormFieldDecls(entries, undefined);

		// "Add a condition" on the operation, and on one of its writes.
		const condition = firstComparisonDefault(editCtx);
		expect(
			gateFindings(shape, subjectOperation({ condition })),
			"Add a condition",
		).toEqual([]);
		expect(
			gateFindings(
				shape,
				subjectOperation({
					writes: [{ property: "note", value: term(literal("x")), condition }],
				}),
			),
			"Only save this sometimes",
		).toEqual([]);

		// "Set a new name" and "Choose an owner".
		expect(
			gateFindings(
				shape,
				subjectOperation({ rename: seedRenameValue("visit", writeFields) }),
			),
			"Set a new name",
		).toEqual([]);
		expect(
			gateFindings(shape, subjectOperation({ owner: actingUser() })),
			"Choose an owner",
		).toEqual([]);

		// Every write the property picker can start, for every declared type
		// on the destination case type.
		const destination = effectiveCaseTypes(shape.doc).find(
			(caseType) => caseType.name === "visit",
		);
		// The picker withholds the reserved properties: an operation's own
		// facets own them, so they are never a seed the canvas commits.
		for (const property of writePickerProperties(destination, false)) {
			const value = seedWriteValue(property.data_type, writeFields);
			if (value === undefined) continue;
			expect(
				gateFindings(
					shape,
					subjectOperation({
						writes: [seedCaseOperationWrite(property.name, value)],
					}),
				),
				`write seed for ${property.name}`,
			).toEqual([]);
		}
	});
});

// ── Answered conditions ────────────────────────────────────────────────

/**
 * A case change's condition on one form answer read as CommCare reads it
 * alone: the condition editor shows it as a card of its own, offers "is
 * answered" from a question's subject wherever the gate admits the result,
 * and lists the verb in no other condition menu.
 */
describe("an answered condition in the case change editor", () => {
	it.each(SHAPES)(
		"is offered from a question and admitted in $label",
		({ kind }) => {
			const shape = fixture(kind);
			const editCtx: PredicateEditContext = editorVocabulary(shape);
			const current = eq(
				term({ kind: "field", uuid: TEXT }),
				term(literal("x")),
			);
			const entry = VERB_ENTRIES.find((one) => one.id === "is-answered");
			if (entry === undefined)
				throw new Error("The menu holds the answered verb.");
			const typeCtx = editCtx.expressionContext;
			const subjectType = scalarDataType(
				typeOf(term({ kind: "field", uuid: TEXT }), typeCtx)?.data,
			);
			expect(verbEntryAdmitted(entry, current, subjectType, editCtx)).toBe(
				true,
			);
			const built = entry.build(current, editCtx);
			expect(built).toEqual({
				kind: "call",
				fn: "boolean",
				args: [term({ kind: "field", uuid: TEXT })],
			});
			expect(isPredicateCardValue(built)).toBe(true);
			expect(predicateCardSchemas.call.applicable(editCtx)).toBe(true);
			expect(
				gateFindings(shape, subjectOperation({ condition: built })),
			).toEqual([]);
			// Back to a comparison carries the same question.
			expect(subjectOf(built)).toEqual(term({ kind: "field", uuid: TEXT }));
		},
	);

	it("is no card for any other call", () => {
		expect(
			isPredicateCardValue({
				kind: "call",
				fn: "boolean",
				args: [term(literal("x"))],
			}),
		).toBe(false);
	});
});
