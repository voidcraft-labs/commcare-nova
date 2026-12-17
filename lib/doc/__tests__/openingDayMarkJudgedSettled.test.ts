/**
 * A batch keeps the reading's mark on a write of the recorded opening day
 * only where the write needs it (`mutations/index.ts::caseWriteMarkClosing`),
 * and judges that need over a document that holds the write marked and one
 * that holds it unmarked (`caseWriteMark.ts::openingDayWriteNeedsMark`). The
 * need is read from the batch's settled end (`appliedBatch`), and each judged
 * document is made from it. A judged document must reach the expression
 * checker settled, or every answer the checker asks of it is derived again at
 * each ask (`lib/domain/answers.ts`).
 *
 * The test applies one batch as every commit does and looks at each document
 * the checker's slot context is asked over for the opening day's write.
 */
import { afterEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import {
	FORM,
	HELD,
	heldClosed,
} from "@/lib/doc/__tests__/heldReservedNameFixture";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { appliedBatch } from "@/lib/doc/mutations";
import { TargetAdmission } from "@/lib/doc/mutationTargetAdmission";
import {
	openingAssignment,
	openingAssignmentDigest,
} from "@/lib/doc/openingDayAssignment";
import type { Mutation } from "@/lib/doc/types";
import type { BlueprintDoc } from "@/lib/domain/blueprint";
import { caseWriteMarkFlips } from "@/lib/domain/caseWriteMark";
import {
	coalesce,
	eq,
	formField,
	literal,
	term,
	today,
} from "@/lib/domain/expression/builders";
import { inferExpressionTypes } from "@/lib/domain/expression/inference";
import * as slices from "@/lib/domain/formSlice";
import { isDeeplySettled } from "@/lib/domain/settled";
import { CASE_OPENED_DAY_PROPERTY } from "@/lib/domain/standardCaseProperties";

const judged = vi.hoisted(
	(): { checked: BlueprintDoc[]; inferred: BlueprintDoc[] } => ({
		checked: [],
		inferred: [],
	}),
);

vi.mock("@/lib/domain/answers", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/domain/answers")>();
	return {
		...actual,
		documentAnswer: (
			name: string,
			derive: (doc: BlueprintDoc) => unknown,
			options?: Parameters<typeof actual.documentAnswer>[2],
		) =>
			actual.documentAnswer(
				name,
				(doc) => {
					if (name === "expression inference") judged.inferred.push(doc);
					return derive(doc);
				},
				options,
			),
	};
});

vi.mock("@/lib/domain/expression/context", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/domain/expression/context")>();
	return {
		...actual,
		slotContext: (...args: Parameters<typeof actual.slotContext>) => {
			const [doc, slot] = args;
			if (
				slot.entity === "form" &&
				slot.slot === "case_operation_write_value" &&
				slot.member.property === CASE_OPENED_DAY_PROPERTY
			)
				judged.checked.push(doc);
			return actual.slotContext(...args);
		},
	};
});

function resetCounts() {
	judged.checked = [];
	judged.inferred = [];
}

afterEach(resetCounts);

/** The fixture with its held write saving a literal day to the recorded
 *  opening day, under the reading's mark: no question types the write, so
 *  its need is judged by checking the expression with and without the mark. */
function markedOpeningDay() {
	return editDoc(heldClosed(), (draft) => {
		const held = draft.forms[FORM]?.caseOperations?.find(
			({ uuid }) => uuid === HELD,
		);
		if (held === undefined) throw new Error("the fixture holds its write");
		held.writes = [
			{
				property: CASE_OPENED_DAY_PROPERTY,
				reservedName: true,
				value: term(literal("2024-01-01")),
			},
		];
	});
}

it("judges a marked opening-day write over settled documents inside a commit", () => {
	const doc = markedOpeningDay();
	const next = appliedBatch(doc, [
		{ kind: "renameForm", uuid: FORM, newId: "Renamed review" },
	]).doc;
	expect(next.forms[FORM]?.name).toBe("Renamed review");
	// Judged once with the mark and once without.
	expect(judged.checked.map(isDeeplySettled)).toEqual([true, true]);
});

