// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import { simpleSearchInputDef } from "@/lib/domain";
import { count, eq, gt, input, literal, term } from "@/lib/domain/expression";
import {
	WEB_APPS_RULES,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import {
	previewAsMe,
	previewSessionValues,
} from "@/lib/preview/engine/identity";
import {
	openSearchRunState,
	untouchedSearchAnswers,
	webSearchOpeningState,
} from "@/lib/preview/engine/searchRunState";
import { SearchInputForm } from "../SearchInputForm";

vi.mock(
	"@/components/builder/localization/BuilderLocalizationProvider",
	() => ({
		useBuilderLanguage: () => ({ language: "eng" }),
	}),
);

it.each(["requirement", "validation"])(
	"keeps the opening %s on an untouched Search until an edit",
	async (kind) => {
		const phone = testUuid("opening-phone");
		const total = count(term(input(phone)));
		const message =
			kind === "requirement" ? "Please add a name." : "Please check the name.";
		const fields = [
			simpleSearchInputDef(phone, "phone", "Phone", "text", "phone", {
				default: term(literal("")),
			}),
			simpleSearchInputDef(
				testUuid("opening-name"),
				"case_name",
				"Name",
				"text",
				"case_name",
				kind === "requirement"
					? { required: { when: gt(total, literal(0)), message } }
					: {
							default: term(literal("Ada")),
							validation: { rule: eq(total, literal(0)), message },
						},
			),
		];
		const doc = buildDoc({
			modules: [
				{
					name: "People",
					caseType: "person",
					caseListConfig: { ...caseListConfig([]), searchInputs: fields },
					caseSearchConfig: {},
				},
			],
		});
		const session = previewSessionValues(
			previewAsMe({ id: "worker", name: "Worker" }, doc),
			webAppsDevice(),
		);
		const environment = { doc, moduleUuid: doc.moduleOrder[0] };
		const run = webSearchOpeningState(
			fields,
			openSearchRunState("people", fields, session, environment),
		);
		const onSubmit = vi.fn();
		render(
			<SearchInputForm
				searchInputs={fields}
				caseType={undefined}
				session={session}
				environment={environment}
				platformRules={WEB_APPS_RULES}
				value={run.draft}
				openingAnswers={untouchedSearchAnswers(run)}
				widgetAnswers={run.widgetAnswers}
				onChange={vi.fn()}
				onSubmit={onSubmit}
			/>,
		);
		const name = screen.getByRole("textbox", { name: /Name/ });
		const submit = screen.getByRole<HTMLButtonElement>("button", {
			name: "Search",
		});
		expect(screen.queryByText(message)).toBeNull();
		for (let attempt = 0; attempt < 2; attempt++) {
			fireEvent.click(submit);
			await waitFor(() => expect(submit.disabled).toBe(false));
			expect(screen.getByText(message)).toBeTruthy();
			expect(name.getAttribute("aria-invalid")).toBe("true");
			if (kind === "requirement")
				expect(screen.getByText("Required.")).toBeTruthy();
			expect(onSubmit).not.toHaveBeenCalled();
		}
		fireEvent.input(name, { target: { value: "Maya" } });
		await waitFor(() => expect(screen.queryByText(message)).toBeNull());
		expect(screen.queryByText("Required.")).toBeNull();
		fireEvent.click(submit);
		await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
		expect(onSubmit).toHaveBeenCalledWith(
			new Map([...run.draft, ["case_name", "Maya"]]),
		);
	},
);
