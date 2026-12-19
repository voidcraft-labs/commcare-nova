/**
 * Every fact a case change or a calculated sort can hold is one a mutation can
 * write, and every edit to a case change either commits whole or is refused.
 *
 * Bringing changes in from CommCare HQ and undo both turn two documents into
 * a batch (`diffDocsToMutations`) and replay it; the plausible failure is a
 * stored fact no mutation carries, or one the reducer rewrites on its own, so
 * the replay quietly differs from the target. The other is a reducer that
 * skips one case-change patch while the rest of its batch applies, so the
 * commit reports success with the change left as it was.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import {
	evaluatePreparedMutationCandidate,
	mutationCommitVerdict,
	prepareMutationCandidate,
} from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { type Mutation, mutationSchema } from "@/lib/doc/types";
import type {
	BlueprintDoc,
	CalculatedSort,
	CaseOperation,
	CaseOperationLink,
	Uuid,
} from "@/lib/domain";
import { eq, literal, prop, term } from "@/lib/domain/expression/builders";
import { planCaseOperationUpdate } from "../caseOperationMutations";
import {
	holdFixture,
	OWN,
	read,
	saveToCase,
	U,
	UPDATE,
	update,
} from "./placementHoldFixture";

const HELD = saveToCase("nova_operations", "upd");
const SORT = U("calculated-sort");

function replay(from: BlueprintDoc, mutations: readonly Mutation[]) {
	const wire: unknown = JSON.parse(JSON.stringify(mutations));
	if (!Array.isArray(wire)) throw new Error("The diff is an array.");
	const prepared = prepareMutationCandidate(
		from,
		admitMutationBatch(wire.map((mutation) => mutationSchema.parse(mutation))),
	);
	expect(prepared.identityAdmissionIssue).toBeUndefined();
	expect(prepared.sequenceAdmissionIssue).toBeUndefined();
	expect(prepared.targetAdmissionIssue).toBeUndefined();
	expect(prepared.refusedMutation).toBeUndefined();
	return prepared.nextDoc;
}

/** Both directions of the diff replay exactly. */
function expectBothWays(from: BlueprintDoc, to: BlueprintDoc): void {
	expect(toPersistableDoc(replay(from, diffDocsToMutations(from, to)))).toEqual(
		toPersistableDoc(to),
	);
	expect(toPersistableDoc(replay(to, diffDocsToMutations(to, from)))).toEqual(
		toPersistableDoc(from),
	);
}

function withUpdate(
	doc: BlueprintDoc,
	formUuid: Uuid,
	edit: (operation: Record<string, unknown>) => void,
): BlueprintDoc {
	return produce(doc, (draft) => {
		const operation = draft.forms[formUuid].caseOperations?.find(
			(op) => op.uuid === UPDATE,
		);
		if (operation === undefined) throw new Error("The fixture updates.");
		edit(operation as unknown as Record<string, unknown>);
	});
}

function operationOf(doc: BlueprintDoc, formUuid: Uuid): CaseOperation {
	const operation = doc.forms[formUuid].caseOperations?.find(
		(op) => op.uuid === UPDATE,
	);
	if (operation === undefined) throw new Error("The fixture updates.");
	return operation;
}

const linkTo = (
	target: CaseOperationLink["target"],
	extra: Partial<CaseOperationLink> = {},
): CaseOperationLink => ({
	identifier: "parent",
	targetType: "household",
	target,
	relationship: "child",
	...extra,
});

const NAMED_TARGET = {
	kind: "expression" as const,
	expr: read("name"),
};

/** The fixture's update, held in Save to Case with a rename (a text check)
 *  whose check type is calculated. */
function guardedUpdate(): CaseOperation[] {
	return [
		{ uuid: OWN, id: "patient", action: "own" } as CaseOperation,
		update({
			rename: read("name"),
			placement: HELD,
			guardTypeExpressions: [
				{ guard: "text", value: term(literal("patient")) },
			],
		} as Partial<CaseOperation>),
	];
}

function withSorts(doc: BlueprintDoc, sorts: CalculatedSort[]): BlueprintDoc {
	return produce(doc, (draft) => {
		const config = draft.modules[draft.moduleOrder[0]].caseListConfig;
		if (config === undefined) throw new Error("The fixture lists cases.");
		config.calculatedSorts = sorts;
	});
}

