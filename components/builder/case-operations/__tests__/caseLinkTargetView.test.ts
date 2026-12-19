import { describe, expect, it } from "vitest";
import {
	own,
	placementFixture,
	read,
} from "@/lib/commcare/__tests__/placementFixture";
import { retargetCaseOperationLink } from "@/lib/doc/caseOperationIntents";
import { type CaseOperationLink, caseLinkUsesLookup } from "@/lib/domain";
import { caseLinkTargetView } from "../caseLinkTargetView";

const required: CaseOperationLink = {
	identifier: "parent",
	relationship: "child",
	targetType: "household",
	target: { kind: "expression", expr: read("name") },
};
const lookup: CaseOperationLink = {
	...required,
	identifier: "guardian",
	nativeIndex: "lookup",
};

function savedConnections(links: CaseOperationLink[], severalCases = false) {
	const operation = own({
		links,
		placement: { kind: "save-to-case", path: ["update_patient"] },
	});
	const { doc, formUuid } = placementFixture("followup", {
		severalCases,
		operations: () => [operation],
	});
	return links.map((link) =>
		caseLinkTargetView(
			link,
			caseLinkUsesLookup(doc, formUuid, operation, link),
			operation.placement,
		),
	);
}

describe("the saved outcome under Connect to", () => {
	it("explains each calculation separately when only one miss stops the submission", () => {
		const [optional, mandatory, direct] = savedConnections([
			lookup,
			required,
			{ ...required, identifier: "host", keepTargetId: true },
		]);
		expect(optional.calculation?.title).toBe("A case lookup");
		expect(optional.notice).toContain("available when the form opened");
		expect(optional.notice).toContain(
			"a successful submission removes the existing connection",
		);
		expect(optional.calculation?.detail).toBe(optional.notice);
		expect(mandatory.notice).toContain("the whole submission stops");
		expect(direct.notice).toContain("uses the calculated ID directly");
		expect(direct.holdsTypeLabel).toBe(true);
		expect(optional.holdsTypeLabel).toBe(false);
	});

	it("names the opening lookup independently from a blank or different label", () => {
		const [blank, other] = savedConnections([
			{ ...lookup, targetType: "", nativeIndex: { lookupType: "patient" } },
			{ ...required, nativeIndex: { lookupType: "patient" } },
		]);
		expect(blank.typePlaceholder).toBe("No case type saved");
		expect(other.typePlaceholder).toBeUndefined();
		for (const view of [blank, other]) {
			expect(view.holdsTypeLabel).toBe(true);
			expect(view.notice).toContain("“patient” cases");
			expect(view.notice).toContain("removes the existing connection");
		}
	});

	it("recognizes an earlier shared update even without a saved lookup flag", () => {
		const [shared] = savedConnections([required], true);
		const [explicit] = savedConnections([lookup]);
		expect(shared.calculation).toEqual(explicit.calculation);
		expect(shared.notice).toContain("removes the existing connection");
	});

	it("keeps an Advanced selection distinct from a required lookup", () => {
		const { moduleUuid } = placementFixture("followup");
		const selected: CaseOperationLink = {
			...required,
			target: {
				kind: "expression",
				expr: {
					kind: "term",
					term: {
						kind: "session-datum",
						datum: { kind: "selected-case", module: moduleUuid },
					},
				},
			},
		};
		const view = caseLinkTargetView(selected, false, {
			kind: "advanced",
			tag: "visit",
		});
		expect(view.holdsTypeLabel).toBe(true);
		expect(view.notice).toBeUndefined();
	});

	it("keeps the lookup on a formula edit and drops its warning on a new target", () => {
		const edited = retargetCaseOperationLink(
			lookup,
			{ kind: "expression", expr: read("inner") },
			[],
			"patient",
		);
		const removed = retargetCaseOperationLink(edited, null, [], "patient");
		expect(savedConnections([edited])[0].notice).toContain(
			"removes the existing connection",
		);
		expect(savedConnections([removed])[0].notice).toContain(
			"removes the “guardian” connection by name",
		);
		const restored = retargetCaseOperationLink(
			removed,
			{ kind: "expression", expr: read("inner") },
			[],
			"patient",
		);
		expect(savedConnections([restored])[0].notice).toContain(
			"the whole submission stops",
		);
	});

	it("shows a blank type as intentional on either kind of removal", () => {
		const removal = { ...required, target: null, targetType: "" };
		const [plain, calculated] = savedConnections([
			removal,
			{ ...removal, identifier: "host", nativeIndex: "empty" },
		]);
		for (const view of [plain, calculated]) {
			expect(view.typePlaceholder).toBe("No case type saved");
			expect(view.notice).toContain("connection by name");
			expect(view.calculation).toBeUndefined();
		}
	});
});
