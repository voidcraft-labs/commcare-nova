import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import {
	ENDPOINT_FORM,
	endpointWireFixture,
} from "@/lib/commcare/__tests__/endpointWireFixture";
import {
	authoredBlueprintIdentities,
	entryPointInventory,
	suggestEntryPointId,
} from "@/lib/domain";
import {
	mutationCommitVerdict,
	PendingEdits,
	prepareMutationCandidate,
} from "../commitVerdicts";
import { diffDocsToMutations } from "../diffDocsToMutations";
import {
	holdsEntryCaseCreations,
	planEntryPointAdd,
	planEntryPointUpdate,
	planFormEntryCaseCreations,
} from "../entryPointMutations";
import { entryPointRequirements } from "../entryPointProjection";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "../lookupReferences";
import { admitMutationBatch } from "../mutationAdmission";
import * as identityAdmission from "../mutationIdentityAdmission";
import * as sequenceAdmission from "../mutationSequenceAdmission";
import * as appReducers from "../mutations/app";
import { mutationTargetsInvalid } from "../mutationTargetAdmission";
import { type Mutation, mutationSchema } from "../types";
import { assertAdmittedDoc } from "./admittedDoc";

const fixture = () => {
	const doc = buildDoc({
		appName: "Links",
		modules: [
			{
				uuid: "module",
				name: "Visits",
				forms: [
					{
						uuid: "form",
						name: "Survey",
						type: "survey",
						fields: [{ kind: "text", id: "notes", label: "Notes" }],
					},
				],
			},
		],
	});
	assertAdmittedDoc(doc);
	return doc;
};
const target = {
	kind: "form",
	moduleUuid: testUuid("module"),
	formUuid: testUuid("form"),
} as const;
const entryPoint = { uuid: testUuid("endpoint"), id: "survey" };
const add: Mutation = { kind: "addEntryPoint", target, entryPoint };
const apply = (
	doc: ReturnType<typeof fixture>,
	mutations: readonly Mutation[],
) => {
	const verdict = mutationCommitVerdict(
		doc,
		mutations.map((m) => mutationSchema.parse(JSON.parse(JSON.stringify(m)))),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	return verdict.nextDoc;
};
describe("owned entry-point mutations", () => {
	it("checks the full batch once and dispatches only new commands as a private batch grows", () => {
		const doc = fixture();
		const name = (name: string) => ({ kind: "setAppName", name }) as const;
		const initial = admitMutationBatch([name("One"), add]);
		const change = {
			kind: "updateEntryPoint",
			entryPointUuid: entryPoint.uuid,
			patch: { id: "changed" },
		} as const;
		const all = admitMutationBatch([name("One"), add, name("Two"), change]);
		const writes = vi.spyOn(appReducers, "applyAppMutation");
		const identities = vi.spyOn(identityAdmission, "identityAdmissionIndex");
		const sequences = vi.spyOn(sequenceAdmission, "sequenceAdmissionIndex");
		try {
			const canonical = prepareMutationCandidate(doc, all);
			expect(canonical.nextDoc.forms[target.formUuid]?.entryPoint?.id).toBe(
				"changed",
			);
			expect(writes).toHaveBeenCalledTimes(2);
			expect(identities).toHaveBeenCalledTimes(1);
			expect(sequences).toHaveBeenCalledTimes(1);
			writes.mockClear();
			const { pending } = PendingEdits.restore(doc, initial);
			const stale = pending.prepare(
				admitMutationBatch([
					{ kind: "removeEntryPoint", entryPointUuid: entryPoint.uuid },
					change,
				]),
			);
			expect(stale.prepared.targetAdmissionIssue).toBe(true);
			expect(stale.pending).toBeUndefined();
			const staged = pending.prepare(admitMutationBatch([name("Two"), change]));
			expect(staged.prepared.nextDoc).toEqual(canonical.nextDoc);
			expect(writes).toHaveBeenCalledTimes(2);
			identities.mockClear();
			sequences.mockClear();
			writes.mockClear();
			let current = PendingEdits.restore(doc, admitMutationBatch([])).pending;
			for (const mutation of [name("One"), add, name("Two"), change]) {
				const step = current.prepare(admitMutationBatch([mutation]));
				if (!step.pending) throw new Error("Expected an admitted step");
				current = step.pending;
				if (mutation.kind === "updateEntryPoint")
					expect(step.prepared.nextDoc).toEqual(canonical.nextDoc);
			}
			expect(identities).toHaveBeenCalledTimes(1);
			expect(sequences).toHaveBeenCalledTimes(1);
			expect(writes).toHaveBeenCalledTimes(2);
		} finally {
			writes.mockRestore();
			identities.mockRestore();
			sequences.mockRestore();
		}
	});
	it("replays granular add, edit and reverse diff through JSON", () => {
		const doc = fixture(),
			added = apply(doc, [add]);
		const edited = apply(added, [
			{
				kind: "updateEntryPoint",
				entryPointUuid: entryPoint.uuid,
				patch: { id: "visit", ignoreDisplayConditions: true },
			},
		]);
		expect(entryPointInventory(edited)[0].entryPoint).toEqual({
			...entryPoint,
			id: "visit",
			ignoreDisplayConditions: true,
		});
		const diff = diffDocsToMutations(added, edited);
		expect(diff).toEqual([
			{
				kind: "updateEntryPoint",
				entryPointUuid: entryPoint.uuid,
				patch: { id: "visit", ignoreDisplayConditions: true },
			},
		]);
		expect(
			entryPointInventory(apply(edited, diffDocsToMutations(edited, doc))),
		).toEqual([]);
		expect(authoredBlueprintIdentities(added)).toContainEqual({
			uuid: entryPoint.uuid,
			kind: "entryPoint",
			ownerUuid: target.formUuid,
		});
		expect(suggestEntryPointId(added, target)).toBe("visits_survey");
	});
	it("refuses peer-deleted targets, singleton collisions and foreign owner references", () => {
		const doc = fixture();
		expect(mutationTargetsInvalid(doc, [add, add])).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "updateEntryPoint",
					entryPointUuid: entryPoint.uuid,
					patch: { id: "new" },
				},
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{ ...add, target: { ...target, moduleUuid: testUuid("foreign") } },
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				add,
				{ kind: "removeEntryPoint", entryPointUuid: entryPoint.uuid },
			]),
		).toBe(false);
	});
	it("tracks same-batch owner birth and deletion, and refuses identity reuse", () => {
		const doc = fixture();
		const born: Mutation = {
			kind: "addForm",
			moduleUuid: target.moduleUuid,
			form: {
				uuid: testUuid("born"),
				id: "born",
				name: "Born",
				type: "survey",
			},
		};
		expect(
			mutationTargetsInvalid(doc, [
				born,
				{ ...add, target: { ...target, formUuid: testUuid("born") } },
			]),
		).toBe(false);
		expect(
			mutationTargetsInvalid(doc, [
				add,
				{ kind: "removeForm", uuid: target.formUuid },
				{
					kind: "updateEntryPoint",
					entryPointUuid: entryPoint.uuid,
					patch: { id: "changed" },
				},
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{ ...add, entryPoint: { ...entryPoint, uuid: target.moduleUuid } },
			]),
		).toBe(true);
	});
	it("clears visibility bypass durably and refuses immutable UUID patches", () => {
		const doc = apply(fixture(), [
			{ ...add, entryPoint: { ...entryPoint, ignoreDisplayConditions: true } },
		]);
		const clear: Mutation = {
			kind: "updateEntryPoint",
			entryPointUuid: entryPoint.uuid,
			patch: { ignoreDisplayConditions: null },
		};
		const next = apply(doc, [JSON.parse(JSON.stringify(clear))]);
		expect(entryPointInventory(next)[0].entryPoint).toEqual(entryPoint);
		expect(
			mutationSchema.safeParse({
				kind: "updateEntryPoint",
				entryPointUuid: entryPoint.uuid,
				patch: { uuid: testUuid("other") },
			}).success,
		).toBe(false);
	});

	it("refuses raw generic slot writes and invalid or reused external IDs", () => {
		const doc = fixture();
		expect(
			mutationSchema.safeParse({
				kind: "updateForm",
				uuid: target.formUuid,
				patch: { entryPoint },
			}).success,
		).toBe(false);
		expect(
			mutationSchema.safeParse({
				kind: "updateModule",
				uuid: target.moduleUuid,
				patch: { caseListEntryPoint: entryPoint },
			}).success,
		).toBe(false);
		expect(
			planEntryPointAdd(doc, target, { ...entryPoint, id: " Bad ID " }),
		).toMatchObject({ ok: false });
		const added = apply(doc, [add]);
		expect(
			planEntryPointAdd(
				added,
				{ kind: "module", moduleUuid: target.moduleUuid },
				{ uuid: testUuid("second"), id: "survey" },
			),
		).toMatchObject({ ok: false });
		expect(
			planEntryPointUpdate(added, entryPoint.uuid, {
				ignoreDisplayConditions: null,
			}),
		).toMatchObject({ ok: true });
	});
});

