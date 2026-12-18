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
	caseOperationEditVerdict as actualcaseOperationEditVerdict,
	moveCaseOperationMutation as actualmoveCaseOperationMutation,
	planCaseOperationUpdate as actualplanCaseOperationUpdate,
	removeCaseOperationMutation as actualremoveCaseOperationMutation,
	updateCaseOperationMutations as actualupdateCaseOperationMutations,
	addCaseOperationMutations,
} from "@/lib/doc/caseOperationMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch } from "@/lib/doc/mutations";
import { mutationTargetsInvalid } from "@/lib/doc/mutationTargetAdmission";
import { declarersOf, referencingSlotsOf } from "@/lib/doc/referenceIndex";
import { type Mutation, mutationSchema } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	type CaseOperation,
	casePropertyTargetKey,
	caseTypeTargetKey,
	entityTargetKey,
	orderedCaseOperations,
	type TargetedCaseOperation,
} from "@/lib/domain";
import {
	eq,
	exists,
	formField,
	idOf,
	ifExpr,
	literal,
	prop,
	subcasePath,
	term,
} from "@/lib/domain/expression/builders";
import { proseText } from "@/lib/domain/prose";
import { assertAdmittedDoc } from "./admittedDoc";

function caseOperationEditVerdict(
	...args: Parameters<typeof actualcaseOperationEditVerdict>
) {
	assertAdmittedDoc(args[0]);
	return actualcaseOperationEditVerdict(...args);
}
function moveCaseOperationMutation(
	...args: Parameters<typeof actualmoveCaseOperationMutation>
) {
	assertAdmittedDoc(args[0]);
	return actualmoveCaseOperationMutation(...args);
}
function planCaseOperationUpdate(
	...args: Parameters<typeof actualplanCaseOperationUpdate>
) {
	assertAdmittedDoc(args[0]);
	return actualplanCaseOperationUpdate(...args);
}
function removeCaseOperationMutation(
	...args: Parameters<typeof actualremoveCaseOperationMutation>
) {
	assertAdmittedDoc(args[0]);
	return actualremoveCaseOperationMutation(...args);
}
function updateCaseOperationMutations(
	...args: Parameters<typeof actualupdateCaseOperationMutations>
) {
	assertAdmittedDoc(args[0]);
	return actualupdateCaseOperationMutations(...args);
}

const CREATE = testUuid("11111111-1111-4111-8111-111111111111");
const CONSUMER = testUuid("22222222-2222-4222-8222-222222222222");
const OTHER = testUuid("33333333-3333-4333-8333-333333333333");
const NAME = testUuid("44444444-4444-4444-8444-444444444444");
const REPEAT = testUuid("55555555-5555-4555-8555-555555555555");
const OWN = testUuid("66666666-6666-4666-8666-666666666666");

/** The form's own case, first in every follow-up form's operations. */
function ownOperation(): CaseOperation {
	return { uuid: OWN, id: "patient", action: "own" };
}

/** The follow-up form's operations: its own case, then `operations`. */
function withOwnCase(...operations: CaseOperation[]): CaseOperation[] {
	return [ownOperation(), ...operations];
}

function fixture(): {
	doc: BlueprintDoc;
	formUuid: ReturnType<typeof testUuid>;
} {
	const doc = buildDoc(
		{
			caseTypes: [
				{
					name: "patient",
					properties: [
						"nickname",
						"source_id",
						"alpha",
						"bravo",
						"charlie",
						"delta",
						"echo",
						"note",
						"form_name",
						"created_id",
					].map((name) => ({ name, label: proseText(name) })),
				},
				{
					name: "visit",
					properties: [
						"nickname",
						"source_id",
						"alpha",
						"bravo",
						"charlie",
						"delta",
						"echo",
						"note",
						"form_name",
						"created_id",
					].map((name) => ({ name, label: proseText(name) })),
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "nickname", header: "Nickname" },
					]),
					forms: [
						{
							name: "Edit",
							type: "followup",
							fields: [
								f({
									uuid: NAME,
									kind: "text",
									id: "nickname",
									label: proseText("Nickname"),
								}),
								f({
									uuid: REPEAT,
									kind: "repeat",
									id: "visits",
									label: proseText("Visits"),
									repeat_mode: "user_controlled",
									children: [
										f({
											kind: "text",
											id: "visit_note",
											label: proseText("Note"),
										}),
									],
								}),
							],
						},
					],
				},
			],
		},
		(draft) => {
			for (const form of Object.values(draft.forms))
				form.caseOperations = withOwnCase();
		},
	);
	const moduleUuid = doc.moduleOrder[0];
	assertAdmittedDoc(doc);
	return { doc, formUuid: doc.formOrder[moduleUuid][0] };
}

