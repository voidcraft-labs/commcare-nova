// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import {
	focusElement,
	settleBaseUiTransitions,
} from "@/__tests__/helpers/baseUiInteractions";
import { expressionEditorFixture } from "@/__tests__/helpers/expressionEditorFixture";
import { testUuid } from "@/__tests__/helpers/uuid";
import { deriveSearchInputDecl } from "@/components/builder/case-list-config/searchInputResolution";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import { columnExpressionOptions } from "@/lib/doc/hooks/predicateVerdicts";
import { columnSearchPlacement } from "@/lib/doc/hooks/useEntity";
import { BlueprintDocProvider } from "@/lib/doc/provider";
import { calculatedColumn, simpleSearchInputDef } from "@/lib/domain";
import {
	checkExpression,
	type Expression,
	type ExpressionOfKind,
	eq,
	ifExpr,
	input,
	literal,
	prop,
	slotContext,
	switchCase,
	switchExpr,
	term,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { FunctionCallCard } from "../cards/expression/FunctionCallCard";
import { ExpressionCardEditor } from "../ExpressionCardEditor";
import {
	type AdmitExpressionChange,
	PredicateEditProvider,
} from "../editorContext";
import { workbenchExpressionAdmission } from "../workbenchAdmission";

const query = simpleSearchInputDef(
	testUuid("query"),
	"query",
	"Name",
	"text",
	"case_name",
);
const name = prop("patient", "case_name");
const answer = term(input(query.uuid));
const number = term(literal(2));
const ada = switchCase(literal("Ada"), number);
const bea = switchCase(literal("Bea"), answer);

function columnEditor(
	initial: Expression,
	slot: "search-result" | "distance" = "search-result",
) {
	const uuid = testUuid("result");
	const distance = slot === "distance";
	const column = distance
		? calculatedColumn(uuid, "Where", initial, {
				sort: { direction: "asc", priority: 0, comparator: "distance" },
			})
		: {
				...calculatedColumn(uuid, "Status", term(name)),
				searchResultCalculation: { expression: initial },
			};
	const searchInputs = distance ? [] : [query];
	const doc = buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: distance
					? [{ name: "point", label: proseText("Home"), data_type: "geopoint" }]
					: [],
			},
		],
		modules: [
			{
				name: "People",
				caseType: "patient",
				caseSearchConfig: distance ? undefined : { formsReadSearch: true },
				caseListConfig: {
					columns: [column],
					listColumnOrder: [uuid],
					detailColumnOrder: [uuid],
					searchInputs,
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [{ id: "note", kind: "text" }],
					},
				],
			},
		],
	});
	assertAdmittedDoc(doc);
	const moduleUuid = doc.moduleOrder[0];
	const placement = columnSearchPlacement(doc, moduleUuid, column);
	const context = slotContext(doc, {
		entity: "module",
		uuid: moduleUuid,
		slot: "case_list_column_expression",
		member: distance
			? { columnUuid: uuid }
			: { columnUuid: uuid, branch: "search-result" },
	});
	if (!context) throw new Error("Missing calculated column.");
	const changed = vi.fn();
	const valid = vi.fn();
	const Editor = ({ supplied }: { supplied?: Expression }) => {
		const [value, setValue] = useState(initial);
		return (
			<BlueprintDocProvider initialDoc={doc} appId={doc.appId}>
				<ExpressionCardEditor
					{...columnExpressionOptions(column, placement)}
					expressionContext={context}
					currentCaseType="patient"
					caseTypes={doc.caseTypes ?? []}
					knownInputs={searchInputs.map(deriveSearchInputDecl)}
					value={supplied ?? value}
					onChange={(next) => {
						changed(next);
						setValue(next);
					}}
					onValidityChange={valid}
				/>
			</BlueprintDocProvider>
		);
	};
	const view = render(<Editor />);
	return {
		changed,
		valid,
		replace: (value: Expression) => view.rerender(<Editor supplied={value} />),
		close: async () => {
			view.unmount();
			await settleBaseUiTransitions();
		},
	};
}

function typeAndBlur(input: HTMLElement, next: string) {
	focusElement(input);
	fireEvent.change(input, { target: { value: next } });
	act(() => input.blur());
}

it("restores refused coordinates on blur and keeps them when the guard changes", async () => {
	const formula = (patient: string) =>
		ifExpr(
			eq(name, literal(patient)),
			term(prop("patient", "point")),
			term(literal("1 2")),
		);
	const editor = columnEditor(formula("Ada"), "distance");
	try {
		const coordinates = screen.getByDisplayValue("1 2");
		typeAndBlur(coordinates, "pending");
		expect(editor.changed).not.toHaveBeenCalled();
		expect(
			screen.getByText(/This list orders cases by distance/),
		).toBeDefined();
		expect(screen.getByDisplayValue("1 2")).toBe(coordinates);
		typeAndBlur(screen.getByDisplayValue("Ada"), "Bea");
		expect(editor.changed).toHaveBeenCalledExactlyOnceWith(formula("Bea"));
		expect(screen.queryByText(/This list orders cases by distance/)).toBeNull();
		expect(screen.getByDisplayValue("Bea")).toBeDefined();
		expect(screen.getByDisplayValue("1 2")).toBe(coordinates);
	} finally {
		await editor.close();
	}
});

