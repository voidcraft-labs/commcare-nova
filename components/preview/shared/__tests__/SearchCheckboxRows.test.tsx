// @vitest-environment happy-dom
import { fireEvent, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import {
	promptLookupContext,
	promptLookupRows,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import {
	joinMultiSelectSearchAnswer,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	ANDROID_RULES,
	androidDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import {
	previewAsMe,
	previewSessionValues,
} from "@/lib/preview/engine/identity";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import { SearchInputForm } from "../SearchInputForm";

vi.mock(
	"@/components/builder/localization/BuilderLocalizationProvider",
	() => ({
		useBuilderLanguage: () => ({ language: "en" }),
	}),
);

it("keeps duplicate-code checkboxes independent during entry and restores them by submitted value", async () => {
	if (promptLookupContext.kind !== "available")
		throw new Error("Missing Search table");
	const [table] = promptLookupContext.definitions;
	const [code, label] = table.columns;
	const rows = promptLookupRows.get(table.id);
	if (!rows) throw new Error("Missing Search rows");
	const inputs = [
		simpleSearchInputDef(
			testUuid("district"),
			"district",
			"District",
			"checkboxes",
			"district",
			{
				options: {
					kind: "lookup",
					tableId: table.id,
					valueColumnId: code.id,
					labelColumnId: label.id,
				},
			},
		),
	];
	const doc = buildDoc({
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: { ...caseListConfig([]), searchInputs: inputs },
			},
		],
	});
	const lookup = previewLookupData({
		projectRevision: "1",
		definitions: [table],
		rowsByTable: new Map([
			[
				table.id,
				rows
					.slice(0, 2)
					.map((row, i) => ({
						...row,
						values: {
							...row.values,
							[code.id]: "shared",
							[label.id]: i === 0 ? "Plain" : "Upper valley",
						},
					})),
			],
		]),
	});
	const onChange = vi.fn();
	const props = {
		caseType: undefined,
		searchInputs: inputs,
		environment: { doc, moduleUuid: doc.moduleOrder[0], lookup },
		session: previewSessionValues(
			previewAsMe({
				id: "worker",
				name: "Worker",
				email: "worker@example.org",
			}),
			androidDevice(),
		),
		platformRules: ANDROID_RULES,
		onChange,
	};
	const search = render(<SearchInputForm {...props} value={new Map()} />);
	const plain = search.getByRole<HTMLInputElement>("checkbox", { name: "Plain" });
	const upper = search.getByRole<HTMLInputElement>("checkbox", { name: "Upper valley" });
	fireEvent.click(plain);
	expect(plain.checked).toBe(true);
	expect(upper.checked).toBe(false);
	await waitFor(() =>
		expect(onChange).toHaveBeenLastCalledWith(
			new Map([["district", "shared"]]),
		),
	);
	fireEvent.click(upper);
	expect(plain.checked).toBe(true);
	expect(upper.checked).toBe(true);
	await waitFor(() =>
		expect(onChange).toHaveBeenLastCalledWith(
			new Map([
				["district", joinMultiSelectSearchAnswer(["shared", "shared"])],
			]),
		),
	);
	fireEvent.click(plain);
	expect(plain.checked).toBe(false);
	expect(upper.checked).toBe(true);
	const saved = new Map([["district", "shared"]]);
	await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(saved));
	search.unmount();
	const reopened = render(<SearchInputForm {...props} value={saved} />);
	expect(reopened.getByRole<HTMLInputElement>("checkbox", { name: "Plain" }).checked).toBe(true);
	expect(reopened.getByRole<HTMLInputElement>("checkbox", { name: "Upper valley" }).checked).toBe(true);
});