// The server checks the ordered inputs on the draft. A peer folds the
// accepted batch without those checks. Neither path should search the
// entire list of operations for each correction.
function correctionWork(count: number) {
	const inputs = Array.from({ length: count }, (_, i) => ({
		answer: testUuid(`day-answer-${i}`),
		operation: testUuid(`day-operation-${i}`),
	}));
	const base = buildDoc({
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				forms: [
					{
						uuid: FORM,
						name: "Visits",
						type: "followup",
						fields: inputs.map(({ answer }, i) =>
							f({
								kind: "hidden",
								uuid: answer,
								id: `answer_${i}`,
								default_value: today(),
							}),
						),
					},
				],
			},
		],
	});
	let reads = 0;
	const doc = editDoc(base, (draft) => {
		draft.forms[FORM].caseOperations = inputs.map(
			({ answer, operation }, i) => ({
				action: "create" as const,
				get uuid() {
					reads++;
					return operation;
				},
				id: `patient_${i}`,
				caseType: "patient",
				name: term(literal("Patient")),
				target: { kind: "new" as const },
				writes: [
					{
						property: CASE_OPENED_DAY_PROPERTY,
						value: term(formField(answer)),
						reservedName: true as const,
					},
				],
			}),
		);
	});
	const key = { property: CASE_OPENED_DAY_PROPERTY };
	const edits = inputs.map(({ operation }): Mutation => {
		const assignment = openingAssignment(doc, FORM, operation, key);
		if (!assignment) throw new Error("Opening date missing");
		return {
			kind: "updateForm",
			uuid: FORM,
			patch: {},
			caseOperationPatch: {
				operation: "update-write",
				uuid: operation,
				key,
				openingAssignmentDigest: openingAssignmentDigest(assignment),
				patch: { reservedName: null },
			},
		};
	});
	const batch = admitMutationBatch(edits);
	const projections = vi.spyOn(slices, "formSliceOf");
	try {
		reads = 0;
		const targets = new TargetAdmission(doc, batch);
		expect(targets.invalid()).toBe(false);
		const checked = targets.apply()?.doc;
		const checkedReads = reads;
		const slicesRead = projections.mock.calls.length;
		reads = 0;
		const replay = appliedBatch(doc, batch).doc;
		const replayReads = reads;
		expect(
			checked?.forms[FORM].caseOperations?.map(
				(op) => op.writes?.[0].reservedName,
			),
		).toEqual(Array(count).fill(undefined));
		expect(replay).toEqual(checked);
		expect(checkedReads).toBeGreaterThanOrEqual(count);
		expect(replayReads).toBeGreaterThanOrEqual(count);
		return { checkedReads, replayReads, slicesRead };
	} finally {
		projections.mockRestore();
	}
}

it("checks and replays a run of opening day corrections in proportion to the writes", () => {
	const small = correctionWork(8);
	const large = correctionWork(64);
	expect(large.checkedReads).toBeLessThanOrEqual(9 * small.checkedReads);
	expect(large.replayReads).toBeLessThanOrEqual(9 * small.replayReads);
	expect(small.slicesRead).toBeGreaterThan(0);
	expect(large.slicesRead).toBeLessThanOrEqual(small.slicesRead + 1);
});

function formsSavingOpeningDays(
	count: number,
	source: "day" | "text" | "reused" | "multiple" | "expression",
) {
	const forms = Array.from({ length: count }, (_, i) => {
		const answer = testUuid(`opening-answer-${i}`);
		const other = testUuid(`other-answer-${i}`);
		return {
			uuid: testUuid(`visit-${i}`),
			name: `Visit ${i}`,
			type: "followup" as const,
			fields: [
				f({
					kind: "hidden",
					id: "answer",
					uuid: answer,
					calculate: source === "day" ? today() : term(literal("blue")),
				}),
				...(source === "reused" || source === "multiple"
					? [
							f({
								kind: "hidden",
								id: "other",
								uuid: other,
								relevant: eq(formField(answer), literal("blue")),
								calculate: term(literal("green")),
							}),
						]
					: []),
				...(source === "reused"
					? ["first", "second"].map((id) =>
							f({ kind: "hidden", id, calculate: term(formField(answer)) }),
						)
					: []),
			],
			answer,
			other,
		};
	});
	const base = buildDoc({
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [{ name: "Patients", caseType: "patient", forms }],
	});
	const doc = editDoc(base, (draft) => {
		for (const { uuid, answer, other } of forms) {
			const own = draft.forms[uuid].caseOperations?.[0];
			if (!own) throw new Error("Missing the selected case.");
			own.writes = [
				{
					property: CASE_OPENED_DAY_PROPERTY,
					value:
						source === "expression"
							? term(literal("blue"))
							: term(formField(answer)),
					...(source !== "day" && { reservedName: true as const }),
				},
			];
			// Passive calculations and a display condition read the opening
			// answer. Neither supplies the other values saved by this form.
			if (source === "reused" || source === "multiple")
				own.writes.push({ property: "note", value: term(literal("ok")) });
			if (source === "reused")
				own.writes.push({ property: "color", value: term(formField(other)) });
			if (source === "multiple")
				draft.forms[uuid].caseOperations?.push({
					action: "create",
					uuid: testUuid(`create-${uuid}`),
					id: "other_patient",
					caseType: "patient",
					name: term(literal("Other patient")),
					target: { kind: "new" },
					writes: [
						{
							property: CASE_OPENED_DAY_PROPERTY,
							value: term(formField(other)),
							reservedName: true,
						},
					],
				});
		}
	});
	resetCounts();
	return { doc, forms };
}