function createOperation(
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

function consumerOperation(
	patch: Partial<TargetedCaseOperation> = {},
): TargetedCaseOperation {
	return {
		uuid: CONSUMER,
		id: "tag_visit",
		action: "update",
		caseType: "visit",
		target: { kind: "op", opUuid: CREATE },
		writes: [{ property: "source_id", value: idOf(CREATE) }],
		...patch,
	};
}

function apply(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
): BlueprintDoc {
	assertAdmittedDoc(doc);
	const verdict = mutationCommitVerdict(
		doc,
		mutations.map((mutation) =>
			mutationSchema.parse(JSON.parse(JSON.stringify(mutation))),
		),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	return verdict.nextDoc;
}
function replay(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
): BlueprintDoc {
	return appliedBatch(doc, mutations).doc;
}

describe("case-operation mutation planning", () => {
	it("adds catalog prerequisites before the semantic form edit", () => {
		const { doc, formUuid } = fixture();
		const operation = createOperation({
			caseType: "message",
			writes: [{ property: "payload", value: term(literal("hello")) }],
		});
		const mutations = addCaseOperationMutations(doc, formUuid, operation);

		expect(mutations.map((mutation) => mutation.kind)).toEqual([
			"declareCaseType",
			"addCaseProperty",
			"updateForm",
		]);
		expect(mutations.at(-1)).toMatchObject({
			kind: "updateForm",
			caseOperationChange: { operation: "add", value: operation },
		});

		const next = apply(doc, mutations);
		expect(next.caseTypes?.find((type) => type.name === "message")).toEqual({
			name: "message",
			properties: [{ name: "payload", label: proseText("Payload") }],
		});
		expect(next.forms[formUuid].caseOperations).toHaveLength(2);
	});

	it("declares a shared write on both reachable types of an allocated case", () => {
		const { doc, formUuid } = fixture();
		const create = createOperation({
			caseType: "",
			typeExpression: ifExpr(
				eq(term(formField(NAME)), term(literal("home"))),
				term(literal("patient")),
				term(literal("visit")),
			),
		});
		const withCreate = apply(
			doc,
			addCaseOperationMutations(doc, formUuid, create),
		);
		const update = consumerOperation({
			writes: [{ property: "route_note", value: term(literal("Entered")) }],
		});
		const mutations = addCaseOperationMutations(withCreate, formUuid, update);
		expect(mutations).toEqual([
			...["patient", "visit"].map((caseType) => ({
				kind: "addCaseProperty",
				caseType,
				property: { name: "route_note", label: proseText("Route note") },
			})),
			expect.objectContaining({ kind: "updateForm" }),
		]);
		const saved = apply(withCreate, mutations);
		expect(saved.forms[formUuid].caseOperations).toContainEqual(update);

		const onlyVisit = {
			...update,
			writes: [{ property: "visit_region", value: term(literal("West")) }],
		};
		const edited = apply(
			saved,
			updateCaseOperationMutations(saved, formUuid, onlyVisit),
		);
		expect(
			edited.caseTypes
				?.filter(({ properties }) =>
					properties.some(({ name }) => name === "visit_region"),
				)
				.map(({ name }) => name),
		).toEqual(["patient", "visit"]);
	});

	it("scaffolds new writes on every type the selected record can keep", () => {
		let { doc, formUuid } = fixture();
		const retype: CaseOperation = {
			uuid: CREATE,
			id: "maybe_change_type",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			retype: "visit",
			retypeCondition: eq(term(formField(NAME)), term(literal("home"))),
		};
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(retype);
		});
		const update: CaseOperation = {
			uuid: CONSUMER,
			id: "review_selected_case",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			writes: [{ property: "route_note", value: term(literal("Entered")) }],
		};
		const saved = apply(doc, addCaseOperationMutations(doc, formUuid, update));
		const updated = apply(
			saved,
			updateCaseOperationMutations(saved, formUuid, {
				...update,
				writes: [{ property: "visit_region", value: term(literal("West")) }],
			}),
		);
		for (const type of ["patient", "visit"]) {
			expect(
				updated.caseTypes?.find(({ name }) => name === type)?.properties,
			).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ name: "route_note" }),
					expect.objectContaining({ name: "visit_region" }),
				]),
			);
		}
	});

	it("leaves an operation where it sits when an update only changes content", () => {
		let { doc, formUuid } = fixture();
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(
				createOperation(),
				consumerOperation(),
			);
		});
		const mutations = updateCaseOperationMutations(doc, formUuid, {
			...createOperation(),
			name: term(literal("Renamed")),
		});
		const next = apply(doc, mutations);
		expect(
			next.forms[formUuid].caseOperations?.map((operation) => operation.uuid),
		).toEqual([OWN, CREATE, CONSUMER]);
		expect(next.forms[formUuid].caseOperations?.[1].name).toEqual(
			term(literal("Renamed")),
		);
	});

	it("applies a cross-type retarget as one scalar patch and one reducer state", () => {
		let { doc, formUuid } = fixture();
		const create = createOperation();
		const consumer = consumerOperation();
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(create, consumer);
		});
		const desired: CaseOperation = {
			...consumer,
			caseType: "patient",
			target: { kind: "session" },
		};

		const mutations = updateCaseOperationMutations(doc, formUuid, desired);
		const operationUpdates = mutations.filter(
			(mutation) =>
				mutation.kind === "updateForm" &&
				mutation.caseOperationPatch?.operation === "update",
		);
		expect(operationUpdates).toHaveLength(1);
		expect(operationUpdates[0]).toMatchObject({
			caseOperationPatch: {
				operation: "update",
				uuid: CONSUMER,
				targetAction: "update",
				patch: {
					caseType: "patient",
					target: { kind: "session" },
				},
			},
		});

		const committed = apply(doc, mutations);
		expect(
			committed.forms[formUuid].caseOperations?.find(
				(operation) => operation.uuid === CONSUMER,
			),
		).toEqual(desired);
	});

	it("composes stale peer edits to different operation slots", () => {
		let { doc, formUuid } = fixture();
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(createOperation());
		});

		const rename = updateCaseOperationMutations(doc, formUuid, {
			...createOperation(),
			id: "create_encounter",
		});
		const changeName = updateCaseOperationMutations(doc, formUuid, {
			...createOperation(),
			name: term(literal("Encounter")),
		});

		expect(rename).toContainEqual(
			expect.objectContaining({
				kind: "updateForm",
				uuid: formUuid,
				patch: {},
				caseOperationPatch: {
					operation: "update",
					uuid: CREATE,
					targetAction: "create",
					patch: { id: "create_encounter" },
				},
			}),
		);
		expect(rename).toHaveLength(1);
		expect(rename[0]).not.toHaveProperty("caseOperationChange");
		expect(changeName).toContainEqual(
			expect.objectContaining({
				kind: "updateForm",
				uuid: formUuid,
				patch: {},
				caseOperationPatch: {
					operation: "update",
					uuid: CREATE,
					targetAction: "create",
					patch: { name: term(literal("Encounter")) },
				},
			}),
		);

		const next = apply(apply(doc, rename), changeName);
		expect(next.forms[formUuid].caseOperations?.[1]).toMatchObject({
			id: "create_encounter",
			name: term(literal("Encounter")),
		});
	});

	it("composes stale peer edits to different write slots", () => {
		let { doc, formUuid } = fixture();
		const original = consumerOperation({
			target: { kind: "expression", expr: term(literal("existing-visit")) },
			writes: [
				{ property: "source_id", value: term(literal("original")) },
				{ property: "note", value: term(literal("original")) },
			],
		});
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(original);
		});

		const sourceEdit = updateCaseOperationMutations(doc, formUuid, {
			...original,
			writes: [
				{ property: "source_id", value: term(literal("source edit")) },
				{ property: "note", value: term(literal("original")) },
			],
		});
		const noteEdit = updateCaseOperationMutations(doc, formUuid, {
			...original,
			writes: [
				{ property: "source_id", value: term(literal("original")) },
				{ property: "note", value: term(literal("note edit")) },
			],
		});

		expect(sourceEdit).toContainEqual(
			expect.objectContaining({
				kind: "updateForm",
				uuid: formUuid,
				patch: {},
				caseOperationPatch: {
					operation: "update-write",
					uuid: CONSUMER,
					key: { property: "source_id" },
					patch: { value: term(literal("source edit")) },
				},
			}),
		);
		expect(noteEdit).toContainEqual(
			expect.objectContaining({
				kind: "updateForm",
				uuid: formUuid,
				patch: {},
				caseOperationPatch: {
					operation: "update-write",
					uuid: CONSUMER,
					key: { property: "note" },
					patch: { value: term(literal("note edit")) },
				},
			}),
		);

		const next = apply(apply(doc, sourceEdit), noteEdit);
		expect(next.forms[formUuid].caseOperations?.[1].writes).toEqual([
			{ property: "source_id", value: term(literal("source edit")) },
			{ property: "note", value: term(literal("note edit")) },
		]);
	});

	it("keeps a peer link-type edit when a stale author unlinks it", () => {
		let { doc, formUuid } = fixture();
		const original = consumerOperation({
			links: [
				{
					identifier: "parent",
					targetType: "patient",
					target: {
						kind: "expression",
						expr: term(literal("case-id")),
					},
					relationship: "child",
				},
			],
		});
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(
				createOperation(),
				original,
			);
		});
		const originalLink = original.links?.[0];
		if (originalLink === undefined) throw new Error("link fixture missing");

		const peerTypeEdit = updateCaseOperationMutations(doc, formUuid, {
			...original,
			links: [{ ...originalLink, targetType: "visit" }],
		});
		const staleUnlink = updateCaseOperationMutations(doc, formUuid, {
			...original,
			links: [{ ...originalLink, target: null }],
		});

		expect(staleUnlink).toContainEqual(
			expect.objectContaining({
				caseOperationPatch: {
					operation: "update-link",
					uuid: CONSUMER,
					identifier: "parent",
					patch: { target: null },
				},
			}),
		);

		const next = apply(apply(doc, peerTypeEdit), staleUnlink);
		expect(
			next.forms[formUuid].caseOperations?.find(
				(operation) => operation.uuid === CONSUMER,
			)?.links,
		).toEqual([
			{
				...originalLink,
				targetType: "visit",
				target: null,
			},
		]);

		const fresh = apply(doc, peerTypeEdit);
		const plan = planCaseOperationUpdate(
			fresh,
			formUuid,
			{
				...original,
				links: [{ ...originalLink, target: null }],
			},
			original,
		);
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(
			apply(fresh, plan.mutations).forms[formUuid].caseOperations?.find(
				(operation) => operation.uuid === CONSUMER,
			)?.links,
		).toEqual([
			{
				...originalLink,
				targetType: "visit",
				target: null,
			},
		]);
	});

	it("saves and clears the question that chooses an existing link's relationship", () => {
		let { doc, formUuid } = fixture();
		const link = {
			identifier: "parent",
			targetType: "patient",
			target: { kind: "expression" as const, expr: term(literal("case-id")) },
			relationship: "child" as const,
		};
		const plain = createOperation({ links: [link] });
		const asked = createOperation({
			links: [{ ...link, relationshipQuestion: NAME }],
		});
		const linkPatch = (mutations: readonly Mutation[]) =>
			mutations.flatMap((mutation) =>
				"caseOperationPatch" in mutation &&
				mutation.caseOperationPatch?.operation === "update-link"
					? [mutation.caseOperationPatch.patch]
					: [],
			);
		const linksAfter = (from: BlueprintDoc, mutations: readonly Mutation[]) =>
			replay(from, mutations).forms[formUuid].caseOperations?.find(
				(operation) => operation.uuid === CREATE,
			)?.links;

		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(plain);
		});
		const saving = actualplanCaseOperationUpdate(doc, formUuid, asked);
		expect(saving.ok).toBe(true);
		if (!saving.ok) return;
		expect(linkPatch(saving.mutations)).toEqual([
			{ relationshipQuestion: NAME },
		]);
		expect(linksAfter(doc, saving.mutations)).toEqual([
			{ ...link, relationshipQuestion: NAME },
		]);

		const withQuestion = produce(doc, (draft) => {
			draft.forms[formUuid].caseOperations = withOwnCase(asked);
		});
		const clearing = actualplanCaseOperationUpdate(
			withQuestion,
			formUuid,
			createOperation({ links: [{ ...link, relationship: "extension" }] }),
		);
		expect(clearing.ok).toBe(true);
		if (!clearing.ok) return;
		expect(linkPatch(clearing.mutations)).toEqual([
			{ relationship: "extension", relationshipQuestion: null },
		]);
		expect(linksAfter(withQuestion, clearing.mutations)).toEqual([
			{ ...link, relationship: "extension" },
		]);
	});

	it("rejects removal and reordering while later references depend on a create", () => {
		let { doc, formUuid } = fixture();
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(
				createOperation(),
				consumerOperation(),
			);
		});

		// An `id-of` edge, so the refusal reports itself as a reference one and
		// the review layer has slots to name.
		expect(removeCaseOperationMutation(doc, formUuid, CREATE)).toEqual({
			ok: false,
			reason: "dependent-reference",
			dependencyKind: "reference",
			dependentUuids: [CONSUMER],
		});
		expect(moveCaseOperationMutation(doc, formUuid, CREATE, 2)).toEqual({
			ok: false,
			reason: "dependent-reference",
			dependencyKind: "reference",
			dependentUuids: [CONSUMER],
		});
		expect(moveCaseOperationMutation(doc, formUuid, CONSUMER, 1)).toEqual({
			ok: false,
			reason: "dependent-reference",
			dependencyKind: "reference",
			dependentUuids: [CONSUMER],
		});
	});

	it("treats an ordered retype as a dependency of later same-target operations", () => {
		let { doc, formUuid } = fixture();
		const retype: CaseOperation = {
			uuid: CONSUMER,
			id: "retype_visit",
			action: "update",
			caseType: "visit",
			target: { kind: "op", opUuid: CREATE },
			retype: "patient",
		};
		const later: CaseOperation = {
			uuid: OTHER,
			id: "update_retyped_visit",
			action: "update",
			caseType: "patient",
			target: { kind: "op", opUuid: CREATE },
		};
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(
				createOperation(),
				retype,
				later,
			);
		});

		// Nothing holds an `id-of` edge to the retype — what `later` depends on
		// is the TYPE it leaves behind, and the refusal has to say so or the
		// review layer has nothing it can find.
		expect(removeCaseOperationMutation(doc, formUuid, CONSUMER)).toEqual({
			ok: false,
			reason: "dependent-reference",
			dependencyKind: "target-type",
			dependentUuids: [OTHER],
		});
		expect(moveCaseOperationMutation(doc, formUuid, CONSUMER, 3)).toEqual({
			ok: false,
			reason: "dependent-reference",
			dependencyKind: "target-type",
			dependentUuids: [OTHER],
		});
	});

	it("rejects a move that introduces a possible runtime alias after retype", () => {
		let { doc, formUuid } = fixture();
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(
				{
					uuid: CONSUMER,
					id: "update_runtime_patient",
					action: "update",
					caseType: "patient",
					target: { kind: "expression", expr: term(formField(NAME)) },
				},
				{
					uuid: OTHER,
					id: "retype_session_patient",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					retype: "visit",
				},
			);
		});

		expect(moveCaseOperationMutation(doc, formUuid, OTHER, 1)).toEqual({
			ok: false,
			reason: "dependent-reference",
			dependencyKind: "target-type",
			dependentUuids: [CONSUMER],
		});
	});

	it("moves independent operations with an identity anchor", () => {
		let { doc, formUuid } = fixture();
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(
				createOperation(),
				consumerOperation(),
				{
					uuid: OTHER,
					id: "update_patient",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
				},
			);
		});
		const plan = moveCaseOperationMutation(doc, formUuid, OTHER, 1);
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		const next = apply(doc, plan.mutations);
		expect(
			orderedCaseOperations(next.forms[formUuid]).map(
				(operation) => operation.uuid,
			),
		).toEqual([OWN, OTHER, CREATE, CONSUMER]);
	});

	it("plans nothing for a move to where the operation already is", () => {
		let { doc, formUuid } = fixture();
		const current = createOperation();
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(
				current,
				consumerOperation(),
			);
		});

		expect(moveCaseOperationMutation(doc, formUuid, current.uuid, 1)).toEqual({
			ok: true,
			mutations: [],
		});
	});

	it("rejects a move across multiplicity scopes when the wire cannot preserve it", () => {
		let { doc, formUuid } = fixture();
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(
				{
					uuid: OTHER,
					id: "update_patient",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
				},
				createOperation({ forEach: { repeat: REPEAT } }),
			);
		});

		expect(moveCaseOperationMutation(doc, formUuid, OTHER, 2)).toEqual({
			ok: false,
			reason: "execution-order",
			dependentUuids: [OTHER],
		});
	});

	it("moves a create with either an authored or generated key after an update", () => {
		let { doc, formUuid } = fixture();
		const updatePatient: CaseOperation = {
			uuid: OTHER,
			id: "update_patient",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
		};
		for (const create of [
			createOperation({
				caseType: "patient",
				target: { kind: "new", idFrom: NAME },
			}),
			createOperation(),
		]) {
			doc = editDoc(doc, (doc) => {
				doc.forms[formUuid].caseOperations = withOwnCase(create, updatePatient);
			});
			const move = moveCaseOperationMutation(doc, formUuid, CREATE, 2);
			if (!move.ok) throw new Error(JSON.stringify(move));
			const moved = replay(doc, move.mutations);
			expect(moved.forms[formUuid].caseOperations?.slice(1)).toEqual([
				updatePatient,
				create,
			]);
		}
	});
});

