// @vitest-environment happy-dom
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { createRef, useImperativeHandle, useMemo } from "react";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import {
	promptLookupContext,
	promptLookupRows,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import { type SearchInputDef, simpleSearchInputDef } from "@/lib/domain";
import {
	count,
	eq,
	gt,
	input,
	literal,
	matchesPattern,
	tableColumn,
	term,
} from "@/lib/domain/expression";
import {
	WEB_APPS_RULES,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import {
	previewAsMe,
	previewSessionValues,
} from "@/lib/preview/engine/identity";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import {
	openSearchRunState,
	webSearchOpeningState,
} from "@/lib/preview/engine/searchRunState";
import {
	useCompletedStandingSearchAnswers,
	useSetPreviewStandingSearchState,
} from "@/lib/preview/hooks/usePreviewStandingSearch";
import {
	type SearchInputRunState,
	useSearchInputRunState,
} from "@/lib/preview/hooks/useSearchInputRunState";
import { beginSearch, settleSearch } from "@/lib/session/previewSearchState";
import { BuilderSessionProvider } from "@/lib/session/provider";
import { type SearchFormClear, SearchInputForm } from "../SearchInputForm";

vi.mock("@/lib/preview/engine/openSearchRangesAction", () => ({
	openSearchRangesAction: vi.fn(),
}));

vi.mock(
	"@/components/builder/localization/BuilderLocalizationProvider",
	() => ({
		useBuilderLanguage: () => ({ language: "eng" }),
	}),
);

function openingSearch(
	kind: "requirement" | "validation",
	evaluateOnDevice?: () => Promise<boolean>,
) {
	const phone = testUuid("opening-phone");
	const name = testUuid("opening-name");
	const total = count(term(input(phone)));
	const rule = evaluateOnDevice
		? matchesPattern(input(name), "^[A-Z]")
		: eq(total, literal(0));
	const message =
		kind === "requirement" ? "Please add a name." : "Please check the name.";
	const fields = [
		simpleSearchInputDef(phone, "phone", "Phone", "text", "phone", {
			default: term(literal("")),
			allowBlank: true,
		}),
		simpleSearchInputDef(
			name,
			"case_name",
			"Name",
			"text",
			"case_name",
			kind === "requirement"
				? { required: { when: gt(total, literal(0)), message } }
				: {
						default: term(literal("Ada")),
						validation: { rule, message },
					},
		),
	];
	const doc = buildDoc({
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: { ...caseListConfig([]), searchInputs: fields },
				caseSearchConfig: { formsReadSearch: true, searchOnClear: true },
			},
		],
	});
	const session = previewSessionValues(
		previewAsMe({ id: "worker", name: "Worker" }, doc),
		webAppsDevice(),
	);
	const moduleUuid = doc.moduleOrder[0];
	const onSubmit = vi.fn();
	const onChange = vi.fn();
	const runRef = createRef<
		SearchInputRunState & {
			answers: ReturnType<typeof useCompletedStandingSearchAnswers>;
			setStanding: ReturnType<typeof useSetPreviewStandingSearchState>;
		}
	>();
	const clearRef = createRef<SearchFormClear>();
	function ControlledSearch({ scope }: { scope: string }) {
		const answers = useCompletedStandingSearchAnswers(doc);
		const setStanding = useSetPreviewStandingSearchState();
		const environment = useMemo(
			() => ({ doc, moduleUuid, earlierSearchAnswers: answers }),
			[answers],
		);
		const current = useSearchInputRunState({
			scopeKey: scope,
			searchInputs: fields,
			session,
			environment,
			rules: WEB_APPS_RULES,
		});
		useImperativeHandle(runRef, () => ({ ...current, answers, setStanding }));
		return (
			<SearchInputForm
				clearRef={clearRef}
				searchInputs={fields}
				caseType={undefined}
				session={session}
				evaluateOnDevice={evaluateOnDevice}
				environment={environment}
				platformRules={WEB_APPS_RULES}
				value={current.draft}
				openingAnswers={current.openingAnswers}
				widgetAnswers={current.widgetAnswers}
				onChange={(next) => {
					onChange(next);
					current.changeDraft(next);
				}}
				onSubmit={(next) => {
					onSubmit(next);
					current.submit(next);
				}}
			/>
		);
	}
	const { unmount, rerender } = render(<ControlledSearch scope="people" />, {
		wrapper: BuilderSessionProvider,
	});
	if (!runRef.current) throw new Error("Search did not open");
	return {
		message,
		moduleUuid,
		run: runRef.current,
		standingAnswers: () => runRef.current?.answers,
		onSubmit,
		onChange,
		unmount,
		reopen: () => rerender(<ControlledSearch scope="revised" />),
		clear: () => {
			runRef.current?.clear();
			clearRef.current?.clear(true);
		},
	};
}

