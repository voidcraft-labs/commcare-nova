// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { expect, it } from "vitest";
import { settleBaseUiTransitions } from "@/__tests__/helpers/baseUiInteractions";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import { columnSnapshotMutations } from "@/lib/doc/caseListColumnMutations";
import { useBlueprintMutations } from "@/lib/doc/hooks/useBlueprintMutations";
import { useColumnSearchPlacement, useModule } from "@/lib/doc/hooks/useEntity";
import { BlueprintDocProvider } from "@/lib/doc/provider";
import {
	type Column,
	calculatedColumn,
	NEW_APP_SETTINGS,
	plainColumn,
	simpleSearchInputDef,
} from "@/lib/domain";
import { prop, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { CalculatedColumnCard } from "../cards/column/CalculatedColumnCard";

it.each(["inline", "separate"] as const)(
	"keeps a new Results calculation editable on both platforms with %s Search",
	async (route) => {
		const inline = route === "inline";
		const expression = term(prop("patient", "village"));
		const original = {
			...calculatedColumn(testUuid("location"), "Village", expression),
			visibleInDetail: false,
			...(inline && { inlineResultProperty: true as const }),
		};
		const doc = buildDoc({
			appSettings: { ...NEW_APP_SETTINGS },
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "village", label: proseText("Village"), data_type: "text" },
					],
				},
			],
			modules: [
				{
					name: "People",
					caseType: "patient",
					caseSearchConfig: inline ? { formsReadSearch: true } : {},
					caseListConfig: {
						columns: [
							original,
							plainColumn(testUuid("name"), "case_name", "Name"),
						],
						searchInputs: [
							simpleSearchInputDef(
								testUuid("query"),
								"village",
								"Village",
								"text",
								"village",
							),
						],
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
		// Observe the committed column the editor subscribes to. A proposed
		// value alone cannot show whether the document accepted the change.
		let committed: Column | undefined;
		function Editor() {
			const { commitMany } = useBlueprintMutations();
			const column = useModule(moduleUuid)?.caseListConfig?.columns[0];
			const placement = useColumnSearchPlacement(moduleUuid, original);
			useEffect(() => {
				committed = column;
			}, [column]);
			if (column?.kind !== "calculated")
				throw new Error("Missing calculation.");
			return (
				<CalculatedColumnCard
					value={column}
					ctx={{
						moduleUuid,
						searchPlacement: placement,
						currentCaseType: "patient",
						caseTypes: doc.caseTypes ?? [],
					}}
					onChange={(next) => {
						commitMany(columnSnapshotMutations(moduleUuid, column, next));
					}}
				/>
			);
		}
		const view = render(
			<BlueprintDocProvider initialDoc={doc} appId={doc.appId}>
				<Editor />
			</BlueprintDocProvider>,
		);
		try {
			fireEvent.click(
				screen.getByRole("button", {
					name: "Add calculation for Search results",
				}),
			);
			await settleBaseUiTransitions();
			expect(committed).toMatchObject({
				expression,
				searchResultCalculation: { expression },
			});
			expect(committed).not.toHaveProperty("inlineResultProperty");
			// Only inline Search runs before Android opens this list.
			const only = screen.queryByRole("button", {
				name: "Publish only the Search calculation",
			});
			expect(only !== null).toBe(inline);
			fireEvent.click(
				screen.getByRole("button", { name: "Remove Search calculation" }),
			);
			await settleBaseUiTransitions();
			expect(committed).toMatchObject({ expression });
			expect(committed).not.toHaveProperty("searchResultCalculation");
		} finally {
			view.unmount();
			await settleBaseUiTransitions();
		}
	},
);
