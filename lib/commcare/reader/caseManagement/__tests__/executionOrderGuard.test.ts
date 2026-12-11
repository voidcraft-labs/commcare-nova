/**
 * The reader's own guard over the order it holds a form's case changes in.
 *
 * Contract: a reading whose changes stand in an order the commit gate refuses
 * by scope (`CASE_OPERATION_EXECUTION_ORDER`, `lib/doc/caseOperationOrder.ts::
 * caseOperationWireOrderViolations`), with no other finding standing anywhere
 * in the form, is the reader's defect `gate-refusal-unplaced`, never a
 * document held with nothing said and never a finding under a manifest
 * entry; beside a finding standing in the form, the refusal is that
 * finding's. No probed source reaches that order: the reading sorts a form
 * with no case effect layout into the gate's scope order, a layout holds
 * every change, and a move across scopes is kept only where the moved order
 * prints the source more closely (`operationOrder.test.ts` holds every
 * probed family, an app made in CommCare HQ with an Advanced open's close
 * among them). So this test makes the gate refuse the reading's order
 * itself.
 *
 * The plausible failure: a refusal the reader names under no entry, or one
 * the reader hides by reporting a manifest entry no HQ shape reaches.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import type { BlueprintDoc, CaseOperation } from "@/lib/domain";
import { formField, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "../../index";

/** Whether the gate refuses the first change of every form by scope. */
const refusal = vi.hoisted(() => ({ forced: false }));

vi.mock("@/lib/doc/caseOperationOrder", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("@/lib/doc/caseOperationOrder")>();
	return {
		...original,
		caseOperationWireOrderViolations: (
			...args: Parameters<typeof original.caseOperationWireOrderViolations>
		) => {
			const found = original.caseOperationWireOrderViolations(...args);
			if (!refusal.forced) return found;
			const [, , operations = []] = args;
			const first = operations.find((one) => one.action !== "own");
			return first === undefined ? found : [first.uuid];
		},
	};
});

afterEach(() => {
	refusal.forced = false;
});

const NOTE = testUuid("guard-note");
const KIDS = testUuid("guard-kids");
const KID_NAME = testUuid("guard-kid-name");
const MADE = testUuid("guard-made");

function visitApp(): BlueprintDoc {
	const operations: CaseOperation[] = [
		{
			uuid: MADE,
			id: "made",
			action: "create",
			caseType: "patient",
			target: { kind: "new" },
			name: term(formField(NOTE)),
		} as CaseOperation,
		{
			uuid: testUuid("guard-kid"),
			id: "kid_score",
			action: "update",
			caseType: "patient",
			target: { kind: "op", opUuid: MADE },
			forEach: { repeat: KIDS },
			writes: [{ property: "score", value: term(formField(KID_NAME)) }],
		} as CaseOperation,
	];
	return buildDoc(
		{
			appId: "app-1",
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "score", label: proseText("Score"), data_type: "text" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							uuid: "guard-form",
							name: "Visit",
							type: "followup",
							fields: [
								f({ kind: "text", id: "note", uuid: NOTE }),
								f({
									kind: "repeat",
									id: "kids",
									uuid: KIDS,
									children: [
										f({ kind: "text", id: "kid_name", uuid: KID_NAME }),
									],
								}),
							],
						},
					],
				},
			],
		},
		(built) => {
			built.forms[testUuid("guard-form")] = {
				...built.forms[testUuid("guard-form")],
				caseOperations: operations,
			} as never;
		},
	);
}

describe("a reading whose case changes stand in an order the gate refuses", () => {
	it("reads the form whole where the gate admits its order", async () => {
		const outcome = readHqApp(await inputFor(exportedBody(visitApp())), {
			claims: "full",
		});
		expect(outcome.defects).toEqual([]);
		expect(outcome.kind).toBe("read");
	});

	// A finding standing elsewhere in the form already keeps it from being
	// held, and the order of a reading with a refused change may follow from
	// that change: the refusal belongs to the standing finding, not to the
	// reader. Here the second block names its case by a type it does not
	// hold, so a finding stands at the form, and the gate is made to refuse
	// the order at the first block.
	it("belongs to a finding standing elsewhere in the form, with no defect", async () => {
		const marker = 'vellum:case_type="patient"';
		const input = await inputFor(
			exportedBody(visitApp(), {
				xml: (xml) => {
					const at = xml.lastIndexOf(marker);
					if (at < 0) throw Error("The export names no patient block.");
					return `${xml.slice(0, at)}vellum:case_type="visit"${xml.slice(at + marker.length)}`;
				},
			}),
		);
		const plain = readHqApp(input, { claims: "full" });
		expect(plain.defects).toEqual([]);
		if (plain.kind === "read")
			throw Error("The block naming another type read whole.");
		const standing = plain.findings.map(({ code, place }) => ({ code, place }));
		expect(standing).toEqual([
			{
				code: "forms-and-case-writes/case-references-data-save-differing-from-that-computation",
				place: {
					kind: "form",
					menu: 0,
					form: 0,
					menuName: "Patients",
					name: "Visit",
				},
			},
		]);
		refusal.forced = true;
		const outcome = readHqApp(input, { claims: "full" });
		expect(outcome.defects).toEqual([]);
		if (outcome.kind === "read") throw Error("The refused order read whole.");
		expect(
			outcome.findings.map(({ code, place }) => ({ code, place })),
		).toEqual(standing);
	});

	it("is the reader's own defect, under no manifest entry", async () => {
		const input = await inputFor(exportedBody(visitApp()));
		refusal.forced = true;
		const outcome = readHqApp(input, { claims: "full" });
		expect(outcome.defects).toHaveLength(1);
		expect(outcome.defects[0]?.why).toContain(
			"Nova's commit gate refuses a case change Nova read from CommCare HQ under CASE_OPERATION_EXECUTION_ORDER,",
		);
		expect(outcome.kind).not.toBe("read");
		if (outcome.kind !== "read")
			expect(
				outcome.findings
					.map(({ code }) => code)
					.filter((code) => code.startsWith("questions/")),
			).toEqual([]);
	});
});