it("keeps a choice offered by the starting address until a worker edits the Search", async () => {
	if (promptLookupContext.kind !== "available")
		throw new Error("Missing Search table");
	const [table] = promptLookupContext.definitions;
	const village = testUuid("opening-village");
	const fields: SearchInputDef[] = [
		{
			uuid: village,
			kind: "address",
			type: "address",
			name: "village",
			label: "Village",
			savedDefault: "Old address",
		},
		simpleSearchInputDef(
			testUuid("opening-district"),
			"district",
			"District",
			"select",
			"district",
			{
				default: term(literal("south")),
				options: {
					kind: "query",
					tableId: table.id,
					rows: {
						kind: "table-rows",
						tableId: table.id,
						where: [gt(count(term(input(village))), literal(0))],
					},
					rowLabel: term(tableColumn(table.id, table.columns[1].id)),
					rowValue: term(tableColumn(table.id, table.columns[0].id)),
				},
			},
		),
		simpleSearchInputDef(
			testUuid("opening-worker-name"),
			"case_name",
			"Name",
			"text",
			"case_name",
		),
	];
	const doc = buildDoc({
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: { ...caseListConfig([]), searchInputs: fields },
			},
		],
	});
	const session = previewSessionValues(
		previewAsMe({ id: "worker", name: "Worker" }, doc),
		webAppsDevice(),
	);
	const environment = {
		doc,
		moduleUuid: doc.moduleOrder[0],
		lookup: previewLookupData({
			projectRevision: "1",
			definitions: [table],
			rowsByTable: promptLookupRows,
		}),
	};
	const opened = webSearchOpeningState(
		fields,
		openSearchRunState("people", fields, session, environment),
	);
	expect(opened.defaults.get("district")).toBe("south");
	expect(opened.draft.has("village")).toBe(false);
	const onChange = vi.fn();
	render(
		<SearchInputForm
			searchInputs={fields}
			caseType={undefined}
			session={session}
			environment={environment}
			platformRules={WEB_APPS_RULES}
			value={opened.draft}
			openingAnswers={opened.defaults}
			widgetAnswers={opened.widgetAnswers}
			onChange={onChange}
		/>,
		{ wrapper: BuilderSessionProvider },
	);
	const district = screen.getByRole("combobox", { name: /District/ });
	expect(district.textContent).toContain("South");
	fireEvent.input(screen.getByRole("textbox", { name: /Name/ }), {
		target: { value: "Maya" },
	});
	await waitFor(() =>
		expect(onChange).toHaveBeenLastCalledWith(new Map([["case_name", "Maya"]])),
	);
	expect(district.textContent).toContain("Choose one");
});

it("keeps Name optional when the debounced Phone checkbox edits cancel out", async () => {
	vi.useFakeTimers();
	try {
		const { onChange, run, unmount } = openingSearch("requirement");
		try {
			// Happy DOM activates a wrapping label during bubbling, before
			// React's delegated click can cancel it. Clicking the Base UI span
			// would then activate the input twice. The label toggles it once.
			const toggleBlank = async () => {
				const label = screen.getByText<HTMLLabelElement>(
					"Include results where 'Phone' is blank",
				);
				expect(label.control?.matches(":disabled")).toBe(false);
				await act(async () => {
					fireEvent.click(label);
				});
			};
			const checked = () =>
				screen.getByRole("checkbox").getAttribute("aria-checked");
			expect(checked()).toBe("false");
			expect(screen.getByText("Required.")).toBeTruthy();
			await toggleBlank();
			expect(checked()).toBe("true");
			expect(screen.getByText("Required.")).toBeTruthy();
			await toggleBlank();
			expect(checked()).toBe("false");
			expect(screen.queryByText("Required.")).toBeNull();
			expect(onChange).not.toHaveBeenCalled();

			await act(() => vi.advanceTimersByTimeAsync(300));
			expect(onChange).toHaveBeenCalledOnce();
			expect(onChange).toHaveBeenCalledWith(run.draft);
			expect(screen.queryByText("Required.")).toBeNull();
		} finally {
			unmount();
		}
	} finally {
		vi.useRealTimers();
	}
});

