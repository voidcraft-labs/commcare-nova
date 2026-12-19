// @vitest-environment happy-dom
import {
	act,
	fireEvent,
	render,
	renderHook,
	screen,
	waitFor,
} from "@testing-library/react";
import {
	createRef,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
} from "react";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	addressChoiceSearch,
	promptLookupContext,
	promptLookupRows,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import {
	hiddenSearchInputDef,
	lookupTableIdSchema,
	type SearchInputDef,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	and,
	count,
	eq,
	gt,
	ifExpr,
	input,
	literal,
	matchAll,
	matchesPattern,
	prop,
	sessionContext,
	term,
	whenInput,
} from "@/lib/domain/expression";
import { assertAdmittedPreviewDoc } from "@/lib/preview/__tests__/fixtures/admittedDoc";
import {
	WEB_APPS_RULES,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import {
	previewAsMe,
	previewSessionValues,
} from "@/lib/preview/engine/identity";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import type { SearchScreenXPath } from "@/lib/preview/engine/searchExpressionEvaluation";
import {
	openSearchRunState,
	searchPromptKeys,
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
import { searchAfterClear } from "@/lib/preview/searchStanding";
import { evaluateAsync } from "@/lib/preview/xpath/asyncEvaluator";
import { toBoolean } from "@/lib/preview/xpath/coerce";
import { useSetPreviewSearchInputs } from "@/lib/session/hooks";
import {
	beginSearch,
	manualSearch,
	searchInputsGivenIn,
	searchWithLatestInputs,
	settleSearch,
} from "@/lib/session/previewSearchState";
import {
	BuilderSessionProvider,
	useBuilderSession,
} from "@/lib/session/provider";
import type { PreviewSearchAnswers } from "@/lib/session/types";
import { type SearchFormClear, SearchInputForm } from "../SearchInputForm";

vi.mock("@/lib/preview/engine/openSearchRangesAction", () => ({
	openSearchRangesAction: vi.fn(),
}));

const previewLanguage = vi.hoisted(() => ({ language: "eng" }));
vi.mock(
	"@/components/builder/localization/BuilderLocalizationProvider",
	() => ({
		useBuilderLanguage: () => previewLanguage,
	}),
);

function openingSearch(
	kind: "requirement" | "validation" | "post" | "draft",
	evaluateOnDevice?: () => Promise<boolean>,
) {
	const phone = testUuid("opening-phone");
	const name = testUuid("opening-name");
	const total = count(term(input(phone)));
	const rule = evaluateOnDevice
		? matchesPattern(input(name), "^[A-Z]")
		: kind === "post"
			? gt(total, literal(0))
			: eq(total, literal(0));
	const message =
		kind === "requirement" ? "Please add a name." : "Please check the name.";
	const fields: SearchInputDef[] = [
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
	let lookup: ReturnType<typeof previewLookupData> | undefined;
	if (kind === "post" || kind === "draft") {
		if (promptLookupContext.kind !== "available")
			throw new Error("The prompt fixture needs its lookup tables.");
		lookup = previewLookupData({
			projectRevision: "1",
			definitions: promptLookupContext.definitions,
			rowsByTable: promptLookupRows,
		});
		const tableId = lookup.definitions[0].id;
		const populated = gt(
			count({ kind: "table-rows", tableId, where: [] }),
			literal(0),
		);
		const region = testUuid("opening-region");
		fields.push(
			kind === "draft"
				? hiddenSearchInputDef(
						region,
						"region",
						"Region",
						ifExpr(populated, term(literal("North")), term(literal("South"))),
					)
				: simpleSearchInputDef(region, "region", "Region", "text", "region", {
						required: {
							when: and(eq(total, literal(0)), populated),
							message: "Please add a region.",
						},
					}),
		);
	}
	const caseDatabase = { rows: [], indices: [] };
	if (evaluateOnDevice && kind !== "post") {
		fields.push(
			simpleSearchInputDef(
				testUuid("opening-clinic"),
				"clinic",
				"Clinic",
				"select",
				"clinic",
				{
					options: {
						kind: "restored-case-names",
						tableId: lookupTableIdSchema.parse(
							"0199abcd-deaf-7000-a000-000000000001",
						),
						caseType: "clinic",
					},
				},
			),
		);
	}
	const doc = buildDoc({
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: { ...caseListConfig([]), searchInputs: fields },
				caseSearchConfig: { formsReadSearch: true, searchOnClear: true },
				forms: [{ name: "Review person", type: "followup" }],
			},
		],
	});
	const session = previewSessionValues(
		previewAsMe({ id: "worker", name: "Worker" }, doc),
		webAppsDevice(),
	);
	const moduleUuid = doc.moduleOrder[0];
	const form = doc.formOrder[moduleUuid][0];
	const onSubmit = vi.fn();
	const onChange = vi.fn();
	const published = vi.fn();
	const rejectedPost = Promise.withResolvers<void>();
	const runRef = createRef<
		SearchInputRunState & {
			answers: ReturnType<typeof useCompletedStandingSearchAnswers>;
			latest: PreviewSearchAnswers | undefined;
			setStanding: ReturnType<typeof useSetPreviewStandingSearchState>;
		}
	>();
	const clearRef = createRef<SearchFormClear>();
	function ControlledSearch({
		scope,
		snapshot = lookup,
		covered = false,
	}: {
		scope: string;
		snapshot?: typeof lookup | null;
		covered?: boolean;
	}) {
		const answers = useCompletedStandingSearchAnswers(doc);
		const setStanding = useSetPreviewStandingSearchState();
		const setInputs = useSetPreviewSearchInputs();
		const latest = useBuilderSession(
			(state) =>
				searchInputsGivenIn(state.previewSearchInputs, state.previewSessionId)[
					moduleUuid
				],
		);
		const environment = useMemo(
			() => ({
				doc,
				moduleUuid,
				caseDatabase,
				earlierSearchAnswers: answers,
				searchFormCommand: { kind: "form" as const, module: moduleUuid, form },
				lookup: snapshot ?? undefined,
			}),
			[answers, snapshot],
		);
		const current = useSearchInputRunState({
			scopeKey: scope,
			onDraftAnswers: (module, values) => {
				published(module, values);
				setInputs(module, values);
			},
			searchInputs: fields,
			session,
			environment,
			evaluateOnDevice,
			rules: WEB_APPS_RULES,
			lookupLoading: snapshot === null,
		});
		useImperativeHandle(runRef, () => ({
			...current,
			answers,
			latest,
			setStanding,
		}));
		const searchCovered = useRef(false);
		useLayoutEffect(() => {
			searchCovered.current = covered;
		}, [covered]);
		if (current.pending || covered) return null;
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
				hasPostedErrors={current.hasPostedErrors}
				onPostErrors={(rejected, alreadyPublished) => {
					current.recordPostErrors(rejected, alreadyPublished);
					if (rejected) rejectedPost.resolve();
				}}
				widgetAnswers={current.widgetAnswers}
				onInterruptedDraft={(next) =>
					current.holdDraft(next, searchCovered.current)
				}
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
	const interrupt = () => {
		rerender(<ControlledSearch scope="people" snapshot={null} />);
		expect(screen.queryByRole("textbox", { name: /Name/ })).toBeNull();
	};
	return {
		message,
		moduleUuid,
		fields,
		published,
		rejectedPost: rejectedPost.promise,
		interrupt,
		run: runRef.current,
		current: () => runRef.current,
		refresh: (regions: "same" | "empty") => {
			interrupt();
			const snapshot =
				lookup && regions === "empty"
					? previewLookupData({
							projectRevision: "2",
							definitions: lookup.definitions,
							rowsByTable: new Map([[lookup.definitions[0].id, []]]),
						})
					: lookup;
			rerender(<ControlledSearch scope="people" snapshot={snapshot} />);
		},
		standingAnswers: () => runRef.current?.answers,
		onSubmit,
		onChange,
		unmount,
		cover: (scope = "people") =>
			rerender(<ControlledSearch scope={scope} covered />),
		back: () => rerender(<ControlledSearch scope="people" />),
		reopen: () => rerender(<ControlledSearch scope="revised" />),
		clear: () => {
			runRef.current?.clear();
			runRef.current?.setStanding(moduleUuid, manualSearch());
			clearRef.current?.clear(searchAfterClear(true, WEB_APPS_RULES, 992));
		},
	};
}

it("keeps the last edit when a menu covers Search before the typing delay", async () => {
	const search = openingSearch("draft");
	vi.useFakeTimers();
	try {
		act(() => search.run.submit(search.run.draft));
		const prior = search.current()?.submitted;
		expect(prior?.get("case_name")).toBe("Ada");
		expect(prior?.get("region")).toBe("North");
		const name = screen.getByRole("textbox", { name: /Name/ });
		fireEvent.input(name, { target: { value: "May" } });
		fireEvent.input(name, { target: { value: "Maya" } });
		// Each keystroke cancels the preceding timer. None should send
		// the intermediate value while the worker is still typing.
		expect(search.published).not.toHaveBeenCalled();
		expect(search.current()?.draft.get("case_name")).toBe("Ada");
		search.cover();
		expect(search.current()?.latest).toMatchObject({
			case_name: "Maya",
			region: "North",
		});
		search.back();
		await act(() => vi.advanceTimersByTimeAsync(300));
		const returned = screen.getByRole<HTMLInputElement>("textbox", {
			name: /Name/,
		});
		expect(returned.value).toBe("Maya");
		expect(search.current()?.submitted).toBe(prior);
		expect(search.published).toHaveBeenCalledOnce();
		expect(search.onChange).not.toHaveBeenCalled();
		expect(search.onSubmit).not.toHaveBeenCalled();
	} finally {
		search.unmount();
		vi.useRealTimers();
	}
});

it("discards pending typing when a menu covers a different Search", async () => {
	const search = openingSearch("draft");
	vi.useFakeTimers();
	try {
		fireEvent.input(screen.getByRole("textbox", { name: /Name/ }), {
			target: { value: "Maya" },
		});
		search.cover("revised");
		search.reopen();
		await act(() => vi.advanceTimersByTimeAsync(300));
		expect(search.current()?.draft.get("case_name")).toBe("Ada");
		expect(search.current()?.latest).toBeUndefined();
		expect(search.published).not.toHaveBeenCalled();
	} finally {
		search.unmount();
		vi.useRealTimers();
	}
});

it("gives Back an interrupted edit once with the refreshed hidden answer", async () => {
	const search = openingSearch("draft");
	vi.useFakeTimers();
	try {
		const prior = search.run.requestAnswers(search.run.draft);
		expect(prior).toMatchObject({ case_name: "Ada", region: "North" });
		const results = settleSearch(beginSearch(undefined, prior), 1, {
			kind: "completed",
			matchCount: 1,
		});
		if (results?.kind !== "completed") throw new Error("Missing Results.");
		fireEvent.input(screen.getByRole("textbox", { name: /Name/ }), {
			target: { value: "Maya" },
		});
		search.refresh("empty");
		const latest = search.current()?.latest;
		expect(latest).toMatchObject({ case_name: "Maya", region: "South" });
		expect(
			searchWithLatestInputs(results, latest, searchPromptKeys(search.fields)),
		).toMatchObject({ kind: "running", answers: latest });
		await act(() => vi.advanceTimersByTimeAsync(300));
		expect(search.published).toHaveBeenCalledOnce();
		expect(search.onSubmit).not.toHaveBeenCalled();
	} finally {
		search.unmount();
		vi.useRealTimers();
	}
});

it("discards an interrupted edit when a different Search opens", async () => {
	const search = openingSearch("draft");
	vi.useFakeTimers();
	try {
		fireEvent.input(screen.getByRole("textbox", { name: /Name/ }), {
			target: { value: "Maya" },
		});
		search.interrupt();
		expect(search.published).not.toHaveBeenCalled();
		search.reopen();
		await act(() => vi.advanceTimersByTimeAsync(300));
		expect(search.current()?.draft.get("case_name")).toBe("Ada");
		expect(search.current()?.latest).toBeUndefined();
		expect(search.published).not.toHaveBeenCalled();
	} finally {
		search.unmount();
		vi.useRealTimers();
	}
});

it("refreshes a hidden default after typing and keeps the answer once posted", async () => {
	const search = openingSearch("draft");
	try {
		vi.useFakeTimers();
		try {
			fireEvent.input(screen.getByRole("textbox", { name: /Name/ }), {
				target: { value: "Maya" },
			});
			await act(() => vi.advanceTimersByTimeAsync(300));
		} finally {
			vi.useRealTimers();
		}
		expect(search.current()?.latest).toMatchObject({
			case_name: "Maya",
			region: "North",
		});
		search.refresh("empty");
		expect(search.published).toHaveBeenCalledOnce();
		fireEvent.click(screen.getByRole("button", { name: "Search" }));
		await waitFor(() => expect(search.onSubmit).toHaveBeenCalledOnce());
		const submitted = search.current()?.submitted;
		expect(submitted?.get("case_name")).toBe("Maya");
		expect(submitted?.get("region")).toBe("South");
		search.refresh("same");
		expect(search.current()?.submitted).toBe(submitted);
		expect(search.current()?.draft.get("region")).toBe("South");
		search.reopen();
		expect(search.current()?.openingAnswers?.get("region")).toBe("North");
	} finally {
		search.unmount();
	}
});

it("keeps a cleared hidden widget blank when a refresh interrupts typing", () => {
	const search = openingSearch("draft");
	try {
		act(() => search.current()?.clear());
		fireEvent.input(screen.getByRole("textbox", { name: /Name/ }), {
			target: { value: "Maya" },
		});
		search.refresh("empty");
		expect(search.current()?.draft.get("region")).toBe("");
		expect(search.current()?.latest).toEqual({ case_name: "Maya" });
	} finally {
		search.unmount();
	}
});

it.each([
	["draft", "before"],
	["draft", "after"],
	["validation", "before"],
] as const)(
	"publishes a rejected Search once for %s inputs %s the typing delay",
	async (kind, timing) => {
		const search = openingSearch(kind);
		const submitted = search.run.submitted;
		vi.useFakeTimers();
		try {
			fireEvent.input(screen.getByRole("textbox", { name: /Phone/ }), {
				target: { value: "123" },
			});
			if (timing === "after") await act(() => vi.advanceTimersByTimeAsync(300));
			expect(search.published).toHaveBeenCalledTimes(
				timing === "after" ? 1 : 0,
			);
			await act(async () => {
				fireEvent.click(screen.getByRole("button", { name: "Search" }));
				await search.rejectedPost;
			});
			expect(screen.getByText(search.message)).toBeTruthy();
			expect(search.current()?.latest).toEqual({
				case_name: "Ada",
				phone: "123",
				...(kind === "draft" && { region: "North" }),
			});
			await act(() => vi.advanceTimersByTimeAsync(300));
			expect(search.published).toHaveBeenCalledOnce();
			expect(search.current()?.submitted).toBe(submitted);
			expect(search.onSubmit).not.toHaveBeenCalled();
		} finally {
			search.unmount();
			vi.useRealTimers();
		}
	},
);

it("keeps failed Web Apps posts across a table refresh without replacing Results", async () => {
	const search = openingSearch("post");
	const press = () =>
		fireEvent.click(screen.getByRole("button", { name: "Search" }));
	const answer = (value: string) =>
		fireEvent.input(screen.getByRole("textbox", { name: /Phone/ }), {
			target: { value },
		});
	try {
		// The empty Phone default counts at opening. The untouched post
		// omits it, so Name fails its check and Region becomes required.
		expect(screen.queryByText("Required.")).toBeNull();
		press();
		await screen.findByText(search.message);
		expect(screen.getByText("Required.")).toBeTruthy();
		search.refresh("same");
		expect(screen.getByText("Required.")).toBeTruthy();
		await screen.findByText(search.message);
		expect(screen.getByText("Please add a region.")).toBeTruthy();
		expect(search.current()?.hasSubmitted).toBe(false);
		expect(search.onSubmit).not.toHaveBeenCalled();

		answer("123");
		await waitFor(() => expect(screen.queryByText(search.message)).toBeNull());
		expect(search.current()?.hasPostedErrors).toBe(false);
		press();
		await waitFor(() => expect(search.onSubmit).toHaveBeenCalledOnce());
		const submitted = search.current()?.submitted;
		expect(submitted?.get("phone")).toBe("123");
		answer("");
		press();
		await screen.findByText(search.message);
		search.refresh("empty");
		await screen.findByText(search.message);
		expect(screen.queryByText("Required.")).toBeNull();
		expect(screen.queryByText("Please add a region.")).toBeNull();
		expect(search.current()?.submitted).toBe(submitted);
		expect(search.onSubmit).toHaveBeenCalledOnce();
	} finally {
		search.unmount();
	}
});

function renderRegionCheck(
	placement: "hidden" | "hidden-only" | "grouped" | "address",
	localizeValidationMessage?: (source: string) => string,
) {
	const region = testUuid("search-region");
	const location = { uuid: testUuid("location-group"), label: "Ubicación" };
	const searchInputGroups = placement === "grouped" ? [location] : undefined;
	const start = term(literal(`O'Brien "South"`));
	const prompts: SearchInputDef[] = [
		placement === "address"
			? {
					kind: "address",
					type: "address",
					uuid: region,
					name: "region",
					label: "Region",
					default: start,
				}
			: placement !== "grouped"
				? hiddenSearchInputDef(region, "region", "Region", start)
				: simpleSearchInputDef(region, "region", "Region", "text", "region", {
						default: start,
					}),
	];
	if (placement !== "hidden-only")
		prompts.unshift(
			simpleSearchInputDef(
				testUuid("name"),
				"name",
				"Name",
				"text",
				"case_name",
			),
		);
	const fields = searchInputGroups
		? prompts.map((input) => ({ ...input, group: location.uuid }))
		: prompts;
	const byRegion = whenInput(
		input(region),
		eq(prop("person", "region"), input(region)),
	);
	const searchCondition =
		placement === "hidden-only"
			? ifExpr(
					matchesPattern(sessionContext("username"), "^Worker$"),
					byRegion,
					matchAll(),
				)
			: byRegion;
	const built = buildDoc({
		caseTypes: [
			{
				name: "person",
				properties: [
					{ name: "case_name", label: "Name", data_type: "text" },
					{ name: "region", label: "Region", data_type: "text" },
				],
			},
		],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: fields,
					searchInputGroups,
					searchCondition,
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ id: "note", kind: "text" })],
					},
				],
			},
		],
	});
	const doc =
		placement === "grouped"
			? editDoc(built, (draft) => {
					draft.localization = {
						sourceLanguage: "eng",
						defaultLanguage: "eng",
						languageOrder: ["eng", "spa"],
						wireCodes: { eng: "en", spa: "es" },
						translations: { spa: {} },
					};
				})
			: built;
	if (placement === "hidden-only" || placement === "address")
		assertAdmittedPreviewDoc(doc);
	const session = previewSessionValues(
		previewAsMe({ id: "worker", name: "Worker" }, doc),
		webAppsDevice(placement === "grouped" ? "es" : "en"),
	);
	const environment = { doc, moduleUuid: doc.moduleOrder[0] };
	const evaluateOnDevice = vi.fn(async (xpath: SearchScreenXPath) =>
		toBoolean(
			await evaluateAsync(xpath.source, {
				contextPath: "",
				position: 1,
				getValue: () => undefined,
				resolveXPathInstance: (key) => xpath.instances.get(key),
			}),
		),
	);
	const onSubmit = vi.fn();
	function RegionSearch() {
		const opened = useSearchInputRunState({
			scopeKey: "people",
			searchInputs: fields,
			session,
			environment,
			rules: WEB_APPS_RULES,
			evaluateOnDevice,
		});
		if (opened.pending) return null;
		if (opened.refusal) throw opened.refusal;
		return (
			<SearchInputForm
				searchInputs={fields}
				searchInputGroups={searchInputGroups}
				searchCondition={searchCondition}
				localizeValidationMessage={localizeValidationMessage}
				caseType={doc.caseTypes?.[0]}
				session={session}
				environment={environment}
				evaluateOnDevice={evaluateOnDevice}
				platformRules={WEB_APPS_RULES}
				value={opened.draft}
				openingAnswers={opened.openingAnswers}
				widgetAnswers={opened.widgetAnswers}
				onChange={opened.changeDraft}
				onSubmit={onSubmit}
			/>
		);
	}
	render(<RegionSearch />, { wrapper: BuilderSessionProvider });
	expect(screen.queryByRole("alert")).toBeNull();
	return { onSubmit, evaluateOnDevice };
}