// The Builder translates a visible destination index into a stable UUID
// anchor; the committed result must land at the requested destination.
describe("case-operation move lands at the rank it asserts", () => {
	const RANKED = [
		testUuid("aaaaaaaa-0000-4000-8000-000000000001"),
		testUuid("aaaaaaaa-0000-4000-8000-000000000002"),
		testUuid("aaaaaaaa-0000-4000-8000-000000000003"),
		testUuid("aaaaaaaa-0000-4000-8000-000000000004"),
	];

	/** An independent session update — nothing here constrains execution order. */
	function ranked(index: number): CaseOperation {
		return {
			uuid: RANKED[index],
			id: `update_patient_${index}`,
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
		};
	}

	function docWith(count: number) {
		const { doc, formUuid } = fixture();
		return {
			doc: editDoc(doc, (doc) => {
				doc.forms[formUuid].caseOperations = withOwnCase(
					...Array.from({ length: count }, (_, index) => ranked(index)),
				);
			}),
			formUuid,
		};
	}

	function landedIndex(
		doc: BlueprintDoc,
		formUuid: ReturnType<typeof testUuid>,
		uuid: ReturnType<typeof testUuid>,
		mutations: readonly Mutation[],
	): number {
		return orderedCaseOperations(
			apply(doc, mutations).forms[formUuid],
		).findIndex((operation) => operation.uuid === uuid);
	}

	it("drops the first operation inward, and the fence agrees", () => {
		const { doc, formUuid } = docWith(4);
		const plan = moveCaseOperationMutation(doc, formUuid, RANKED[0], 2);
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(landedIndex(doc, formUuid, RANKED[0], plan.mutations)).toBe(2);
		expect(mutationTargetsInvalid(doc, [...plan.mutations])).toBe(false);
	});

	it("moves an operation up out of the middle", () => {
		const { doc, formUuid } = docWith(3);
		const plan = moveCaseOperationMutation(doc, formUuid, RANKED[2], 2);
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(landedIndex(doc, formUuid, RANKED[2], plan.mutations)).toBe(2);
		expect(mutationTargetsInvalid(doc, [...plan.mutations])).toBe(false);
	});

	it("lifts the last operation one place (keyboard reorder)", () => {
		const { doc, formUuid } = docWith(4);
		const plan = moveCaseOperationMutation(doc, formUuid, RANKED[3], 3);
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(landedIndex(doc, formUuid, RANKED[3], plan.mutations)).toBe(3);
		expect(mutationTargetsInvalid(doc, [...plan.mutations])).toBe(false);
	});

	it("lands at EVERY destination of the form", () => {
		const { doc, formUuid } = docWith(4);
		const ordered = orderedCaseOperations(doc.forms[formUuid]);
		const currentIndex = ordered.findIndex(
			(operation) => operation.uuid === RANKED[1],
		);
		// Index 0 is the form's own case, which nothing moves above.
		expect(
			moveCaseOperationMutation(doc, formUuid, RANKED[1], 0),
		).toMatchObject({ ok: false, reason: "own-first" });
		for (let index = 1; index < ordered.length; index++) {
			const plan = moveCaseOperationMutation(doc, formUuid, RANKED[1], index);
			expect(plan.ok).toBe(true);
			if (!plan.ok) return;
			if (index === currentIndex) {
				// Already there: no authoritative event, and no undo entry.
				expect(plan.mutations).toEqual([]);
			}
			expect(landedIndex(doc, formUuid, RANKED[1], plan.mutations)).toBe(index);
			expect(mutationTargetsInvalid(doc, [...plan.mutations])).toBe(false);
		}
	});

	it("adds an operation at a requested index", () => {
		const { doc, formUuid } = docWith(3);
		const mutations = addCaseOperationMutations(doc, formUuid, ranked(3), 2);
		expect(landedIndex(doc, formUuid, RANKED[3], mutations)).toBe(2);
		expect(mutationTargetsInvalid(doc, [...mutations])).toBe(false);
	});
});