// Count the actual derivations, including a Hidden Value's assignment
// verdict before the slot checker runs. Count checker subjects too: even a
// slot that reuses old facts can still copy every form for every write.
for (const count of [4, 24]) {
	it(`checks valid days in ${count} forms without trying to mark them`, () => {
		const { doc, forms } = formsSavingOpeningDays(count, "day");
		for (const { uuid } of forms)
			expect(caseWriteMarkFlips(doc, uuid, () => true)).toEqual([]);
		expect(judged.inferred).toHaveLength(1);
		expect(judged.inferred[0]).toBe(doc);
		expect(judged.checked).toHaveLength(count);
		expect(judged.checked.every((one) => one === doc)).toBe(true);
	});

	it.each(["text", "reused", "multiple", "expression"] as const)(
		`checks ${count} marked %s writes on a rename with at most two inferences`,
		(source) => {
			const { doc, forms } = formsSavingOpeningDays(count, source);
			const next = appliedBatch(doc, [
				{ kind: "renameForm", uuid: forms[0].uuid, newId: "Review" },
			]).doc;
			const expected = source === "multiple" ? 2 * count : count;
			const marked = forms.flatMap(({ uuid }) =>
				(next.forms[uuid].caseOperations ?? []).flatMap((op) =>
					(op.writes ?? []).filter((write) => write.reservedName),
				),
			);
			expect(marked).toHaveLength(expected);
			expect(judged.checked.length).toBeGreaterThanOrEqual(expected);
			expect(judged.inferred.length).toBeGreaterThan(0);
			expect(judged.inferred.length).toBeLessThanOrEqual(2);
			expect(new Set([...judged.inferred, ...judged.checked]).size).toBe(2);
		},
	);

	it(`finds the marks needed by ${count} imported Hidden Values together`, () => {
		const { doc, forms } = formsSavingOpeningDays(count, "text");
		const imported = editDoc(doc, (draft) => {
			for (const { uuid } of forms) {
				const write = draft.forms[uuid].caseOperations?.[0].writes?.[0];
				if (write) delete write.reservedName;
			}
		});
		for (const { uuid } of forms)
			expect(caseWriteMarkFlips(imported, uuid, () => true)).toEqual([
				expect.objectContaining({ held: true }),
			]);
		expect(judged.inferred).toHaveLength(2);
		expect(new Set(judged.checked).size).toBe(1);
	});
}

it("keeps the first destination of a writer intact while another form reads its property", () => {
	const { doc, forms } = formsSavingOpeningDays(2, "text");
	const [writer, reader] = forms;
	const linked = editDoc(doc, (draft) => {
		const first = draft.fields[writer.answer];
		const second = draft.fields[reader.answer];
		if (first.kind !== "hidden" || second.kind !== "hidden")
			throw new Error("Expected two Hidden Values.");
		// A number cannot supply the day or a formatted timestamp.
		first.calculate = term(literal(1));
		second.calculate = coalesce(
			term({ kind: "form-case", caseType: "patient", property: "stamp" }),
			term(literal(2)),
		);
		draft.forms[writer.uuid].caseOperations?.[0].writes?.push({
			property: "stamp",
			value: term(formField(writer.answer)),
		});
	});
	for (const { uuid } of forms)
		expect(caseWriteMarkFlips(linked, uuid, () => true)).toEqual([]);
	const destinations = judged.inferred.map((candidate) => {
		const writers = inferExpressionTypes(candidate).hiddenOpinions;
		return forms.map(({ answer }) => writers.get(answer)?.property);
	});
	expect(destinations).toContainEqual([CASE_OPENED_DAY_PROPERTY, undefined]);
	expect(destinations).toContainEqual(["stamp", CASE_OPENED_DAY_PROPERTY]);
	expect(destinations).not.toContainEqual([
		CASE_OPENED_DAY_PROPERTY,
		CASE_OPENED_DAY_PROPERTY,
	]);
});

it("isolates a writer that reaches a property through a calculation and a default", () => {
	const { doc, forms } = formsSavingOpeningDays(2, "reused");
	const [writer] = forms;
	const linked = editDoc(doc, (draft) => {
		const other = draft.fields[writer.other];
		const relay = draft.fieldOrder[writer.uuid].find(
			(uuid) => draft.fields[uuid].id === "first",
		);
		if (other.kind !== "hidden" || !relay)
			throw new Error("Missing the Hidden Value chain.");
		// The opening answer now reaches color via first and other.
		delete other.calculate;
		other.default_value = term(formField(relay));
	});
	for (const { uuid } of forms)
		expect(caseWriteMarkFlips(linked, uuid, () => true)).toEqual([]);
	const marks = judged.inferred.map((candidate) =>
		forms.map(({ uuid }) => {
			const write = candidate.forms[uuid].caseOperations?.[0].writes?.[0];
			return write?.reservedName === true;
		}),
	);
	expect(marks).toContainEqual([true, false]);
	expect(marks).toContainEqual([false, true]);
	expect(marks).not.toContainEqual([false, false]);
});
