/**
 * The case-key history's baseline projection. An older fold baseline document
 * the released Connect conversion cannot read is unreadable evidence, which the
 * scan reports with its range; a document of another app is an integrity
 * failure and still stops the scan.
 */

import { describe, expect, it } from "vitest";
import { UnreadableBaselineShapeError } from "@/lib/db/canonicalMutationFold";
import { projectKeyedCaseHistory } from "../keyedCaseOriginHistory";

describe("projectKeyedCaseHistory", () => {
	const project = projectKeyedCaseHistory("history-app");

	it("answers an unreadable shape for a released document the conversion cannot read", () => {
		expect(() => project({ appId: "history-app", connectType: null })).toThrow(
			UnreadableBaselineShapeError,
		);
	});

	it("still stops on a document of another app", () => {
		let thrown: unknown;
		try {
			project({ appId: "another-app", connectType: null });
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		expect(thrown).not.toBeInstanceOf(UnreadableBaselineShapeError);
		expect((thrown as Error).message).toContain("different app");
	});

	it("passes a document with no released Connect shape through unchanged", () => {
		const snapshot = { appId: "history-app", forms: {} };
		expect(project(snapshot)).toBe(snapshot);
	});
});
