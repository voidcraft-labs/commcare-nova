import { expect, it } from "vitest";
import { orderSearchAnswers } from "../searchAnswerOrder";

it("retains the OpenJDK 17 order when Search answer hashes form a tree", () => {
	const answers = Array.from({ length: 16 }, (_, ordinal) => {
		const name = ordinal
			.toString(2)
			.padStart(4, "0")
			.replaceAll("0", "Aa")
			.replaceAll("1", "BB");
		return [name, String(ordinal)] as const;
	});
	// Aa and BB have the same Java String hash. Inserting these keys grows
	// the default map twice, then moves the root of the tree to the front.
	expect(orderSearchAnswers(answers).map(([, value]) => Number(value))).toEqual([
		3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
	]);
});