it.each(["requirement", "validation"] as const)(
	"keeps the opening %s on an untouched Search until an edit",
	async (kind) => {
		const { run, message, onSubmit } = openingSearch(kind);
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

// Hold the device reply, leaving the opening and posted checks, the draft
// acknowledgement and the submit decision to the running Search screen.
function pendingCheck() {
	const started = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<boolean>();
	const worker = vi.fn(async () => true);
	const search = openingSearch("validation", worker);
	const name = screen.getByRole<HTMLInputElement>("textbox", { name: /Name/ });
	const submit = screen.getByRole<HTMLButtonElement>("button", {
		name: "Search",
	});
	return {
		...search,
		name,
		submit,
		worker,
		started: started.promise,
		hold: () => {
			worker.mockImplementationOnce(() => {
				started.resolve();
				return reply.promise;
			});
		},
		release: async (result: boolean | Error) => {
			await act(async () => {
				if (result instanceof Error) {
					reply.reject(result);
					await expect(reply.promise).rejects.toBe(result);
				} else {
					reply.resolve(result);
					await reply.promise;
				}
			});
		},
	};
}

it("keeps a pending press when the parent acknowledges the same edit", async () => {
	const search = pendingCheck();
	vi.useFakeTimers();
	try {
		try {
			search.hold();
			fireEvent.input(search.name, { target: { value: "Maya" } });
			fireEvent.click(search.submit);
			await search.started;
			expect(search.onChange).not.toHaveBeenCalled();
			await act(() => vi.advanceTimersByTimeAsync(300));
			expect(search.onChange).toHaveBeenCalledOnce();
			expect(search.submit.disabled).toBe(true);
		} finally {
			await search.release(true);
		}
		expect(search.onSubmit).toHaveBeenCalledOnce();
		expect(search.onSubmit).toHaveBeenCalledWith(
			new Map([...search.run.draft, ["case_name", "Maya"]]),
		);
	} finally {
		search.unmount();
		vi.useRealTimers();
	}
});

it.each([
	{ kind: "completed", matchCount: 1 },
	{ kind: "failed", reason: "error" },
] as const)(
	"keeps the newer Search when older Results are $kind",
	async (outcome) => {
		const previous = window.history.state;
		const search = pendingCheck();
		const { moduleUuid, run, name, submit, onSubmit } = search;
		try {
			// On desktop Web Apps the pane stays open beside inline Results.
			const first = beginSearch(undefined, run.requestAnswers(run.draft));
			act(() => {
				run.submit(run.draft);
				run.setStanding(moduleUuid, first);
			});
			const before = search.standingAnswers();
			search.hold();
			try {
				fireEvent.input(name, { target: { value: "Maya" } });
				fireEvent.click(submit);
				await search.started;
				act(() => {
					run.setStanding(moduleUuid, settleSearch(first, 1, outcome));
				});
				const after = search.standingAnswers();
				expect(after).not.toBe(before);
				expect(after?.get(moduleUuid)?.case_name).toBe(
					outcome.kind === "completed" ? "Ada" : undefined,
				);
				expect(submit.disabled).toBe(true);
			} finally {
				await search.release(true);
			}
			expect(onSubmit).toHaveBeenCalledOnce();
			expect(onSubmit).toHaveBeenCalledWith(
				new Map([...run.draft, ["case_name", "Maya"]]),
			);
		} finally {
			search.unmount();
			window.history.replaceState(previous, "");
		}
	},
);

it.each(["edit", "reopen", "clear"] as const)(
	"retires a pending opening check on %s",
	async (action) => {
		const search = pendingCheck();
		const { name, submit, worker, onSubmit } = search;
		search.hold();
		try {
			fireEvent.click(submit);
			await waitFor(() => expect(worker).toHaveBeenCalledOnce());
			expect(submit.disabled).toBe(true);
			expect(name.matches(":disabled")).toBe(false);
			if (action === "clear") {
				await act(async () => search.clear());
				await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
				expect(onSubmit).toHaveBeenCalledWith(new Map());
				expect(name.value).toBe("");
			} else if (action === "reopen") {
				search.reopen();
			} else {
				fireEvent.input(name, { target: { value: "Maya" } });
			}
			expect(submit.disabled).toBe(false);
		} finally {
			await search.release(action === "reopen" ? new Error("Retired") : true);
		}
		expect(onSubmit).toHaveBeenCalledTimes(action === "clear" ? 1 : 0);
		expect(screen.queryByRole("alert")).toBeNull();
		if (action === "edit") {
			expect(name.value).toBe("Maya");
			fireEvent.click(submit);
			await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
			expect(onSubmit).toHaveBeenCalledWith(
				new Map([...search.run.draft, ["case_name", "Maya"]]),
			);
		}
	},
);

it("keeps Search available when an edit corrects an outstanding retry", async () => {
	const search = pendingCheck();
	const { name, submit, worker, message, onSubmit } = search;
	worker.mockResolvedValueOnce(false);
	fireEvent.input(name, { target: { value: "ada" } });
	fireEvent.click(submit);
	await screen.findByText(message);
	search.hold();
	try {
		fireEvent.click(submit);
		await waitFor(() => expect(worker).toHaveBeenCalledTimes(2));
		expect(submit.disabled).toBe(true);
		fireEvent.input(name, { target: { value: "Maya" } });
		await waitFor(() => expect(screen.queryByText(message)).toBeNull());
	} finally {
		await search.release(false);
	}
	expect(screen.queryByText(message)).toBeNull();
	expect(submit.disabled).toBe(false);
	expect(onSubmit).not.toHaveBeenCalled();
	fireEvent.click(submit);
	await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
});