it.each(["hidden", "hidden-only"] as const)(
	"names the hidden field whose generated check blocks a Web Apps search (%s)",
	async (placement) => {
		const { onSubmit, evaluateOnDevice } = renderRegionCheck(placement);
		const button = await screen.findByRole("button", { name: "Search" });
		expect(screen.queryByRole("textbox", { name: "Region" })).toBeNull();
		if (placement === "hidden-only")
			expect(screen.queryByRole("textbox")).toBeNull();
		// Opening can evaluate a check without enforcing its verdict.
		evaluateOnDevice.mockClear();
		fireEvent.click(button);
		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("Region");
		expect(alert.textContent).toContain("quotation mark");
		expect(alert.textContent).toContain("hidden field");
		expect(alert.textContent).not.toContain("Name");
		if (placement === "hidden-only")
			expect(evaluateOnDevice).toHaveBeenCalled();
		expect(onSubmit).not.toHaveBeenCalled();
	},
);

it("explains a rejected starting address beside the visible Web Apps picker", async () => {
	const { onSubmit } = renderRegionCheck("address");
	fireEvent.click(await screen.findByRole("button", { name: "Search" }));
	const alert = await screen.findByRole("alert");
	expect(alert.textContent).toContain("quotation mark");
	expect(alert.textContent).not.toContain("hidden field");
	expect(onSubmit).not.toHaveBeenCalled();
});