describe("case-operation builder choice verdict", () => {
	it("rejects a target/type mismatch and accepts the action reshape that fixes both", () => {
		let { doc, formUuid } = fixture();
		const create = createOperation();
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(create);
		});

		expect(
			caseOperationEditVerdict(doc, formUuid, {
				...create,
				action: "update",
				target: { kind: "session" },
				name: undefined,
			}),
		).toMatchObject({ ok: false });
		expect(
			caseOperationEditVerdict(doc, formUuid, {
				...create,
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				name: undefined,
			}),
		).toEqual({ ok: true });
	});

	it("rejects a retype choice that strands a later same-case consumer", () => {
		let { doc, formUuid } = fixture();
		const retype: CaseOperation = {
			uuid: CONSUMER,
			id: "retype_patient",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			retype: "visit",
		};
		const later: CaseOperation = {
			uuid: OTHER,
			id: "update_visit",
			action: "update",
			caseType: "visit",
			target: { kind: "session" },
		};
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(retype, later);
		});

		const clear = { ...retype, retype: undefined };
		const refused = caseOperationEditVerdict(doc, formUuid, clear);
		expect(refused).toMatchObject({ ok: false });
		expect(caseOperationEditVerdict(doc, formUuid, { ...clear })).toBe(refused);
		const removed = { ...retype };
		delete removed.retype;
		expect(caseOperationEditVerdict(doc, formUuid, removed)).toMatchObject({
			ok: false,
		});
		expect(caseOperationEditVerdict(doc, formUuid, retype)).toEqual({
			ok: true,
		});
	});

	it("keeps a declared link type independently of the chosen case ID", () => {
		let { doc, formUuid } = fixture();
		const create = createOperation();
		const updater: CaseOperation = {
			uuid: OTHER,
			id: "update_patient",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			links: [
				{
					identifier: "visit",
					targetType: "visit",
					target: { kind: "op", opUuid: CREATE },
					relationship: "child",
				},
			],
		};
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(create, updater);
		});

		expect(caseOperationEditVerdict(doc, formUuid, updater)).toEqual({
			ok: true,
		});
		const link = updater.links?.[0];
		if (link === undefined) throw new Error("fixture link missing");
		const changed = { ...updater, links: [{ ...link, targetType: "patient" }] };
		expect(caseOperationEditVerdict(doc, formUuid, changed)).toEqual({
			ok: true,
		});
		const persisted = apply(
			doc,
			updateCaseOperationMutations(doc, formUuid, changed),
		);
		expect(
			persisted.forms[formUuid].caseOperations?.find(
				({ uuid }) => uuid === OTHER,
			)?.links,
		).toEqual([{ ...link, targetType: "patient" }]);
	});

	it("allows keying a generated create after an earlier non-create effect", () => {
		let { doc, formUuid } = fixture();
		const earlier: CaseOperation = {
			uuid: OTHER,
			id: "update_patient",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
		};
		const generated = createOperation();
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(earlier, generated);
		});

		expect(caseOperationEditVerdict(doc, formUuid, generated)).toEqual({
			ok: true,
		});
		const keyed: TargetedCaseOperation = {
			...generated,
			target: { kind: "new" as const, idFrom: NAME },
		};
		expect(caseOperationEditVerdict(doc, formUuid, keyed)).toEqual({
			ok: true,
		});
	});

	it("rejects repeating a create when a later root operation consumes it", () => {
		let { doc, formUuid } = fixture();
		const create = createOperation();
		const consumer = consumerOperation();
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase(create, consumer);
		});

		expect(caseOperationEditVerdict(doc, formUuid, create)).toEqual({
			ok: true,
		});
		expect(
			caseOperationEditVerdict(doc, formUuid, {
				...create,
				forEach: { repeat: REPEAT },
			}),
		).toMatchObject({
			ok: false,
			reason: expect.stringMatching(/repeat|iteration/i),
		});
	});
});

