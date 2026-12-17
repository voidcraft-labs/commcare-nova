/**
 * A case change read with getCaseOperations and sent back to
 * updateCaseOperation, the way a model edits one: through the published
 * grammar, the production call body, the authored projection and the commit
 * gate. A change brought in from CommCare HQ holds parts the strict input has
 * no place for (a create's type choice, a link's saved-ID flag, a write's
 * native leaf); the read names them under `readOnly`, so the change without
 * its address, placement and `readOnly` is accepted, and the held parts stay
 * stored.
 */
import { produce } from "immer";
import { expect, it } from "vitest";
import { z } from "zod";
import type {
	BlueprintDoc,
	BlueprintDocShape,
	CaseOperation,
} from "@/lib/domain";
import { eq, formField, literal, term } from "@/lib/domain/expression";
import { makeAuthoringHarness } from "../../__tests__/authoringHarness";
import { namedFormFixture } from "../../__tests__/namedFormFixture";

const operationsRead = z.object({
	operations: z.array(z.record(z.string(), z.unknown())),
});

function visitForm(doc: BlueprintDocShape) {
	const form = Object.values(doc.forms).find(
		(candidate) => candidate.name === "Visit",
	);
	if (form === undefined) throw new Error("Missing the visit form.");
	return form;
}

function operationNamed(doc: BlueprintDoc, id: string): CaseOperation {
	const operation = visitForm(doc).caseOperations?.find(
		(candidate) => candidate.id === id,
	);
	if (operation === undefined) throw new Error(`Missing case change ${id}.`);
	return operation;
}

/** An app whose Visit form holds two creates, an update and a close, each
 *  authored through the tools, then given the parts a bring-in holds. */
async function heldApp() {
	const authoring = makeAuthoringHarness(
		{},
		namedFormFixture([
			{
				name: "Households",
				caseType: "household",
				forms: [{ name: "Visit", type: "followup" }],
			},
		]),
	);
	const ok = async (name: string, input: unknown) => {
		const result = await authoring.call(name, input);
		expect(result, name).not.toHaveProperty("error");
		expect(result, name).not.toMatchObject({ ok: false });
		return result;
	};
	await ok("generateSchema", {
		caseTypes: [
			{
				name: "household",
				properties: [{ name: "note", label: "Note", data_type: "text" }],
			},
			{
				name: "visit",
				parent_type: "household",
				properties: [{ name: "note", label: "Note", data_type: "text" }],
			},
			{
				name: "followup",
				parent_type: "household",
				properties: [{ name: "note", label: "Note", data_type: "text" }],
			},
		],
	});
	await ok("addFields", {
		formUuid: "Visit",
		fields: [{ kind: "text", id: "kind", label: "Kind" }],
	});
	await ok("addCaseOperations", {
		formUuid: "Visit",
		operations: [
			{
				operation: {
					id: "make_visit",
					action: "create",
					caseType: "visit",
					target: { kind: "new" },
					name: "#form/kind",
					writes: [{ property: "note", value: "#form/kind" }],
				},
			},
			{
				operation: {
					id: "make_followup",
					action: "create",
					caseType: "followup",
					target: { kind: "new" },
					name: "#form/kind",
					links: [
						{
							identifier: "parent",
							targetType: "household",
							target: { kind: "session" },
							relationship: "child",
						},
					],
				},
			},
			{
				operation: {
					id: "note_household",
					action: "update",
					caseType: "household",
					target: { kind: "session" },
					writes: [{ property: "note", value: "#form/kind" }],
				},
			},
			{
				operation: {
					id: "close_household",
					action: "close",
					caseType: "household",
					target: { kind: "session" },
					writes: [{ property: "note", value: "#form/kind" }],
				},
			},
		],
	});
	const authored = authoring.currentDoc();
	const kind = Object.values(authored.fields).find(
		(field) => field.id === "kind",
	)?.uuid;
	if (kind === undefined) throw new Error("Missing the kind question.");
	const held = produce(authored, (draft) => {
		for (const operation of visitForm(draft).caseOperations ?? []) {
			if (operation.action === "own") continue;
			const write = operation.writes?.[0];
			if (write !== undefined) {
				write.nativeScalar = "raw";
				write.requiresPresentAnswer = true;
			}
			if (operation.id === "make_visit" && operation.action === "create")
				operation.typeChoice = {
					condition: eq(term(formField(kind)), term(literal("followup"))),
					otherwise: "followup",
				};
			if (operation.id === "make_followup") {
				// A saved-ID flag is a Save to Case block's, here at a path
				// HQ's form builder gave it rather than the one Nova derives.
				operation.placement = {
					kind: "save-to-case",
					path: ["hq_blocks", "followup"],
				};
				const link = operation.links?.[0];
				if (link !== undefined) link.keepTargetId = true;
			}
		}
	});
	return makeAuthoringHarness({}, held);
}

it("accepts every change it read back without its read-only parts, and keeps them", async () => {
	const h = await heldApp();
	const before = h.currentDoc();
	const { operations } = operationsRead.parse(
		await h.call("getCaseOperations", { formUuid: "Visit" }),
	);
	const byId = new Map(
		operations.map((operation) => [operation.id, operation]),
	);
	expect(byId.get("make_visit")?.readOnly).toEqual({
		typeChoice: expect.anything(),
		"writes.0.nativeScalar": "raw",
		"writes.0.requiresPresentAnswer": true,
	});
	expect(byId.get("make_followup")?.readOnly).toEqual({
		"links.0.keepTargetId": true,
	});
	for (const id of ["note_household", "close_household"])
		expect(byId.get(id)?.readOnly, id).toEqual({
			"writes.0.nativeScalar": "raw",
			"writes.0.requiresPresentAnswer": true,
		});

	for (const id of [
		"make_visit",
		"make_followup",
		"note_household",
		"close_household",
	]) {
		const read = byId.get(id);
		if (read === undefined) throw new Error(`The read left out ${id}.`);
		const {
			uuid,
			placement: _placement,
			placementKept: _placementKept,
			readOnly: _readOnly,
			...operation
		} = read;
		const result = await h.call("updateCaseOperation", {
			formUuid: "Visit",
			operationUuid: uuid,
			operation,
		});
		expect(result, id).not.toHaveProperty("error");
		expect(result, id).not.toMatchObject({ ok: false });
		expect(operationNamed(h.currentDoc(), id), id).toEqual(
			operationNamed(before, id),
		);
	}
});

it("keeps the held parts when a read change is edited and sent back", async () => {
	const h = await heldApp();
	const before = operationNamed(h.currentDoc(), "make_visit");
	const { operations } = operationsRead.parse(
		await h.call("getCaseOperations", { formUuid: "Visit" }),
	);
	const read = operations.find((operation) => operation.id === "make_visit");
	if (read === undefined) throw new Error("The read left out make_visit.");
	const {
		uuid,
		placement: _placement,
		placementKept: _placementKept,
		readOnly: _readOnly,
		...operation
	} = read;
	const result = await h.call("updateCaseOperation", {
		formUuid: "Visit",
		operationUuid: uuid,
		operation: { ...operation, name: "'Visit'" },
	});
	expect(result).not.toHaveProperty("error");
	expect(result).not.toMatchObject({ ok: false });
	expect(operationNamed(h.currentDoc(), "make_visit")).toEqual({
		...before,
		name: term(literal("Visit")),
	});
});
