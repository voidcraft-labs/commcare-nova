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
import { editDoc } from "@/lib/__tests__/docHelpers";
import {
	FORM,
	HELD,
	heldClosed,
} from "@/lib/doc/__tests__/heldReservedNameFixture";
import { appliedBatch } from "@/lib/doc/mutations";
import { literal, term } from "@/lib/domain/expression/builders";
import { isDeeplySettled } from "@/lib/domain/settled";
import { CASE_OPENED_DAY_PROPERTY } from "@/lib/domain/standardCaseProperties";

const judged = vi.hoisted(() => ({ settled: [] as boolean[] }));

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
				judged.settled.push(isDeeplySettled(doc));
			return actual.slotContext(...args);
		},
	};
});

afterEach(() => {
	judged.settled = [];
});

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
	expect(judged.settled).toEqual([true, true]);
});