describe("case-operation persistence and reference participation", () => {
	it("admits action-only scalar changes and refuses identity changes or empty child patches", () => {
		const { formUuid } = fixture();
		const update = (caseOperationPatch: unknown) => ({
			kind: "updateForm",
			uuid: formUuid,
			patch: {},
			caseOperationPatch,
		});
		expect(
			mutationSchema.safeParse(
				update({
					operation: "update",
					uuid: CREATE,
					targetAction: "create",
					patch: { id: "new_id" },
				}),
			).success,
		).toBe(true);
		expect(
			mutationSchema.safeParse(
				update({
					operation: "update",
					uuid: CREATE,
					targetAction: "update",
					patch: {},
				}),
			).success,
		).toBe(true);
		for (const patch of [{ uuid: OTHER }]) {
			expect(
				mutationSchema.safeParse(
					update({
						operation: "update",
						uuid: CREATE,
						targetAction: "create",
						patch,
					}),
				).success,
			).toBe(false);
		}
		expect(
			mutationSchema.safeParse(
				update({
					operation: "update-write",
					uuid: CREATE,
					key: { property: "source_id" },
					patch: {},
				}),
			).success,
		).toBe(false);
		expect(
			mutationSchema.safeParse(
				update({
					operation: "update-link",
					uuid: CREATE,
					identifier: "parent",
					patch: {},
				}),
			).success,
		).toBe(false);
	});

	it("diffs add/update/move/remove as final updateForm payloads and replays over JSON", () => {
		const { doc: prev, formUuid } = fixture();
		const next = produce(prev, (draft) => {
			draft.forms[formUuid].caseOperations = withOwnCase(
				createOperation(),
				consumerOperation({
					caseType: "patient",
					target: { kind: "session" },
					writes: [
						{ property: "source_id", value: term(literal("independent")) },
					],
				}),
			);
		});
		const addDiff = diffDocsToMutations(prev, next);
		expect(
			addDiff.filter(
				(mutation) =>
					mutation.kind === "updateForm" &&
					mutation.caseOperationChange !== undefined,
			),
		).toHaveLength(2);

		const parsed = JSON.parse(JSON.stringify(addDiff)).map(
			(mutation: unknown) => mutationSchema.parse(mutation),
		) as Mutation[];
		const replayed = apply(prev, parsed);
		expect(toPersistableDoc(replayed)).toEqual(toPersistableDoc(next));

		const changed = produce(next, (draft) => {
			const [own, ...operations] = draft.forms[formUuid].caseOperations ?? [];
			operations[0].name = term(literal("Visit record"));
			draft.forms[formUuid].caseOperations = [own, ...operations.reverse()];
		});
		expect(
			toPersistableDoc(apply(next, diffDocsToMutations(next, changed))),
		).toEqual(toPersistableDoc(changed));
		const changeKinds = diffDocsToMutations(next, changed)
			.filter(
				(mutation) =>
					mutation.kind === "updateForm" &&
					(mutation.caseOperationPatch !== undefined ||
						mutation.caseOperationChange !== undefined),
			)
			.map(
				(mutation) =>
					mutation.kind === "updateForm" &&
					(mutation.caseOperationPatch?.operation ??
						mutation.caseOperationChange?.operation),
			);
		expect(changeKinds).toEqual(["update", "move"]);
		expect(
			diffDocsToMutations(next, changed).find(
				(mutation) =>
					mutation.kind === "updateForm" &&
					mutation.caseOperationPatch?.operation === "update",
			),
		).toMatchObject({
			caseOperationPatch: {
				operation: "update",
				uuid: CREATE,
				patch: { name: term(literal("Visit record")) },
			},
		});

		const removed = produce(changed, (draft) => {
			draft.forms[formUuid].caseOperations = withOwnCase(
				...(draft.forms[formUuid].caseOperations ?? []).slice(1, 2),
			);
		});
		expect(
			diffDocsToMutations(changed, removed).some(
				(mutation) =>
					mutation.kind === "updateForm" &&
					mutation.caseOperationChange?.operation === "remove",
			),
		).toBe(true);

		expect(
			toPersistableDoc(apply(changed, diffDocsToMutations(changed, removed))),
		).toEqual(toPersistableDoc(removed));
		const reordered = produce(next, (draft) => {
			const [own, ...operations] = draft.forms[formUuid].caseOperations ?? [];
			draft.forms[formUuid].caseOperations = [own, ...operations.reverse()];
		});
		const reorderDiff = diffDocsToMutations(next, reordered);
		expect(toPersistableDoc(apply(next, reorderDiff))).toEqual(
			toPersistableDoc(reordered),
		);
	});

	it("keeps stale update and move patches reducer-no-op when identity is absent", () => {
		const { doc, formUuid } = fixture();
		const before = toPersistableDoc(doc);
		const after = replay(doc, [
			{
				kind: "updateForm",
				uuid: formUuid,
				patch: {},
				caseOperationPatch: {
					operation: "update",
					uuid: CREATE,
					targetAction: "create",
					patch: { id: "still_absent" },
				},
			},
			{
				kind: "updateForm",
				uuid: formUuid,
				patch: {},
				caseOperationPatch: {
					operation: "move",
					uuid: CREATE,
					after: null,
				},
			},
		]);
		expect(toPersistableDoc(after)).toEqual(before);
	});

	it("indexes every operation identity/expression edge and writer declaration", () => {
		let { doc, formUuid } = fixture();
		doc = editDoc(doc, (doc) => {
			const visit = doc.caseTypes?.find((type) => type.name === "visit");
			if (!visit) throw new Error("missing visit");
			visit.parent_type = "patient";
			doc.forms[formUuid].caseOperations = withOwnCase(
				createOperation({ forEach: { repeat: REPEAT } }),
				consumerOperation({
					forEach: { repeat: REPEAT },
					condition: exists(subcasePath("parent", "visit")),
					writes: [
						{
							property: "source_id",
							value: term(prop("patient", "nickname")),
						},
						{ property: "form_name", value: term(formField(NAME)) },
						{ property: "created_id", value: idOf(CREATE) },
					],
					links: [
						{
							identifier: "parent",
							targetType: "patient",
							target: { kind: "session" },
							relationship: "child",
						},
					],
				}),
			);
		});
		assertAdmittedDoc(doc);

		expect(
			referencingSlotsOf(doc, entityTargetKey(CREATE)).get(formUuid),
		).toEqual(
			expect.arrayContaining([
				"case_operation_target_op",
				"case_operation_write_value",
			]),
		);
		expect(
			referencingSlotsOf(doc, entityTargetKey(REPEAT)).get(formUuid),
		).toContain("case_operation_repeat");
		expect(
			referencingSlotsOf(doc, entityTargetKey(NAME)).get(formUuid),
		).toContain("case_operation_write_value");
		expect(
			referencingSlotsOf(doc, caseTypeTargetKey("patient")).get(formUuid),
		).toEqual(expect.arrayContaining(["case_operation_link_target_type"]));
		expect(
			referencingSlotsOf(doc, caseTypeTargetKey("visit")).get(formUuid),
		).toContain("case_operation_condition");
		expect(
			referencingSlotsOf(doc, casePropertyTargetKey("patient", "nickname")).get(
				formUuid,
			),
		).toContain("case_operation_write_value");
		expect(
			referencingSlotsOf(doc, casePropertyTargetKey("visit", "source_id")).get(
				formUuid,
			),
		).toContain("case_operation_write_property");
		expect(declarersOf(doc, "visit", "source_id")).toContain(formUuid);
	});

	it("renames a direct case write and protects a linked write that may reach several types", () => {
		let { doc, formUuid } = fixture();
		const direct = { property: "nickname", value: term(formField(NAME)) };
		const renamePatient: Mutation = {
			kind: "renameCaseProperties",
			referenceScope: "all" as const,
			renames: [{ caseType: "patient", from: "nickname", to: "display_name" }],
		};
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = [
				{ ...ownOperation(), writes: [direct] },
			];
		});
		const renamed = replay(doc, [renamePatient]);
		expect(renamed.forms[formUuid].caseOperations?.[0].writes).toEqual([
			{ ...direct, property: "display_name" },
		]);

		const withParent = produce(doc, (draft) => {
			const patient = draft.caseTypes?.find((type) => type.name === "patient");
			if (patient === undefined) throw new Error("fixture patient missing");
			patient.parent_type = "visit";
			patient.relationship = "child";
			draft.forms[formUuid].caseOperations?.[0].writes?.push({
				...direct,
				via: [{ identifier: "parent" }],
			});
		});
		for (const command of [
			renamePatient,
			{
				kind: "renameCaseProperties",
				referenceScope: "all",
				renames: [{ caseType: "visit", from: "nickname", to: "visit_name" }],
			},
		]) {
			const verdict = mutationCommitVerdict(
				withParent,
				[command],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (verdict.ok) throw new Error("Renamed only one end of a shared write");
			expect(verdict.nextDoc).toBe(withParent);
			expect(verdict.findings[0]).toMatchObject({
				code: "MUTATION_CASE_PROPERTY_RENAME_INVALID",
				message: expect.stringContaining(
					"saves “nickname” on whichever case the link reaches",
				),
				details: { reason: "shared-write-changes-meaning" },
			});
		}
		expect(withParent.forms[formUuid].caseOperations?.[0].writes).toEqual([
			direct,
			{ ...direct, via: [{ identifier: "parent" }] },
		]);
	});

	it("rewrites operation write keys and AST reads in a case-property rename", () => {
		let { doc, formUuid } = fixture();
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = withOwnCase({
				uuid: CONSUMER,
				id: "copy_name",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [
					{
						property: "nickname",
						value: term(prop("patient", "nickname")),
					},
				],
			});
		});
		const next = apply(doc, [
			{
				kind: "renameCaseProperties",
				referenceScope: "all" as const,
				renames: [
					{ caseType: "patient", from: "nickname", to: "display_name" },
				],
			},
		]);
		const write = next.forms[formUuid].caseOperations?.[1].writes?.[0];
		expect(write?.property).toBe("display_name");
		expect(write?.value).toEqual(term(prop("patient", "display_name")));
	});
});

