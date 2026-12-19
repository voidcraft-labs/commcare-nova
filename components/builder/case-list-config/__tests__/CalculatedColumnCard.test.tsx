// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { expect, it } from "vitest";
import { settleBaseUiTransitions } from "@/__tests__/helpers/baseUiInteractions";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import { columnSnapshotMutations } from "@/lib/doc/caseListColumnMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { useBlueprintMutations } from "@/lib/doc/hooks/useBlueprintMutations";
import { useModule } from "@/lib/doc/hooks/useEntity";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { BlueprintDocProvider } from "@/lib/doc/provider";
import {
	type BlueprintDoc,
	type Column,
	calculatedColumn,
	NEW_APP_SETTINGS,
	plainColumn,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	count,
	eq,
	ifExpr,
	input,
	literal,
	prop,
	term,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { ColumnEditor } from "../ColumnEditor";

const prompt = testUuid("query");

function inlineDoc(column: Column, appSettings?: BlueprintDoc["appSettings"]) {
	return buildDoc({
		appSettings,
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "People",
				caseType: "patient",
				caseSearchConfig: { formsReadSearch: true },
				caseListConfig: {
					columns: [column],
					searchInputs: [
						simpleSearchInputDef(prompt, "query", "Name", "text", "case_name"),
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
}

/** Observe the column the editor subscribes to after the document gate
 * and the menu's normalization have both run. */
function showColumn(doc: BlueprintDoc) {
	assertAdmittedDoc(doc);
	const moduleUuid = doc.moduleOrder[0];
	let committed: Column | undefined;
	function Editor() {
		const { commitMany } = useBlueprintMutations();
		const column = useModule(moduleUuid)?.caseListConfig?.columns[0];
		useEffect(() => {
			committed = column;
		}, [column]);
		if (column?.kind !== "calculated") throw new Error("Missing calculation.");
		return (
			<ColumnEditor
				value={column}
				moduleUuid={moduleUuid}
				currentCaseType="patient"
				caseTypes={doc.caseTypes ?? []}
				searchIsEffective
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
	return { view, committed: () => committed };
}

it("keeps a sorted inline Search answer when adding and removing a Results calculation", async () => {
	const column = calculatedColumn(
		testUuid("status"),
		"Status",
		ifExpr(
			eq(prop("patient", "case_name"), literal("Ada")),
			term(input(prompt)),
			term(literal(2)),
		),
		{ sort: { direction: "asc", priority: 0 } },
	);
	const { view, committed } = showColumn(inlineDoc(column));
	try {
		expect(
			screen.getByRole("button", { name: "Search answer: Name" }),
		).toBeDefined();
		expect(screen.queryByText("No longer available")).toBeNull();
		fireEvent.click(
			screen.getByRole("button", {
				name: "Add calculation for Search results",
			}),
		);
		await settleBaseUiTransitions();
		expect(committed()).toMatchObject({
			...column,
			searchResultCalculation: { expression: column.expression },
		});
		// A sort keeps an inline answer in the ordinary slot when there
		// is only one formula. A Results-only edit would undo itself.
		expect(
			screen.queryByRole("button", {
				name: "Publish only the Search calculation",
			}),
		).toBeNull();
		fireEvent.click(
			screen.getByRole("button", { name: "Remove Search calculation" }),
		);
		await settleBaseUiTransitions();
		expect(committed()).toMatchObject(column);
		expect(committed()).not.toHaveProperty("searchResultCalculation");
	} finally {
		view.unmount();
		await settleBaseUiTransitions();
	}
});

it.each(["a restored count", "an inline Search answer"])(
	"prevents removing a Results calculation when the alternative is %s",
	async (source) => {
		const saved =
			source === "a restored count"
				? count({
						kind: "cases",
						source: "casedb",
						where: [
							eq(
								{ kind: "case-row-type" },
								{ kind: "case-type", caseType: "patient" },
							),
						],
					})
				: term(input(prompt));
		// Web Apps can read the submitted answer. A platform refusal would
		// hide whether removing the formula actually clears the Results slot.
		const doc = inlineDoc(
			{
				...calculatedColumn(testUuid("status"), "Status", saved),
				searchResultCalculation: {
					expression: term(prop("patient", "case_name")),
				},
			},
			{ ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		);
		const moduleUuid = doc.moduleOrder[0];
		const { view, committed } = showColumn(doc);
		try {
			const column = committed();
			if (column?.kind !== "calculated" || !column.searchResultCalculation)
				throw new Error("Missing Results calculation.");
			const { searchResultCalculation: _result, ...alternative } = column;
			const removal = mutationCommitVerdict(
				doc,
				columnSnapshotMutations(moduleUuid, column, alternative),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (source === "a restored count") {
				if (removal.ok) throw new Error("Restored count was accepted.");
				expect(removal.findings).toContainEqual(
					expect.objectContaining({
						code: "CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
						details: expect.objectContaining({
							columnUuid: column.uuid,
							slot: "caseListConfig.columns[0].expression",
						}),
					}),
				);
			} else {
				expect(removal.ok).toBe(true);
				expect(
					removal.nextDoc.modules[moduleUuid].caseListConfig?.columns[0],
				).toMatchObject({
					uuid: column.uuid,
					expression: term(literal("")),
					searchResultCalculation: { expression: saved, searchOnly: true },
				});
			}
			expect(
				screen
					.getByRole("button", { name: "Remove Search calculation" })
					.hasAttribute("disabled"),
			).toBe(true);
			expect(
				screen.getByText(/before removing the Search calculation/),
			).toBeDefined();
		} finally {
			view.unmount();
			await settleBaseUiTransitions();
		}
	},
);

it.each([
	"inline",
	"separate",
	"inline with a list item",
	"separate with a local date comparison",
] as const)(
	"keeps a new Results calculation and its saved alternative editable with %s Search",
	async (route) => {
		const listed = route === "inline with a list item";
		const inline = route === "inline" || listed;
		const localDates = route === "separate with a local date comparison";
		const expression = localDates
			? ifExpr(
					eq(prop("patient", "last_modified"), prop("patient", "date_opened")),
					term(literal("New")),
					term(literal("Older")),
				)
			: listed
				? term(input(testUuid("query")))
				: term(prop("patient", "village"));
		const original = {
			...calculatedColumn(testUuid("location"), "Village", expression),
			visibleInDetail: false,
			...(inline && !listed && { inlineResultProperty: true as const }),
		};
		const doc = buildDoc({
			appSettings: {
				...NEW_APP_SETTINGS,
				...(listed && { runsOnlyOn: "web-apps" as const }),
			},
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
					...(listed && { caseListMenuItem: {} }),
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
		const { view, committed } = showColumn(doc);
		try {
			const explainsSeed = screen.queryByText(/starts with the case name/);
			fireEvent.click(
				screen.getByRole("button", {
					name: "Add calculation for Search results",
				}),
			);
			await settleBaseUiTransitions();
			expect(committed()).toMatchObject({
				expression,
				searchResultCalculation: {
					expression: localDates
						? term(prop("patient", "case_name"))
						: expression,
				},
			});
			expect(committed()).not.toHaveProperty("inlineResultProperty");
			expect(explainsSeed !== null).toBe(localDates);
			// Only inline Search runs before Android opens this list.
			// A separate menu item keeps the ordinary alternative.
			const only = screen.queryByRole("button", {
				name: "Publish only the Search calculation",
			});
			expect(only !== null).toBe(inline && !listed);
			fireEvent.click(
				screen.getByRole("button", { name: "Remove Search calculation" }),
			);
			await settleBaseUiTransitions();
			expect(committed()).toMatchObject({ expression });
			expect(committed()).not.toHaveProperty("searchResultCalculation");
		} finally {
			view.unmount();
			await settleBaseUiTransitions();
		}
	},
);
