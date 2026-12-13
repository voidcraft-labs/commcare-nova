// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import {
	promptLookupContext,
	promptLookupRows,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import {
	hiddenSearchInputDef,
	joinMultiSelectSearchAnswer,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	count,
	eq,
	ifExpr,
	input,
	literal,
	matchAll,
	prop,
	term,
	whenInput,
} from "@/lib/domain/expression";
import {
	ANDROID_RULES,
	androidDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import {
	previewAsMe,
	previewSessionValues,
} from "@/lib/preview/engine/identity";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import { useSearchInputRunState } from "@/lib/preview/hooks/useSearchInputRunState";
import { SearchInputForm } from "../SearchInputForm";

vi.mock(
	"@/components/builder/localization/BuilderLocalizationProvider",
	() => ({
		useBuilderLanguage: () => ({ language: "en" }),
	}),
);

vi.mock("@/lib/preview/engine/openSearchRangesAction", () => ({
	openSearchRangesAction: vi.fn(),
}));

it("keeps a local edit when a data refresh interrupts the typing delay and sends it from an Android hidden field", async () => {
	const uuid = testUuid("name");
	const inputs = [
		hiddenSearchInputDef(uuid, "name", "Name", term(literal("Start"))),
	];
	const searchCondition = ifExpr(
		eq(count({ kind: "worker-groups", where: [] }), literal(0)),
		whenInput(input(uuid), eq(prop("person", "case_name"), input(uuid))),
		matchAll(),
	);
	const doc = buildDoc({
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: {
					...caseListConfig([]),
					searchInputs: inputs,
					searchCondition,
				},
			},
		],
	});
	const session = previewSessionValues(
		previewAsMe({
			id: "worker",
			name: "Worker",
			email: "worker@example.org",
		}),
		androidDevice(),
	);
	const onChange = vi.fn();
	const onSubmit = vi.fn();
	const ready = {
		doc,
		moduleUuid: doc.moduleOrder[0],
		caseDatabase: { rows: [], indices: [], workerGroups: [] },
	};
	const refreshing = { ...ready, caseDatabase: null };
	function Pane({ waiting }: { waiting: boolean }) {
		const environment = waiting ? refreshing : ready;
		const run = useSearchInputRunState({
			scopeKey: "people",
			searchInputs: inputs,
			session,
			environment,
			rules: ANDROID_RULES,
		});
		return run.pending ? null : (
			<SearchInputForm
				searchInputs={inputs}
				caseType={doc.caseTypes?.[0]}
				searchCondition={searchCondition}
				session={session}
				environment={environment}
				platformRules={ANDROID_RULES}
				value={run.draft}
				onInterruptedDraft={run.holdDraft}
				onChange={onChange}
				onSubmit={onSubmit}
			/>
		);
	}
	const pane = render(<Pane waiting={false} />);
	const name = () =>
		screen.getByRole<HTMLInputElement>("textbox", { name: "Name" });
	const value = `O'Brien said "hello"`;
	try {
		fireEvent.input(name(), { target: { value } });
		expect(name().value).toBe(value);
		pane.rerender(<Pane waiting />);
		expect(screen.queryByRole("textbox")).toBeNull();
		pane.rerender(<Pane waiting={false} />);
		expect(name().value).toBe(value);
		expect(onChange).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Search" }));
		await waitFor(() =>
			expect(onSubmit).toHaveBeenCalledWith(new Map([["name", value]])),
		);
		expect(screen.queryByText(/quotation mark/)).toBeNull();
	} finally {
		pane.unmount();
	}
});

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
				rows.slice(0, 2).map((row, i) => ({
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
	const plain = screen.getByRole<HTMLInputElement>("checkbox", {
		name: "Plain",
	});
	const upper = screen.getByRole<HTMLInputElement>("checkbox", {
		name: "Upper valley",
	});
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
	render(<SearchInputForm {...props} value={saved} />);
	expect(
		screen.getByRole<HTMLInputElement>("checkbox", { name: "Plain" }).checked,
	).toBe(true);
	expect(
		screen.getByRole<HTMLInputElement>("checkbox", { name: "Upper valley" })
			.checked,
	).toBe(true);
});