// Writes and links are keyed collections, so pairing them up says nothing
// about their ORDER — that has to be compared separately, and it is intent
// like every other slot: honored when it differs from the snapshot the author
// saw, left alone when it does not.
describe("case-operation write and link order is intent", () => {
	function withWrites(properties: readonly string[]): CaseOperation {
		return {
			uuid: CONSUMER,
			id: "record_visit",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			writes: properties.map((property) => ({
				property,
				value: term(literal(property)),
			})),
		};
	}

	function withLinks(identifiers: readonly string[]): CaseOperation {
		return {
			uuid: CONSUMER,
			id: "record_visit",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			links: identifiers.map((identifier) => ({
				identifier,
				targetType: "patient",
				target: null,
				relationship: "child" as const,
			})),
		};
	}

	function docHolding(operation: CaseOperation) {
		const { doc, formUuid } = fixture();
		return {
			doc: editDoc(doc, (doc) => {
				doc.forms[formUuid].caseOperations = withOwnCase(operation);
			}),
			formUuid,
		};
	}

	function committed(
		doc: BlueprintDoc,
		formUuid: ReturnType<typeof testUuid>,
		mutations: readonly Mutation[],
	): CaseOperation | undefined {
		return apply(doc, mutations).forms[formUuid].caseOperations?.find(
			(operation) => operation.uuid === CONSUMER,
		);
	}

	it("honors a reorder that arrives together with an addition", () => {
		// The regression: comparing the two arrays' LENGTHS made this reorder
		// invisible, because the addition changed the length. The tool then
		// reported success for an order it had silently discarded.
		const { doc, formUuid } = docHolding(withWrites(["alpha", "bravo"]));
		const plan = planCaseOperationUpdate(
			doc,
			formUuid,
			withWrites(["bravo", "alpha", "charlie"]),
			withWrites(["alpha", "bravo"]),
		);
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(
			committed(doc, formUuid, plan.mutations)?.writes?.map(
				(write) => write.property,
			),
		).toEqual(["bravo", "alpha", "charlie"]);
	});

	it("leaves a peer's reorder alone when the author never touched the order", () => {
		const authorSaw = withWrites(["alpha", "bravo", "charlie"]);
		// The peer reordered while the author was editing alpha's value.
		const { doc, formUuid } = docHolding(
			withWrites(["charlie", "alpha", "bravo"]),
		);
		const desired = withWrites(["alpha", "bravo", "charlie"]);
		desired.writes = desired.writes?.map((write) =>
			write.property === "alpha"
				? { ...write, value: term(literal("edited")) }
				: write,
		);

		const plan = planCaseOperationUpdate(doc, formUuid, desired, authorSaw);
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		const result = committed(doc, formUuid, plan.mutations);
		expect(result?.writes?.map((write) => write.property)).toEqual([
			"charlie",
			"alpha",
			"bravo",
		]);
		expect(
			result?.writes?.find((write) => write.property === "alpha")?.value,
		).toEqual(term(literal("edited")));
	});

	it("leaves a peer's insertion where the peer put it while reordering around it", () => {
		// The author saw [alpha, bravo] and swapped them. Between the snapshot
		// and the dispatch a peer inserted charlie FIRST. The author's intent
		// permutes the two slots they could see; charlie is not theirs to move,
		// and appending it would be the clobber this whole rule prevents.
		const { doc, formUuid } = docHolding(
			withWrites(["charlie", "alpha", "bravo"]),
		);
		const plan = planCaseOperationUpdate(
			doc,
			formUuid,
			withWrites(["bravo", "alpha"]),
			withWrites(["alpha", "bravo"]),
		);
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(
			committed(doc, formUuid, plan.mutations)?.writes?.map(
				(write) => write.property,
			),
		).toEqual(["charlie", "bravo", "alpha"]);
	});

	it("composes an add, a removal, a reorder, and a peer's insertion at once", () => {
		// Every moving part in one call. The author saw [alpha, bravo, charlie],
		// removed bravo, added delta, and ordered what was left [charlie,
		// delta, alpha]; a peer inserted echo at the FRONT meanwhile. Each half
		// has to survive whole: echo keeps index 0, and the author's order fills
		// the three slots their own members occupy.
		const { doc, formUuid } = docHolding(
			withWrites(["echo", "alpha", "bravo", "charlie"]),
		);
		const plan = planCaseOperationUpdate(
			doc,
			formUuid,
			withWrites(["charlie", "delta", "alpha"]),
			withWrites(["alpha", "bravo", "charlie"]),
		);
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(
			committed(doc, formUuid, plan.mutations)?.writes?.map(
				(write) => write.property,
			),
		).toEqual(["echo", "charlie", "delta", "alpha"]);
	});

	it("honors a link reorder that arrives together with an addition", () => {
		const { doc, formUuid } = docHolding(withLinks(["parent", "sibling"]));
		const plan = planCaseOperationUpdate(
			doc,
			formUuid,
			withLinks(["sibling", "parent", "guardian"]),
			withLinks(["parent", "sibling"]),
		);
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(
			committed(doc, formUuid, plan.mutations)?.links?.map(
				(link) => link.identifier,
			),
		).toEqual(["sibling", "parent", "guardian"]);
	});

	it("states its order unconditionally when the caller passes no snapshot", () => {
		// The tool surface has no snapshot, so `base` IS `current` there and
		// any order it states is intent by construction.
		const { doc, formUuid } = docHolding(
			withWrites(["alpha", "bravo", "charlie"]),
		);
		const mutations = updateCaseOperationMutations(
			doc,
			formUuid,
			withWrites(["charlie", "bravo", "alpha"]),
		);
		expect(
			committed(doc, formUuid, mutations)?.writes?.map(
				(write) => write.property,
			),
		).toEqual(["charlie", "bravo", "alpha"]);
	});
});