it("restores a refused switch match while keeping a malformed number available for correction", async () => {
	const subject = term(literal("Ada"));
	const editor = columnEditor(switchExpr(subject, [ada, bea], answer));
	try {
		const [match] = screen.getAllByRole("textbox", { name: "Value to match" });
		typeAndBlur(match, "Cora");
		expect(editor.changed).not.toHaveBeenCalled();
		expect(screen.getByText(/Available only in Web Apps/)).toBeDefined();
		expect(match).toHaveProperty("value", "Ada");
		const result = screen.getByRole("textbox", { name: "Number value" });
		typeAndBlur(result, "-");
		expect(result).toHaveProperty("value", "-");
		expect(screen.getByText("Enter a number")).toBeDefined();
		typeAndBlur(result, "3");
		expect(editor.changed).toHaveBeenCalledExactlyOnceWith(
			switchExpr(
				subject,
				[switchCase(literal("Ada"), term(literal(3))), bea],
				answer,
			),
		);
		expect(screen.queryByText(/Available only in Web Apps/)).toBeNull();
		expect(
			screen.getAllByRole("textbox", { name: "Value to match" })[0],
		).toHaveProperty("value", "Ada");
		expect(screen.getByDisplayValue("3")).toBeDefined();
	} finally {
		await editor.close();
	}
});

it("keeps a switch choice when its removal would require a Search answer on Android", async () => {
	const editor = columnEditor(switchExpr(term(name), [ada, bea], answer));
	try {
		expect(editor.valid).toHaveBeenLastCalledWith(true);
		const remove = () =>
			screen.getAllByRole("button", { name: "Remove choice" });
		fireEvent.click(remove()[0]);
		await settleBaseUiTransitions();
		expect(editor.changed).not.toHaveBeenCalled();
		expect(screen.getByText(/Available only in Web Apps/)).toBeDefined();
		expect(remove()).toHaveLength(2);
		fireEvent.click(remove()[1]);
		await settleBaseUiTransitions();
		expect(editor.changed).toHaveBeenCalledExactlyOnceWith(
			switchExpr(term(name), [ada], answer),
		);
		expect(screen.queryByText(/Available only in Web Apps/)).toBeNull();

		// A value supplied by the parent must use the same whole-column check.
		editor.replace(switchExpr(term(name), [bea], answer));
		expect(editor.valid).toHaveBeenLastCalledWith(false);
	} finally {
		await editor.close();
	}
});

it("keeps the first matching switch case when moving it would force an answer", async () => {
	const editor = columnEditor(
		switchExpr(
			term(literal("Ada")),
			[ada, switchCase(literal("Ada"), answer)],
			number,
		),
	);
	try {
		const move = screen.getByRole("button", { name: "Move choice 1 of 2" });
		fireEvent.keyDown(move, { key: "End" });
		expect(editor.changed).not.toHaveBeenCalled();
		expect(screen.getByText(/Available only in Web Apps/)).toBeDefined();
		expect(screen.queryByText("Choice 1 moved later")).toBeNull();
	} finally {
		await editor.close();
	}
});

it("checks a cond test and value removal together where a form writes a case property", async () => {
	// The function is offered for a case write. A Results column uses if or switch.
	const { doc, context } = expressionEditorFixture("operation-write", {
		caseTypes: [
			{
				name: "patient",
				properties: [
					{
						name: "fixture_result",
						label: proseText("Result"),
						data_type: "text",
					},
				],
			},
		],
		currentCaseType: "patient",
		knownInputs: [],
	});
	const value: ExpressionOfKind<"call"> = {
		kind: "call",
		fn: "cond",
		args: [
			eq(literal(1), literal(1)),
			term(literal("First")),
			eq(literal(1), literal(2)),
			term(literal("Second")),
			term(literal("Other")),
		],
	};
	const removed = { ...value, args: value.args.slice(2) };
	expect(checkExpression(value, context.expressionContext).errors).toEqual([]);
	expect(checkExpression(removed, context.expressionContext).errors).toEqual(
		[],
	);
	const changed = vi.fn();
	const admit = vi.fn<AdmitExpressionChange>((path, next) =>
		workbenchExpressionAdmission(value, path, next, context.expressionContext),
	);
	const view = render(
		<BlueprintDocProvider initialDoc={doc} appId={doc.appId}>
			<PredicateEditProvider
				expression={value}
				expressionContext={context.expressionContext}
				caseTypes={context.caseTypes}
				currentCaseType={context.currentCaseType}
				knownInputs={context.knownInputs}
				validityIndex={new Map()}
				admitExpressionChange={admit}
			>
				<FunctionCallCard value={value} path={[]} onChange={changed} />
			</PredicateEditProvider>
		</BlueprintDocProvider>,
	);
	try {
		admit.mockClear();
		fireEvent.click(screen.getByRole("button", { name: "Remove use 2" }));
		await settleBaseUiTransitions();
		expect(admit).toHaveBeenCalledWith([], removed);
		expect(changed).toHaveBeenCalledExactlyOnceWith(removed);
	} finally {
		view.unmount();
		await settleBaseUiTransitions();
	}
});
