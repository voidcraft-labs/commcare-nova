// @vitest-environment happy-dom
import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import {
	focusElement,
	settleBaseUiTransitions,
} from "@/__tests__/helpers/baseUiInteractions";
import { expressionEditorFixture } from "@/__tests__/helpers/expressionEditorFixture";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	and,
	count,
	type Expression,
	gt,
	input,
	literal,
	term,
} from "@/lib/domain/expression";
import { CountCard } from "../cards/expression/CountCard";
import {
	type AdmitExpressionChange,
	PredicateEditProvider,
} from "../editorContext";
import type { EditorPath } from "../path";
import { workbenchExpressionAdmission } from "../workbenchAdmission";

it("checks Search count sources only while active and once per source shape", async () => {
	const knownInputs = Array.from({ length: 16 }, (_, index) => ({
		uuid: testUuid(`field-${index}`),
		name: `field_${index}`,
		label: `District ${index}`,
	}));
	const caseTypes = knownInputs.map((_, index) => ({
		name: `record_${index}`,
		properties: [],
	}));
	const { context } = expressionEditorFixture("search-required", {
		caseTypes,
		currentCaseType: "",
		knownInputs,
	});
	const totals = knownInputs.map(({ uuid }) => count(term(input(uuid))));
	const [first, ...others] = totals;
	const [peer, ...rest] = others.map((total) => gt(total, literal(0)));
	const card = (rule: Expression, path: EditorPath) => {
		const admit = vi.fn<AdmitExpressionChange>((at, next) =>
			workbenchExpressionAdmission(rule, at, next, context.expressionContext),
		);
		return {
			admit,
			editor: (
				<PredicateEditProvider
					expression={rule}
					expressionContext={context.expressionContext}
					expressionPath={path}
					caseTypes={caseTypes}
					currentCaseType=""
					knownInputs={knownInputs}
					admitExpressionChange={admit}
					validityIndex={new Map()}
				>
					<CountCard value={first} path={path} onChange={vi.fn()} />
				</PredicateEditProvider>
			),
		};
	};
	const comparison = card(and(gt(first, literal(0)), peer, ...rest), [
		"and",
		0,
		"left",
	]);
	const logical = card(and(first, peer, ...rest), ["and", 0]);
	const bare = card(first, []);
	const view = render(comparison.editor);
	try {
		const trigger = screen.getByRole("combobox", { name: "What to count" });
		expect(trigger.textContent).toContain("Search answer · District 0");
		expect(comparison.admit).not.toHaveBeenCalled();
		view.rerender(logical.editor);
		expect(logical.admit).not.toHaveBeenCalled();

		// Focus mounts the closed list for typeahead. Both answer counts
		// and case counts supply a number that a multi-clause AND converts.
		focusElement(trigger);
		await settleBaseUiTransitions();
		expect(logical.admit).toHaveBeenCalledTimes(2);
		expect(logical.admit.mock.calls.map(([, next]) => next)).toMatchObject([
			first,
			{ kind: "count", via: { kind: "cases", source: "casedb" } },
		]);
		const lastType = () =>
			screen.getByText("record_15").closest('[role="option"]');
		const lastAnswer = () =>
			screen
				.getByText("Search answer · District 15")
				.closest('[role="option"]');
		expect(lastType()?.hasAttribute("aria-disabled")).toBe(false);
		expect(lastAnswer()?.hasAttribute("aria-disabled")).toBe(false);

		// Neither source makes a number on its own a valid requirement.
		view.rerender(bare.editor);
		expect(bare.admit).toHaveBeenCalledTimes(2);
		expect(lastType()?.getAttribute("aria-disabled")).toBe("true");
		expect(lastAnswer()?.getAttribute("aria-disabled")).toBe("true");
		view.rerender(comparison.editor);
		expect(comparison.admit).toHaveBeenCalledTimes(2);
		expect(lastType()?.hasAttribute("aria-disabled")).toBe(false);
		expect(lastAnswer()?.hasAttribute("aria-disabled")).toBe(false);

		// Select keeps its item elements after blur. An unrelated edit
		// still doesn't need any of their whole-rule checks.
		act(() => trigger.blur());
		logical.admit.mockClear();
		view.rerender(logical.editor);
		expect(logical.admit).not.toHaveBeenCalled();
	} finally {
		view.unmount();
		await settleBaseUiTransitions();
	}
});