describe("a form's chosen creation IDs, as an editor read them", () => {
	it("holds a brought-in list in HQ's typed order and repeats as the choice an editor read, and its edit writes frame order", () => {
		const fixture = endpointWireFixture("registration-supplied");
		const target = {
			kind: "form" as const,
			moduleUuid: fixture.moduleOrder[0],
			formUuid: ENDPOINT_FORM,
		};
		const own = fixture.forms[ENDPOINT_FORM].entryCaseCreations?.[0];
		if (own === undefined) throw new Error("Missing supplied creation");
		// HQ saves `function_datum_endpoints` as typed (`views/forms.py`
		// splits the comma list), so a repeat comes in as stored.
		const doc = editDoc(fixture, (doc) => {
			doc.forms[ENDPOINT_FORM].entryCaseCreations = [own, own];
		});
		assertAdmittedDoc(doc);
		const projection = entryPointRequirements(doc, target);
		if (!projection.available) throw new Error(projection.message);
		const read = projection.requiredCreations.map(
			(creation) => creation.operationUuid,
		);
		expect(read).toEqual([own]);
		expect(holdsEntryCaseCreations(doc, target, read)).toBe(true);
		expect(holdsEntryCaseCreations(doc, target, [])).toBe(false);
		const plan = planFormEntryCaseCreations(doc, target, []);
		expect(plan).toMatchObject({
			ok: true,
			mutations: [
				{
					kind: "updateForm",
					uuid: ENDPOINT_FORM,
					patch: { entryCaseCreations: null },
				},
			],
		});
	});
});
