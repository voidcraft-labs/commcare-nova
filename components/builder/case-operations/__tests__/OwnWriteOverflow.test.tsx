// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import {
	activateWithEnter,
	settleBaseUiTransitions,
} from "@/__tests__/helpers/baseUiInteractions";
import { testUuid } from "@/__tests__/helpers/uuid";
import type { OwnCaseOperation } from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression";
import { OwnWriteOverflow } from "../CaseOperationDetailCanvas";
import type { OwnWriteMenuInput } from "../ownWriteMenuModel";

it("checks only the open write and follows gate changes while open", async () => {
	const writes = Array.from({ length: 16 }, (_, i) => ({
		property: `note_${i}`,
		value: term(literal("saved")),
	}));
	const own: OwnCaseOperation = {
		action: "own",
		id: "own",
		uuid: testUuid("own"),
		writes,
	};
	const replace = vi.fn();
	const rows = (verdict: OwnWriteMenuInput["verdict"]) =>
		writes.map(({ property }, writeIndex) => (
			<OwnWriteOverflow
				key={property}
				property={property}
				menu={{
					formType: "followup",
					own,
					writeIndex,
					ancestors: [
						{
							caseType: "village",
							label: "Village",
							via: [{ identifier: "parent" }],
						},
					],
					ownHome: undefined,
					verdict,
				}}
				onReplace={replace}
			/>
		));
	const gate = vi.fn<OwnWriteMenuInput["verdict"]>(() => ({ ok: true }));
	const view = render(rows(gate));
	try {
		expect(gate).not.toHaveBeenCalled();
		activateWithEnter(screen.getByRole("button", { name: "More for note_7" }));
		await settleBaseUiTransitions();
		const toggle = await screen.findByRole("menuitemcheckbox");
		expect(gate).toHaveBeenCalledTimes(2);
		for (const [candidate] of gate.mock.calls) {
			expect(candidate.writes?.[7]).not.toBe(writes[7]);
		}
		view.rerender(rows(() => ({ ok: false, reason: "Read only" })));
		expect(toggle.textContent).toContain("Read only");
		expect(toggle.getAttribute("aria-disabled")).toBe("true");
		view.rerender(rows(gate));
		fireEvent.click(toggle);
		await settleBaseUiTransitions();
		expect(replace).toHaveBeenCalledWith({
			...own,
			writes: writes.map((write, index) =>
				index === 7 ? { ...write, onlyIfChanged: true } : write,
			),
		});
	} finally {
		view.unmount();
		await settleBaseUiTransitions();
	}
});
