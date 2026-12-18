// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import {
	promptLookupContext,
	promptLookupRows,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import { advancedSearchInputDef } from "@/lib/domain";
import {
	eq,
	input,
	literal,
	matchAll,
	or,
	tableColumn,
	term,
} from "@/lib/domain/expression";
import {
	ANDROID_RULES,
	androidDevice,
	WEB_APPS_RULES,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import {
	previewAsMe,
	previewSessionValues,
} from "@/lib/preview/engine/identity";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import { searchInputInstanceValues } from "@/lib/preview/engine/runtimeBindings";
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

function clinicSearch() {
	if (promptLookupContext.kind !== "available")
		throw new Error("Missing Search table");
	const lookup = previewLookupData({
		projectRevision: "1",
		definitions: promptLookupContext.definitions,
		rowsByTable: promptLookupRows,
	});
	const [table] = lookup.definitions;
	const [code, label] = table.columns;
	const region = testUuid("region");
	const row = tableColumn(table.id, code.id);
	// Both pickers offer the same rows. East is always available, so a
	// worker can change the backup without changing the Clinic filter.
	const options = {
		kind: "lookup" as const,
		tableId: table.id,
		valueColumnId: code.id,
		labelColumnId: label.id,
		filter: or(eq(row, input(region)), eq(row, literal("east"))),
	};
	const searchInputs = [
		advancedSearchInputDef(region, "region", "Region", "text", matchAll(), {
			default: term(literal("north")),
		}),
		advancedSearchInputDef(
			testUuid("clinic"),
			"clinic",
			"Clinic",
			"select",
			matchAll(),
			{ default: term(literal("north")), options },
		),
		advancedSearchInputDef(
			testUuid("backup"),
			"backup",
			"Backup clinics",
			"checkboxes",
			matchAll(),
			{ default: term(literal("north")), options },
		),
	];
	const doc = buildDoc({
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: { ...caseListConfig([]), searchInputs },
				caseSearchConfig: { formsReadSearch: true },
				forms: [{ name: "Check in", type: "followup" }],
			},
		],
	});
	return {
		searchInputs,
		environment: { doc, moduleUuid: doc.moduleOrder[0], lookup },
	};
}

function expectClinics(
	selected: string,
	offered: "north" | "south",
	checked: string[],
) {
	const clinic = screen.getByRole("combobox", { name: /Clinic/ });
	expect(clinic.textContent).toContain(selected);
	const backups = screen.getAllByRole<HTMLInputElement>("checkbox");
	expect(backups.map((box) => box.value)).toEqual(["east", offered]);
	expect(backups.filter((box) => box.checked).map((box) => box.value)).toEqual(
		checked,
	);
}

it.each([
	{
		platform: "Android",
		when: "only after a checkbox changes",
		device: androidDevice(),
		rules: ANDROID_RULES,
		afterTyping: "north",
	},
	{
		platform: "Web Apps",
		when: "as soon as Region changes",
		device: webAppsDevice(),
		rules: WEB_APPS_RULES,
		afterTyping: "south",
	},
] as const)(
	"$platform Search refreshes Clinic choices $when",
	async ({ device, rules, afterTyping }) => {
		const { searchInputs, environment } = clinicSearch();
		const { doc, moduleUuid } = environment;
		const session = previewSessionValues(
			previewAsMe({ id: "worker", name: "Worker" }, doc),
			device,
		);
		let draft = new Map<string, string>();
		const answers = () =>
			Object.fromEntries(
				searchInputInstanceValues(searchInputs, draft, {
					searchAnswerSource: rules.searchAnswerSource,
				}),
			);
		function Search({ restored }: { restored?: Map<string, string> }) {
			const run = useSearchInputRunState({
				scopeKey: moduleUuid,
				searchInputs,
				environment,
				session,
				rules,
				onDraftAnswers: (_, values) => {
					draft = new Map(Object.entries(values));
				},
			});
			return run.pending ? null : (
				<SearchInputForm
					scopeKey={moduleUuid}
					searchInputs={searchInputs}
					caseType={doc.caseTypes?.[0]}
					environment={environment}
					session={session}
					platformRules={rules}
					value={restored ?? run.draft}
					openingAnswers={run.openingAnswers}
					widgetAnswers={run.widgetAnswers}
					onChange={run.changeDraft}
				/>
			);
		}
		const { unmount, rerender } = render(<Search />);
		vi.useFakeTimers();
		try {
			expectClinics("North & coast", "north", ["north"]);
			const region = screen.getByRole<HTMLInputElement>("textbox", {
				name: /Region/,
			});
			expect(region.value).toBe("north");
			fireEvent.input(region, { target: { value: "south" } });
			const selected = afterTyping === "north" ? "North & coast" : "Choose one";
			const checked = afterTyping === "north" ? ["north"] : [];
			expectClinics(selected, afterTyping, checked);

			// Acknowledging the edited Region must leave Android's lists alone.
			await act(() => vi.advanceTimersByTimeAsync(300));
			expect(answers()).toEqual(
				afterTyping === "north"
					? { region: "south", clinic: "north", backup: "north" }
					: { region: "south" },
			);
			expectClinics(selected, afterTyping, checked);

			// Android repaints the spinner alone. North remains visibly checked,
			// even though the manager drops it from both answers.
			fireEvent.click(screen.getByRole("checkbox", { name: "East" }));
			expectClinics("Choose one", afterTyping, ["east", ...checked]);
			await act(() => vi.advanceTimersByTimeAsync(300));
			expect(answers()).toEqual({ region: "south", backup: "east" });
			expectClinics("Choose one", afterTyping, ["east", ...checked]);

			// Once the filter admits North again, unticking East collects
			// the checkboxes still marked on the screen.
			fireEvent.input(region, { target: { value: "north" } });
			fireEvent.click(screen.getByRole("checkbox", { name: "East" }));
			await act(() => vi.advanceTimersByTimeAsync(300));
			expectClinics("Choose one", "north", checked);
			expect(answers()).toEqual(
				afterTyping === "north"
					? { region: "north", backup: "north" }
					: { region: "north" },
			);

			// An external restore draws the current rows and saved checks.
			const restored = new Map([
				["region", "south"],
				["backup", "south"],
			]);
			rerender(<Search restored={restored} />);
			expectClinics("Choose one", "south", ["south"]);
		} finally {
			unmount();
			vi.useRealTimers();
		}
	},
);