it("moves a Spanish Web Apps error from the collapsed group summary to the field when its group opens", async () => {
	previewLanguage.language = "spa";
	try {
		const localized = "Puede usar un solo tipo de comillas.";
		const { onSubmit } = renderRegionCheck("grouped", (message) =>
			message.includes("quotation mark") ? localized : message,
		);
		const group = await screen.findByRole("button", { name: "Ubicación" });
		fireEvent.click(group);
		expect(screen.queryByRole("textbox", { name: "Region" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Search" }));
		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("La búsqueda necesita atención");
		expect(alert.textContent).toContain(
			"Puede revisar este campo en “Ubicación”",
		);
		expect(alert.textContent).toContain("Region");
		expect(alert.textContent).toContain(localized);
		expect(alert.textContent).not.toContain("hidden field");
		expect(onSubmit).not.toHaveBeenCalled();

		fireEvent.click(group);
		const field = screen.getByRole("textbox", { name: "Region" });
		expect(field.getAttribute("aria-invalid")).toBe("true");
		expect(screen.getByRole("alert").textContent).toBe(localized);
	} finally {
		previewLanguage.language = "eng";
	}
});

it("keeps the starting address choice until a worker submits or edits the Search", async () => {
	const { doc, fields, lookup } = addressChoiceSearch();
	const session = previewSessionValues(
		previewAsMe({ id: "worker", name: "Worker" }, doc),
		webAppsDevice(),
	);
	const environment = {
		doc,
		moduleUuid: doc.moduleOrder[0],
		lookup: previewLookupData(lookup),
	};
	const opened = webSearchOpeningState(
		fields,
		openSearchRunState("people", fields, session, environment),
	);
	expect(opened.defaults.get("district")).toBe("south");
	expect(opened.draft.has("village")).toBe(false);
	const onChange = vi.fn();
	const onSubmit = vi.fn();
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
			onSubmit={onSubmit}
		/>,
		{ wrapper: BuilderSessionProvider },
	);
	const district = screen.getByRole("combobox", { name: /District/ });
	expect(district.textContent).toContain("South");
	fireEvent.click(screen.getByRole("button", { name: "Search" }));
	await waitFor(() =>
		expect(onSubmit).toHaveBeenCalledWith(new Map([["case_name", "Ada"]])),
	);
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
async function pendingCheck(kind: "validation" | "post" = "validation") {
	const started = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<boolean>();
	const worker = vi.fn(async () => true);
	const search = openingSearch(kind, worker);
	const name = await screen.findByRole<HTMLInputElement>("textbox", {
		name: /Name/,
	});
	const run = search.current();
	if (!run) throw new Error("Search did not open");
	expect(worker).toHaveBeenCalledOnce();
	worker.mockClear();
	const submit = screen.getByRole<HTMLButtonElement>("button", {
		name: "Search",
	});
	return {
		...search,
		run,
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

it("ignores a failed post that finishes after a table refresh", async () => {
	const search = await pendingCheck("post");
	try {
		search.worker.mockResolvedValueOnce(true); // Pass the opening check.
		search.hold();
		try {
			fireEvent.click(search.submit);
			await waitFor(() => expect(search.worker).toHaveBeenCalledTimes(2));
			search.refresh("same");
		} finally {
			await search.release(false);
		}
		await screen.findByRole("textbox", { name: /Name/ });
		expect(search.current()?.openingAnswers).toBe(search.run.defaults);
		expect(screen.queryByText("Required.")).toBeNull();
		expect(screen.queryByText(search.message)).toBeNull();
		expect(search.onSubmit).not.toHaveBeenCalled();
	} finally {
		search.unmount();
	}
});

it("runs Search on Clear before the first desktop Search with an opening pattern", async () => {
	const previous = window.history.state;
	const search = await pendingCheck();
	try {
		const before = search.standingAnswers();
		expect(search.name.value).toBe("Ada");
		await act(async () => search.clear());
		await waitFor(() => expect(search.onSubmit).toHaveBeenCalledOnce());
		expect(search.standingAnswers()).not.toBe(before);
		expect(search.onSubmit).toHaveBeenCalledWith(new Map());
		expect(search.name.isConnected).toBe(true);
		expect(search.name.value).toBe("");
		expect(search.worker).not.toHaveBeenCalled();
	} finally {
		search.unmount();
		window.history.replaceState(previous, "");
	}
});

it("keeps a pending press when the parent acknowledges the same edit", async () => {
	const search = await pendingCheck();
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
		const search = await pendingCheck();
		const { moduleUuid, run, name, submit, onSubmit } = search;
		try {
			// On desktop Web Apps the pane stays open beside inline Results.
			const first = beginSearch(undefined, run.requestAnswers(run.draft));
			act(() => {
				run.submit(run.draft);
				run.setStanding(moduleUuid, first);
			});
			expect(name.isConnected).toBe(true);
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
				expect(submit.isConnected).toBe(true);
				expect(submit.disabled).toBe(true);
				expect(search.worker).toHaveBeenCalledOnce();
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

it("uses the completed household Search for required marks and submitted checks", async () => {
	const parent = testUuid("households");
	const child = testUuid("members");
	const id = testUuid("household-cohort");
	const pilot = eq(
		term({ kind: "input", searchInputUuid: id, supplier: parent }),
		literal("Pilot"),
	);
	const fields = [
		simpleSearchInputDef(
			testUuid("member-name"),
			"name",
			"Name",
			"text",
			"case_name",
			{
				required: { when: pilot, message: "Please add a name." },
				validation: { rule: pilot, message: "Choose a pilot household." },
			},
		),
	];
	const doc = buildDoc(
		{
			caseTypes: [
				{ name: "household", properties: [] },
				{ name: "member", parent_type: "household", properties: [] },
			],
			modules: [
				{
					uuid: parent,
					name: "Households",
					caseType: "household",
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: {
						...caseListConfig([]),
						searchInputs: [
							simpleSearchInputDef(id, "cohort", "Cohort", "text", "case_name"),
						],
					},
					forms: [{ name: "Review household", type: "followup" }],
				},
				{
					uuid: child,
					name: "Members",
					caseType: "member",
					parentCaseModuleUuid: parent,
					caseListConfig: { ...caseListConfig([]), searchInputs: fields },
					forms: [{ name: "Review member", type: "followup" }],
				},
			],
		},
		(doc) => {
			doc.modules[parent].searchResultsName = "households";
		},
	);
	const session = previewSessionValues(
		previewAsMe({ id: "worker", name: "Worker" }, doc),
		webAppsDevice(),
	);
	const value = new Map([["name", "Anne"]]);
	const onSubmit = vi.fn();
	const onChange = vi.fn();
	const view = (cohort: string) => (
		<SearchInputForm
			searchInputs={fields}
			caseType={doc.caseTypes?.[1]}
			session={session}
			environment={{
				doc,
				moduleUuid: child,
				earlierSearchAnswers: new Map([[parent, { cohort }]]),
			}}
			platformRules={WEB_APPS_RULES}
			value={value}
			onChange={onChange}
			onSubmit={onSubmit}
		/>
	);
	const { rerender, unmount } = render(view("Regular"), {
		wrapper: BuilderSessionProvider,
	});
	const press = () =>
		fireEvent.click(screen.getByRole("button", { name: "Search" }));
	try {
		expect(screen.queryByText("Required.")).toBeNull();
		press();
		// The Search editor combines the authored message and the guard
		// generated for a case-name query into one message for the worker.
		await screen.findByText(
			"Choose a pilot household. This search can't use both single and double quotation marks. Remove one kind and try again",
		);
		expect(onSubmit).not.toHaveBeenCalled();
		rerender(view("Pilot"));
		await screen.findByText("Required.");
		press();
		await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(value));
		expect(onSubmit).toHaveBeenCalledOnce();
	} finally {
		unmount();
	}
});

it.each(["field", "collection"] as const)(
	"rechecks the opening when an earlier Search changes a choice drawn from its %s",
	async (source) => {
		const parent = testUuid("households");
		const cohort = testUuid("cohort");
		const name = testUuid("member-name");
		const fields = [
			simpleSearchInputDef(name, "name", "Name", "text", "case_name", {
				default: term(literal("Ada")),
				validation: {
					rule: matchesPattern(input(name), "^A"),
					message: "Check the name.",
				},
			}),
			simpleSearchInputDef(
				testUuid("selected-cohort"),
				"selected",
				"Selected cohort",
				"select",
				"case_name",
				{
					default: term(literal("Pilot")),
					options: {
						kind: "query",
						tableId: lookupTableIdSchema.parse(
							"0199abcd-deaf-7000-a000-000000000001",
						),
						rows:
							source === "field"
								? term({
										kind: "input",
										searchInputUuid: cohort,
										supplier: parent,
									})
								: term({ kind: "search-field-nodes", supplier: parent }),
						rowLabel: term({ kind: "choice-row-node" }),
						rowValue: term({ kind: "choice-row-node" }),
					},
				},
			),
		];
		const base = buildDoc({
			caseTypes: [
				{ name: "household", properties: [] },
				{ name: "member", parent_type: "household", properties: [] },
			],
			modules: [
				{
					uuid: parent,
					name: "Households",
					caseType: "household",
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: {
						...caseListConfig([]),
						searchInputs: [
							simpleSearchInputDef(
								cohort,
								"cohort",
								"Cohort",
								"text",
								"case_name",
							),
							simpleSearchInputDef(
								testUuid("family-id"),
								"family_id",
								"Family",
								"text",
								"case_id",
							),
						],
					},
					forms: [{ name: "Review household", type: "followup" }],
				},
				{
					name: "Members",
					caseType: "member",
					parentCaseModuleUuid: parent,
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: { ...caseListConfig([]), searchInputs: fields },
					forms: [{ name: "Review member", type: "followup" }],
				},
			],
		});
		const doc = editDoc(base, (draft) => {
			draft.modules[parent].searchResultsName = "households";
		});
		const moduleUuid = doc.moduleOrder[1];
		const session = previewSessionValues(
			previewAsMe({ id: "worker", name: "Worker" }, doc),
			webAppsDevice(),
		);
		const evaluateOnDevice = vi.fn(async () => true);
		const screenFor = (response: Record<string, string> | undefined) => ({
			doc,
			moduleUuid,
			earlierSearchAnswers: new Map<typeof parent, Record<string, string>>(
				response === undefined ? [] : [[parent, response]],
			),
		});
		const { result, rerender, unmount } = renderHook(
			(environment) =>
				useSearchInputRunState({
					scopeKey: "members",
					searchInputs: fields,
					session,
					environment,
					rules: WEB_APPS_RULES,
					evaluateOnDevice,
				}),
			{ initialProps: screenFor({ cohort: "Pilot" }) },
		);
		try {
			await waitFor(() => expect(result.current.acceptsAnswers()).toBe(true));
			expect(result.current.draft.get("selected")).toBe("Pilot");
			rerender(screenFor({ cohort: "Pilot" }));
			expect(result.current.acceptsAnswers()).toBe(true);
			expect(evaluateOnDevice).toHaveBeenCalledOnce();
			rerender(screenFor({ cohort: "Control" }));
			expect(result.current.pending).toBe(true);
			await waitFor(() => expect(result.current.acceptsAnswers()).toBe(true));
			expect(result.current.draft.has("selected")).toBe(false);
			expect(evaluateOnDevice).toHaveBeenCalledTimes(2);
			rerender(screenFor(undefined));
			await waitFor(() =>
				expect(result.current.refusal?.reason.kind).toBe(
					"search-answers-not-loaded",
				),
			);
			rerender(screenFor({}));
			await waitFor(() =>
				expect(result.current.refusal?.reason.kind).toBe("empty-instance"),
			);
			rerender(screenFor({ family_id: "H1" }));
			await waitFor(() => expect(result.current.acceptsAnswers()).toBe(true));
			expect(result.current.draft.has("selected")).toBe(false);
			expect(result.current.refusal).toBeUndefined();
		} finally {
			unmount();
		}
	},
);

it.each(["edit", "reopen", "clear"] as const)(
	"retires a pending opening check on %s",
	async (action) => {
		const previous = window.history.state;
		const search = await pendingCheck();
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
				expect(submit.isConnected).toBe(false);
			} else {
				fireEvent.input(name, { target: { value: "Maya" } });
			}
			const active = await screen.findByRole<HTMLButtonElement>("button", {
				name: "Search",
			});
			expect(active.disabled).toBe(false);
		} finally {
			await search.release(action === "reopen" ? new Error("Retired") : true);
			if (action === "clear") window.history.replaceState(previous, "");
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
	const search = await pendingCheck();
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