const sort = (extra: Partial<CalculatedSort>): CalculatedSort => ({
	uuid: SORT,
	expression: term(prop("patient", "age")),
	direction: "asc",
	priority: 0,
	...extra,
});

describe("diffDocsToMutations reproduces every fact a case change holds", () => {
	it("replays an explicit unlink and an unguarded lookup in both directions", () => {
		const { doc, formUuid } = holdFixture();
		const before = withUpdate(doc, formUuid, (op) => {
			op.links = [linkTo(null), linkTo(NAMED_TARGET, { identifier: "host" })];
		});
		const after = withUpdate(before, formUuid, (op) => {
			op.links = [
				linkTo(null, { targetType: "", nativeIndex: "empty" }),
				linkTo(NAMED_TARGET, { identifier: "host", nativeIndex: "lookup" }),
			];
		});
		expectBothWays(before, after);
	});

	it("a link's saved-ID flag on its own", () => {
		const { doc: from, formUuid } = holdFixture();
		const base = withUpdate(from, formUuid, (op) => {
			op.links = [linkTo(NAMED_TARGET)];
		});
		const kept = withUpdate(base, formUuid, (op) => {
			op.links = [linkTo(NAMED_TARGET, { keepTargetId: true })];
		});
		expectBothWays(base, kept);
	});

	it("replays a lookup type that changes independently of the saved label", () => {
		const { doc, formUuid } = holdFixture();
		const labeled = withUpdate(doc, formUuid, (op) => {
			op.placement = HELD;
			op.links = [linkTo(NAMED_TARGET, { nativeIndex: "lookup" })];
		});
		const changed = withUpdate(labeled, formUuid, (op) => {
			op.links = [
				linkTo(NAMED_TARGET, { nativeIndex: { lookupType: "patient" } }),
			];
		});
		expectBothWays(labeled, changed);
		const edit = planCaseOperationUpdate(changed, formUuid, {
			...operationOf(changed, formUuid),
			links: [linkTo(NAMED_TARGET, { targetType: "patient" })],
		} as CaseOperation);
		if (!edit.ok) throw new Error(edit.reason);
		expect(
			operationOf(replay(changed, edit.mutations), formUuid).links,
		).toEqual([
			linkTo(NAMED_TARGET, { targetType: "patient", nativeIndex: "lookup" }),
		]);
	});

	it("a target change that ends keeping the saved ID", () => {
		const { doc: from, formUuid } = holdFixture();
		const session = withUpdate(from, formUuid, (op) => {
			op.links = [linkTo({ kind: "session" })];
		});
		const named = withUpdate(from, formUuid, (op) => {
			op.links = [linkTo(NAMED_TARGET, { keepTargetId: true })];
		});
		expectBothWays(session, named);
	});

	it("a link's relationship question", () => {
		const { doc: from, formUuid } = holdFixture();
		const plain = withUpdate(from, formUuid, (op) => {
			op.links = [linkTo({ kind: "session" })];
		});
		const asked = withUpdate(from, formUuid, (op) => {
			op.links = [
				linkTo({ kind: "session" }, { relationshipQuestion: U("status") }),
			];
		});
		expectBothWays(plain, asked);
	});

	it("a guard's type calculation", () => {
		const { doc: from, formUuid } = holdFixture(undefined, guardedUpdate);
		const changed = withUpdate(from, formUuid, (op) => {
			op.guardTypeExpressions = [
				{ guard: "text", value: term(literal("kid")) },
			];
		});
		const absent = withUpdate(from, formUuid, (op) => {
			delete op.guardTypeExpressions;
		});
		expectBothWays(from, changed);
		expectBothWays(from, absent);
	});

	it("a create's kept name text, and a create becoming an update", () => {
		const create = (extra: Record<string, unknown>) => () => [
			{ uuid: OWN, id: "patient", action: "own" } as CaseOperation,
			{
				uuid: UPDATE,
				id: "upd",
				action: "create",
				caseType: "kid",
				target: { kind: "new" },
				name: read("name"),
				...extra,
			} as CaseOperation,
		];
		const { doc: plain, formUuid } = holdFixture(undefined, create({}));
		const kept = withUpdate(plain, formUuid, (op) => {
			op.keepNameText = true;
		});
		expectBothWays(plain, kept);
		const updated = withUpdate(kept, formUuid, (op) => {
			for (const key of Object.keys(op)) delete op[key];
			Object.assign(op, update());
		});
		expectBothWays(kept, updated);
	});

	it("a write that still requires its answer after its value changes", () => {
		const { doc: from, formUuid } = holdFixture(undefined, () => [
			{ uuid: OWN, id: "patient", action: "own" } as CaseOperation,
			update({
				writes: [
					{
						property: "outcome",
						value: read("status"),
						requiresPresentAnswer: true,
					},
				],
			}),
		]);
		const to = withUpdate(from, formUuid, (op) => {
			op.writes = [
				{
					property: "outcome",
					value: term(literal("done")),
					requiresPresentAnswer: true,
				},
			];
		});
		expectBothWays(from, to);
	});

	it("a create's type formulas when its primary type changes", () => {
		const create = (extra: Record<string, unknown>) => () => [
			{ uuid: OWN, id: "patient", action: "own" } as CaseOperation,
			{
				uuid: UPDATE,
				id: "upd",
				action: "create",
				caseType: "kid",
				target: { kind: "new" },
				name: read("name"),
				...extra,
			} as CaseOperation,
		];
		const typeLiteral = (value: string) => ({
			kind: "term" as const,
			term: { kind: "literal" as const, value },
		});
		for (const formula of [
			{
				typeChoice: {
					condition: eq(read("flag"), literal("yes")),
					otherwise: "pet",
				},
			},
			{
				typeCalculation: {
					kind: "concat",
					parts: [typeLiteral("ki"), typeLiteral("d")],
				},
			},
			{ typeExpression: read("name") },
		]) {
			const { doc: from, formUuid } = holdFixture(undefined, create(formula));
			const retyped = withUpdate(from, formUuid, (op) => {
				op.caseType = "household";
			});
			expectBothWays(from, retyped);
		}
	});

	it("an update with guard calculations becoming a close", () => {
		const { doc: from, formUuid } = holdFixture(undefined, guardedUpdate);
		const closed = withUpdate(from, formUuid, (op) => {
			op.action = "close";
			delete op.rename;
			delete op.guardTypeExpressions;
		});
		expect(
			toPersistableDoc(replay(from, diffDocsToMutations(from, closed))),
		).toEqual(toPersistableDoc(closed));
	});

	it("an update with links becoming a close", () => {
		const { doc: base, formUuid } = holdFixture();
		const from = withUpdate(base, formUuid, (op) => {
			op.links = [linkTo({ kind: "session" })];
		});
		const closed = withUpdate(from, formUuid, (op) => {
			op.action = "close";
			delete op.links;
		});
		expect(
			toPersistableDoc(replay(from, diffDocsToMutations(from, closed))),
		).toEqual(toPersistableDoc(closed));
	});

	it("a calculated sort's kept name", () => {
		const { doc } = holdFixture();
		expectBothWays(
			withSorts(doc, [sort({ inactiveLabel: "Age" })]),
			withSorts(doc, [sort({ inactiveLabel: "Years" })]),
		);
		expectBothWays(
			withSorts(doc, [sort({ label: "Age" })]),
			withSorts(doc, [sort({})]),
		);
		expectBothWays(
			withSorts(doc, [sort({ label: "Age" })]),
			withSorts(doc, [sort({ inactiveLabel: "Years" })]),
		);
	});
});

