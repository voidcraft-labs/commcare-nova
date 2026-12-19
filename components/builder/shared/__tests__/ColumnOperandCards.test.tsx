// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { settleBaseUiTransitions } from "@/__tests__/helpers/baseUiInteractions";
import { expressionEditorFixture } from "@/__tests__/helpers/expressionEditorFixture";
import {
	arith,
	comparisonSubjectConstraint,
	gt,
	ifExpr,
	literal,
	matchAll,
	matchNone,
	term,
} from "@/lib/domain/expression";
import { ArithCard } from "../cards/expression/ArithCard";
import { PredicateEditProvider } from "../editorContext";
import { workbenchExpressionAdmission } from "../workbenchAdmission";

it("shows condition controls for the values converted to numbers in a column's test", async () => {
	const caseTypes = [{ name: "patient", properties: [] }];
	const { context } = expressionEditorFixture("calculated-column", {
		caseTypes,
		currentCaseType: "patient",
		knownInputs: [],
	});
	const sum = arith("+", matchAll(), {
		kind: "call",
		fn: "round",
		args: [matchNone()],
	});
	const rule = ifExpr(
		gt(sum, literal(0)),
		term(literal("Yes")),
		term(literal("No")),
	);
	const path = ["if", "cond", "left"];
	const view = render(
		<PredicateEditProvider
			expression={rule}
			expressionPath={path}
			expressionContext={context.expressionContext}
			caseTypes={caseTypes}
			currentCaseType="patient"
			knownInputs={[]}
			admitExpressionChange={(at, next) =>
				workbenchExpressionAdmission(rule, at, next, context.expressionContext)
			}
			validityIndex={new Map()}
		>
			<ArithCard
				value={sum}
				path={path}
				constraint={comparisonSubjectConstraint("gt")}
				onChange={vi.fn()}
			/>
		</PredicateEditProvider>,
	);
	try {
		for (const name of ["Condition Always match", "Condition Never match"])
			expect(
				screen.getByRole("button", { name }).hasAttribute("disabled"),
			).toBe(false);
	} finally {
		view.unmount();
		await settleBaseUiTransitions();
	}
});