describe("a case-change edit commits whole or is refused", () => {
	it("keeps a blank label on an existing ID and requires a label for a new destination", () => {
		const { doc, formUuid } = holdFixture();
		const from = withUpdate(doc, formUuid, (op) => {
			op.placement = HELD;
			op.links = [linkTo(NAMED_TARGET, { targetType: "", keepTargetId: true })];
		});
		const edit = (link: CaseOperationLink) =>
			planCaseOperationUpdate(from, formUuid, {
				...operationOf(from, formUuid),
				links: [link],
			} as CaseOperation);
		const changed = linkTo(NAMED_TARGET, {
			targetType: "",
			relationship: "extension",
		});
		const keep = edit(changed);
		if (!keep.ok) throw new Error(keep.reason);
		expect(operationOf(replay(from, keep.mutations), formUuid).links).toEqual([
			{ ...changed, keepTargetId: true },
		]);
		const target = { kind: "expression" as const, expr: term(literal("new")) };
		expect(edit(linkTo(target, { targetType: "" })).ok).toBe(false);
		expect(edit(linkTo(target)).ok).toBe(true);
	});

	it("keeps a saved index across edits and drops it on a new target kind", () => {
		const { doc, formUuid } = holdFixture();
		const from = withUpdate(doc, formUuid, (op) => {
			op.placement = HELD;
			op.links = [
				linkTo(null, { targetType: "", nativeIndex: "empty" }),
				linkTo(NAMED_TARGET, { identifier: "host", nativeIndex: "lookup" }),
			];
		});
		const edit = (links: CaseOperationLink[]) =>
			planCaseOperationUpdate(from, formUuid, {
				...operationOf(from, formUuid),
				links,
			} as CaseOperation);
		const keep = edit([
			linkTo(null, { targetType: "", relationship: "extension" }),
			linkTo(NAMED_TARGET, { identifier: "host" }),
		]);
		if (!keep.ok) throw new Error(keep.reason);
		expect(operationOf(replay(from, keep.mutations), formUuid).links).toEqual([
			linkTo(null, {
				targetType: "",
				relationship: "extension",
				nativeIndex: "empty",
			}),
			linkTo(NAMED_TARGET, { identifier: "host", nativeIndex: "lookup" }),
		]);
		const targets = [
			linkTo(NAMED_TARGET),
			linkTo(null, { identifier: "host" }),
		];
		const replace = edit(targets);
		if (!replace.ok) throw new Error(replace.reason);
		expect(
			operationOf(replay(from, replace.mutations), formUuid).links,
		).toEqual(targets);
		expect(edit([linkTo(NAMED_TARGET, { targetType: "" })]).ok).toBe(false);
		expect(
			edit([linkTo(null, { identifier: "host", targetType: "" })]).ok,
		).toBe(false);
	});

	it("drops the type calculation and its references when an edit removes its check", () => {
		const { doc, formUuid } = holdFixture(undefined, guardedUpdate);
		const from = withUpdate(doc, formUuid, (op) => {
			op.guardTypeExpressions = [{ guard: "text", value: read("name") }];
		});
		const next = replay(from, [
			{
				kind: "updateForm",
				uuid: formUuid,
				patch: {},
				caseOperationPatch: {
					operation: "update",
					uuid: UPDATE,
					targetAction: "update",
					patch: { rename: null },
				},
			},
		]);
		const operation = operationOf(next, formUuid);
		expect(operation.action === "update" && operation.rename).toBe(undefined);
		expect(operation.guardTypeExpressions).toBeUndefined();
	});

	it("refuses the whole batch when a change would leave a required slot empty", () => {
		const { doc: from, formUuid } = holdFixture();
		const batch: Mutation[] = [
			{ kind: "renameForm", uuid: formUuid, newId: "renamed" },
			{
				kind: "updateForm",
				uuid: formUuid,
				patch: {},
				caseOperationPatch: {
					operation: "update",
					uuid: UPDATE,
					targetAction: "create",
					// A create needs a name and a new case; this patch gives neither.
					patch: { caseType: "kid" },
				},
			},
		];
		const prepared = prepareMutationCandidate(
			from,
			admitMutationBatch(batch.map((m) => mutationSchema.parse(m))),
		);
		expect(prepared.refusedMutation).toEqual({
			mutationIndex: 1,
			refusal: {
				refused: "case-operation-incomplete",
				formUuid,
				operationUuid: UPDATE,
			},
		});
		expect(prepared.nextDoc).toBe(from);
		const verdict = evaluatePreparedMutationCandidate(
			prepared,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(false);
		if (!verdict.ok)
			expect(verdict.findings.map((finding) => finding.code)).toEqual([
				"MUTATION_CASE_OPERATION_INCOMPLETE",
			]);
	});

	it("keeps the facts an editor cannot state when it edits the change", () => {
		const { doc: from, formUuid } = holdFixture(undefined, guardedUpdate);
		const held = operationOf(from, formUuid);
		// A tool states the change from its own input, which has no guard
		// type calculation.
		const { guardTypeExpressions: _unstated, ...stated } = held;
		const planned = planCaseOperationUpdate(from, formUuid, {
			...stated,
			condition: read("flag"),
		} as CaseOperation);
		if (!planned.ok) throw new Error(planned.reason);
		const next = operationOf(replay(from, planned.mutations), formUuid);
		expect(next.condition).toEqual(read("flag"));
		expect(next.guardTypeExpressions).toEqual(held.guardTypeExpressions);
	});

	it("keeps a worker-record link's saved ID across a relationship change, as its planner does", () => {
		const { doc: base, formUuid } = holdFixture();
		const from = withUpdate(base, formUuid, (op) => {
			op.links = [
				linkTo(
					{ kind: "worker-record" },
					{
						targetType: "commcare-user",
						keepTargetId: true,
					},
				),
			];
		});
		const before = operationOf(from, formUuid);
		const desired = {
			...before,
			links: [
				linkTo(
					{ kind: "worker-record" },
					{
						targetType: "commcare-user",
						relationship: "extension",
						keepTargetId: true,
					},
				),
			],
		} as CaseOperation;
		const planned = planCaseOperationUpdate(from, formUuid, desired, before);
		if (!planned.ok) throw new Error(planned.reason);
		const next = replay(from, planned.mutations);
		expect(operationOf(next, formUuid).links).toEqual(desired.links);
	});
});

describe("an editor's edit settles what it does not state, as the reducer does", () => {
	/** The update saves its answer only when the status question has one. */
	function answered() {
		return holdFixture(undefined, () => [
			{ uuid: OWN, id: "patient", action: "own" } as CaseOperation,
			update({
				writes: [
					{
						property: "outcome",
						value: read("status"),
						requiresPresentAnswer: true,
					},
				],
			}),
		]);
	}

	/** Plan the edit, run the commit gate on it, and replay it. */
	function commitEdit(
		doc: BlueprintDoc,
		formUuid: Uuid,
		desired: CaseOperation,
		base?: CaseOperation,
	): CaseOperation {
		const planned = planCaseOperationUpdate(doc, formUuid, desired, base);
		if (!planned.ok) throw new Error(planned.reason);
		const verdict = mutationCommitVerdict(
			doc,
			[...planned.mutations],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok ? [] : verdict.findings.map(({ code }) => code)).toEqual(
			[],
		);
		return operationOf(replay(doc, planned.mutations), formUuid);
	}

	it("the builder gives a present-answer write a calculated value", () => {
		const { doc, formUuid } = answered();
		const base = operationOf(doc, formUuid);
		const desired = {
			...base,
			writes: base.writes?.map((write) => ({
				...write,
				value: term(literal("done")),
			})),
		} as CaseOperation;
		expect(commitEdit(doc, formUuid, desired, base).writes).toEqual([
			{ property: "outcome", value: term(literal("done")) },
		]);
	});

	it("a tool gives a present-answer write a calculated value", () => {
		const { doc, formUuid } = answered();
		// A tool states the write from its own input, which has no presence
		// requirement.
		const desired = {
			...operationOf(doc, formUuid),
			writes: [{ property: "outcome", value: term(literal("done")) }],
		} as CaseOperation;
		expect(commitEdit(doc, formUuid, desired).writes).toEqual([
			{ property: "outcome", value: term(literal("done")) },
		]);
	});

	it("a present-answer write moved to another question keeps its requirement", () => {
		const { doc, formUuid } = answered();
		const base = operationOf(doc, formUuid);
		const desired = {
			...base,
			writes: base.writes?.map((write) => ({ ...write, value: read("name") })),
		} as CaseOperation;
		expect(commitEdit(doc, formUuid, desired, base).writes).toEqual([
			{
				property: "outcome",
				value: read("name"),
				requiresPresentAnswer: true,
			},
		]);
	});
});
