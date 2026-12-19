// @vitest-environment happy-dom
// A search's device values are worked out once per submission and sent as
// they were kept: Results waits while they are pending, and a value kept for
// one submission is never sent for another.

import { renderHook, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	editDoc,
} from "@/lib/__tests__/docHelpers";
import {
	admitNoMatchesDoc,
	FOLLOWUP_FORM,
	HOST_MODULE,
	HOUSEHOLD_MODULE,
	NAME_INPUT,
	noMatchesDoc,
	noMatchesWireFixture,
} from "@/lib/commcare/__tests__/noMatchesWireFixture";
import {
	promptLookupContext,
	promptLookupRows,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import { advancedSearchInputDef, simpleSearchInputDef } from "@/lib/domain";
import {
	and,
	count,
	eq,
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
import { chosenCaseId } from "@/lib/domain/expression/chosenCase";
import { earlierSearchInputs } from "@/lib/domain/expression/context";
import { makeTranslationUnitId } from "@/lib/domain/localization";
import { proseText } from "@/lib/domain/prose";
import { translationUnitsById } from "@/lib/domain/translationUnits";
import {
	androidDevice,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { loadSearchResultsSnapshotAction } from "@/lib/preview/engine/caseDataBinding";
import { previewAsMe } from "@/lib/preview/engine/identity";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import {
	pendingSearchPromptData,
	searchCsqlForRead,
	searchCsqlRejected,
} from "@/lib/preview/engine/searchCsqlRuntime";
import type { SearchScreenXPath } from "@/lib/preview/engine/searchExpressionEvaluation";
import { usePreviewLookupStatus } from "@/lib/preview/engine/useLookupPreviewData";
import { evaluateAsync } from "@/lib/preview/xpath/asyncEvaluator";
import {
	usePreviewDevice,
	usePreviewMenuCaseSelections,
} from "@/lib/session/hooks";
import {
	recordRegisteredCase,
	recordSearchDeviceValues,
	searchesAwaitingDeviceValues,
	searchRunPastItsList,
} from "@/lib/session/previewSearchState";
import {
	searchWorld,
	submittedSearchDeviceValues,
	useSubmittedSearchDeviceValues,
} from "../useSearchCsqlRuntime";
import { useSearchResultsSnapshot } from "../useSearchResultsSnapshot";

const device = androidDevice();
const worker = previewAsMe({ id: "worker", name: "Worker" });
const emptyHistory = new Map();
vi.mock("../usePreviewStandingSearch", () => ({
	useCompletedStandingSearchAnswers: () => emptyHistory,
}));
vi.mock("@/lib/session/hooks", () => ({
	usePreviewDevice: vi.fn(() => device),
	usePreviewMenuCaseSelections: vi.fn(() => ({})),
	usePreviewPersonaUuid: () => undefined,
	useAccessPhase: () => "authorized",
}));
vi.mock("@/lib/preview/hooks/useSelectedPreviewIdentity", () => ({
	useSelectedPreviewIdentity: () => worker,
}));
const engine = {
	evaluateSearchScreenXPath: (_module: string, xpath: SearchScreenXPath) =>
		evaluateAsync(xpath.source, {
			contextPath: "",
			position: 1,
			getValue: () => undefined,
			resolveXPathInstance: (id) => xpath.instances.get(id),
		}),
};
vi.mock("@/lib/preview/engine/provider", () => ({
	useBuilderFormEngine: () => engine,
}));
vi.mock("@/lib/preview/engine/useNavigationDeviceCases", () => ({
	useNavigationDeviceCases: () => ({ snapshot: null }),
	useDeviceCaseDatabaseLoad: () => ({ status: "idle" }),
}));
const reload = vi.fn();
vi.mock("@/lib/preview/engine/useLookupPreviewData", () => ({
	usePreviewLookupStatus: vi.fn(() => ({ kind: "idle" })),
	usePreviewLookupReload: () => reload,
}));
vi.mock("@/lib/preview/engine/caseDataBinding", () => ({
	loadSearchResultsSnapshotAction: vi.fn(),
}));

it("uses the completed parent Search when a submitted filter chooses a clause", async () => {
	const parent = testUuid("submitted-parent");
	const child = testUuid("submitted-child");
	const id = testUuid("submitted-cohort");
	const config = {
		...caseListConfig([]),
		searchInputs: [
			simpleSearchInputDef(
				testUuid("submitted-name"),
				"name",
				"Name",
				"text",
				"case_name",
			),
		],
		searchCondition: ifExpr(
			eq(
				term({ kind: "input", searchInputUuid: id, supplier: parent }),
				literal("Pilot"),
			),
			eq(prop("member", "case_name"), literal("North")),
			eq(prop("member", "case_name"), literal("South")),
		),
	};
	const doc = editDoc(
		buildDoc({
			caseTypes: [
				{ name: "household", properties: [] },
				{ name: "member", parent_type: "household", properties: [] },
			],
			modules: [
				{
					uuid: parent,
					name: "Households",
					caseType: "household",
					forms: [{ name: "Review household", type: "followup" }],
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: {
						...caseListConfig([]),
						searchInputs: [
							simpleSearchInputDef(id, "cohort", "Cohort", "text", "case_name"),
						],
					},
				},
				{
					uuid: child,
					name: "Members",
					caseType: "member",
					forms: [{ name: "Review member", type: "followup" }],
					parentCaseModuleUuid: parent,
					caseListConfig: config,
				},
			],
		}),
		(doc) => {
			doc.modules[parent].searchResultsName = "households";
		},
	);
	const saved = doc.modules[child].caseListConfig;
	if (!saved) throw new Error("Missing child list");
	expect(earlierSearchInputs(doc, child)?.suppliers.get(parent)).toBe(
		"households",
	);
	vi.mocked(usePreviewDevice).mockReturnValue(webAppsDevice());
	const { result, rerender, unmount } = renderHook(
		({ cohort }) =>
			useSubmittedSearchDeviceValues({
				doc,
				moduleUuid: child,
				sessionData: {},
				earlierSearchAnswers: new Map([[parent, { cohort }]]),
				submission: { key: cohort, answers: new Map() },
			}),
		{ initialProps: { cohort: "Pilot" } },
	);
	try {
		for (const [cohort, name] of [
			["Pilot", "North"],
			["Regular", "South"],
		]) {
			rerender({ cohort });
			await waitFor(() => expect(result.current.kind).toBe("ready"));
			if (result.current.kind !== "ready")
				throw new Error("Missing Search response");
			expect(
				searchCsqlForRead({
					keyed: false,
					doc,
					moduleUuid: child,
					caseListConfig: saved,
					wire: result.current.value,
				}),
			).toMatchObject({
				unfoldedDeviceRead: false,
				query: eq(prop("member", "case_name"), literal(name)),
			});
		}
	} finally {
		unmount();
		vi.mocked(usePreviewDevice).mockReset();
	}
});

it("rebuilds a Search action in both directions when a live edit changes the request behind the same answers", async () => {
	const moduleUuid = testUuid("edited-action");
	const id = testUuid("phone");
	const document = (target: "direct" | "alias" | "worker", label = "Phone") =>
		buildDoc({
			caseTypes: [
				{
					name: "person",
					properties: [{ name: "phone", label: "Phone", data_type: "text" }],
				},
			],
			modules: [
				{
					uuid: moduleUuid,
					name: "People",
					caseType: "person",
					caseSearchConfig: { workflow: "listFirst" },
					caseListConfig: {
						...caseListConfig([]),
						searchInputs: [
							simpleSearchInputDef(
								id,
								"phone",
								label,
								"text",
								target === "alias" ? "case_name" : "phone",
							),
							simpleSearchInputDef(
								testUuid("other"),
								"other",
								"Other",
								"text",
								"case_name",
							),
						],
						...(target === "worker" && {
							searchCondition: ifExpr(
								eq(sessionContext("username"), literal("Worker")),
								whenInput(
									input(id),
									eq(prop("person", "case_name"), input(id)),
								),
								matchAll(),
							),
						}),
					},
				},
			],
		});
	const submitted = {
		key: "same-press",
		answers: new Map([["phone", `O'Brien said "hello"`]]),
	};
	const { result, rerender, unmount } = renderHook(
		(doc) =>
			useSubmittedSearchDeviceValues({
				doc,
				moduleUuid,
				submission: submitted,
				liveAction: true,
				sessionData: {},
			}),
		{ initialProps: document("direct") },
	);
	const ready = () => {
		if (result.current.kind !== "ready")
			throw new Error("Search has no request yet.");
		return result.current.value;
	};
	try {
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		const first = ready();
		rerender(document("direct", "Telephone"));
		expect(ready()).toBe(first);
		for (const target of ["alias", "direct", "worker", "direct"] as const) {
			rerender(document(target));
			expect(result.current.kind).toBe("pending");
			await waitFor(() => expect(result.current.kind).toBe("ready"));
			const wire = ready();
			expect(wire !== undefined && searchCsqlRejected(wire)).toBe(
				target !== "direct",
			);
		}
	} finally {
		unmount();
	}
});

const submission = { key: "search-b", answers: new Map([["name", "Ada"]]) };
const value = { segments: { '0:["right"]': "Ada" }, choices: {} };

function searchLookup(rowsByTable = promptLookupRows) {
	if (promptLookupContext.kind !== "available")
		throw new Error("The prompt fixture needs its lookup tables.");
	return previewLookupData({
		projectRevision: "1",
		definitions: promptLookupContext.definitions,
		rowsByTable,
	});
}

it("waits for a table added to a submitted Search and folds the edited guard after retry", async () => {
	const lookup = searchLookup();
	const moduleUuid = testUuid("edited-lookup");
	const id = testUuid("name");
	const condition = ifExpr(
		matchesPattern(
			count({
				kind: "table-rows",
				tableId: lookup.definitions[0].id,
				where: [],
			}),
			"^3$",
		),
		whenInput(input(id), eq(prop("person", "case_name"), input(id))),
		matchAll(),
	);
	const document = (edited: boolean) =>
		buildDoc({
			caseTypes: [{ name: "person", properties: [] }],
			modules: [
				{
					uuid: moduleUuid,
					name: "People",
					caseType: "person",
					caseSearchConfig: { workflow: "listFirst" },
					caseListConfig: {
						...caseListConfig([]),
						searchInputs: [
							advancedSearchInputDef(id, "name", "Name", "text", matchAll()),
						],
						...(edited && { searchCondition: condition }),
					},
				},
			],
		});
	const edited = document(true);
	const config = edited.modules[moduleUuid].caseListConfig;
	if (!config) throw new Error("The list needs a Search configuration.");
	const tables = vi.mocked(usePreviewLookupStatus);
	const { result, rerender, unmount } = renderHook(
		(doc) =>
			useSubmittedSearchDeviceValues({
				doc,
				moduleUuid,
				submission,
				liveAction: true,
				sessionData: {},
			}),
		{ initialProps: document(false) },
	);
	try {
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		tables.mockReturnValue({ kind: "error" });
		rerender(edited);
		expect(result.current.kind).toBe("lookup-failed");
		tables.mockReturnValue({ kind: "loading" });
		rerender(edited);
		expect(result.current.kind).toBe("pending");
		tables.mockReturnValue({ kind: "data", data: lookup });
		rerender(edited);
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		if (result.current.kind !== "ready") throw new Error("No Search request.");
		const wire = result.current.value;
		expect(
			searchCsqlForRead({
				keyed: false,
				doc: edited,
				moduleUuid,
				caseListConfig: config,
				lookupNaming: lookup.naming,
				wire,
			}),
		).toMatchObject({
			unfoldedDeviceRead: false,
			query: eq(prop("person", "case_name"), literal("Ada")),
		});
		// An already evaluated request keeps its values through a later failure.
		tables.mockReturnValue({ kind: "error" });
		rerender(edited);
		expect(result.current.kind).toBe("ready");
		expect(result.current.value).toBe(wire);
	} finally {
		unmount();
		tables.mockReset();
	}
});

it.each([
	"required",
	"translated",
	"no-message",
	"default",
	"north",
	"south",
] as const)(
	"checks the initialized answers after registration (%s)",
	async (scenario) => {
		const household = scenario === "north" || scenario === "south";
		const source = editDoc(
			household ? noMatchesWireFixture("parent") : noMatchesDoc(),
			(draft) => {
				const menu = draft.modules[HOST_MODULE];
				const config = menu.caseListConfig;
				if (!config) throw new Error("Missing patient Search.");
				if (household) {
					menu.parentCaseModuleUuid = HOUSEHOLD_MODULE;
					const name = input(NAME_INPUT);
					// In the north the imported guard stops the two quotes
					// before the invalid pattern. In the south the same
					// opening must reach that pattern and name its field.
					config.searchInputs = [
						advancedSearchInputDef(
							NAME_INPUT,
							"patient_name",
							"Patient name",
							"text",
							ifExpr(
								matchesPattern(chosenCaseId(HOUSEHOLD_MODULE), "^north"),
								whenInput(name, eq(prop("patient", "case_name"), name)),
								matchAll(),
							),
							{
								default: term(literal(`['"`)),
								validation: {
									rule: matchesPattern(sessionContext("username"), term(name)),
									message: "Choose another name.",
									guardPositions: [0],
									keepMessage: true,
								},
							},
						),
					];
					return;
				}
				const village = testUuid("registration-village");
				draft.caseTypes?.[0].properties.push({
					name: "village",
					label: proseText("Village"),
				});
				if (scenario === "default")
					menu.caseSearchConfig = {
						formsReadSearch: true,
						workflow: "skipToResults",
					};
				config.searchInputs = [
					simpleSearchInputDef(
						village,
						"village",
						"Village",
						"text",
						"village",
						{
							default: term(literal("")),
						},
					),
					simpleSearchInputDef(
						NAME_INPUT,
						"patient_name",
						"Patient name",
						"text",
						"case_name",
						{
							required: {
								when: and(
									eq(count(term(input(village))), literal(1)),
									matchesPattern(sessionContext("username"), "^Worker$"),
								),
								...(scenario === "no-message"
									? { noMessage: true as const }
									: { message: "Please add a name." }),
							},
						},
					),
				];
			},
		);
		const translated = scenario === "translated" || scenario === "no-message";
		const doc = translated
			? editDoc(source, (draft) => {
					const id = makeTranslationUnitId(
						"search-input",
						NAME_INPUT,
						scenario === "no-message" ? "label" : "required-message",
					);
					const unit = translationUnitsById(source).get(id);
					if (!unit) throw new Error("Missing Search translation unit.");
					draft.localization = {
						sourceLanguage: "eng",
						defaultLanguage: "eng",
						languageOrder: ["eng", "spa"],
						wireCodes: { eng: "en", spa: "es" },
						translations: {
							spa: {
								[id]: {
									value:
										scenario === "no-message"
											? "Nombre del paciente"
											: "Indica un nombre.",
									sourceFingerprint: unit.sourceFingerprint,
									origin: "human",
									review: "reviewed",
									translatedFrom: "eng",
								},
							},
						},
					};
				})
			: source;
		admitNoMatchesDoc(doc);
		const searchState = recordRegisteredCase(
			{
				kind: "completed",
				submission: "listed",
				answers: { patient_name: "Bo" },
				matchCount: 0,
				attempt: 1,
				resultReceipt: "listed-response",
			},
			"registered",
			true,
			true,
			"web-apps",
		);
		const read = vi.mocked(loadSearchResultsSnapshotAction);
		read.mockResolvedValue({
			kind: "data",
			snapshot: { rows: [], totalMatches: 1, primaryIds: ["registered"] },
		});
		const selections = vi.mocked(usePreviewMenuCaseSelections);
		if (household)
			selections.mockReturnValue({
				[HOUSEHOLD_MODULE]: {
					caseType: "household",
					cases: [{ caseId: scenario, caseName: scenario }],
				},
			});
		vi.mocked(usePreviewDevice).mockReturnValue(webAppsDevice());
		const { result, unmount } = renderHook(() =>
			useSearchResultsSnapshot({
				enabled: true,
				appId: "app",
				doc,
				moduleUuid: HOST_MODULE,
				formUuid: FOLLOWUP_FORM,
				caseTypes: doc.caseTypes ?? [],
				language: translated ? "spa" : "eng",
				searchState,
			}),
		);
		try {
			if (scenario === "default") {
				await waitFor(() => expect(result.current.state.kind).toBe("data"));
				expect(read).toHaveBeenCalledOnce();
				expect(read.mock.calls[0][0]).toMatchObject({
					defaultSearch: true,
					inputValues: { village: "" },
					startingSearch: { menu: HOST_MODULE },
				});
				return;
			}
			await waitFor(() =>
				expect(result.current.state).toEqual({
					kind: "invalid-search",
					message:
						scenario === "north"
							? "Choose another name."
							: scenario === "south"
								? expect.stringContaining("run a check for “Patient name”")
								: scenario === "no-message"
									? "La búsqueda necesita una respuesta en «Nombre del paciente» para abrir este formulario."
									: translated
										? "Indica un nombre."
										: "Please add a name.",
				}),
			);
			expect(read).not.toHaveBeenCalled();
		} finally {
			unmount();
			read.mockReset();
			selections.mockReset();
			vi.mocked(usePreviewDevice).mockReset();
		}
	},
);

it.each(["history", "registration"])(
	"retries a table used only to send a form's Search after %s",
	async (route) => {
		const [[tableId, rows]] = promptLookupRows;
		const lookup = searchLookup(new Map([[tableId, rows.slice(0, 1)]]));
		const selected = eq(prop("patient", "village"), literal("North"));
		const doc = editDoc(noMatchesDoc(), (draft) => {
			draft.caseTypes?.[0].properties.push({
				name: "village",
				label: proseText("Village"),
			});
			addFixtureField(draft, FOLLOWUP_FORM, {
				uuid: testUuid("result-count"),
				kind: "int",
				id: "found",
				label: proseText("Found"),
				default_value: count({
					kind: "cases",
					source: "search-results",
					where: [],
				}),
			});
			const config = draft.modules[HOST_MODULE].caseListConfig;
			if (config)
				config.searchCondition = ifExpr(
					matchesPattern(
						count({ kind: "table-rows", tableId, where: [] }),
						"^1$",
					),
					selected,
					eq(prop("patient", "village"), literal("South")),
				);
		});
		const menu = doc.modules[HOST_MODULE];
		const config = menu.caseListConfig;
		if (!config) throw new Error("The list needs a Search configuration.");
		expect(
			pendingSearchPromptData(doc, menu, { cases: false, lookup: true }),
		).toBeUndefined();
		const history = route === "history";
		const listed = {
			kind: "completed" as const,
			submission: "listed",
			answers: { patient_name: "Bo" },
			matchCount: history ? 1 : 0,
			attempt: 1,
			resultReceipt: "listed-response",
		};
		const initial = history
			? searchRunPastItsList(
					listed,
					{ patient_name: "Ada" },
					new Set(["patient_name"]),
				)
			: recordRegisteredCase(listed, "registered", true, true, "web-apps");
		const tables = vi.mocked(usePreviewLookupStatus);
		const read = vi.mocked(loadSearchResultsSnapshotAction);
		read.mockResolvedValue({
			kind: "data",
			snapshot: { rows: [], totalMatches: 1, primaryIds: ["registered"] },
		});
		vi.mocked(usePreviewDevice).mockReturnValue(webAppsDevice());
		tables.mockReturnValue({ kind: "error" });
		const { result, rerender, unmount } = renderHook(() => {
			// History runs the recorder above the form. A registration
			// return runs the request from its starting values in the form.
			const [search, setSearch] = useState(initial);
			const [job] = searchesAwaitingDeviceValues({ [HOST_MODULE]: search });
			const recorder = useSubmittedSearchDeviceValues({
				doc,
				moduleUuid: HOST_MODULE,
				submission: job && {
					key: job.submission,
					answers: new Map(Object.entries(job.answers)),
				},
				onWorkedOut: (key, values) =>
					setSearch(
						(state) => recordSearchDeviceValues(state, key, values) ?? state,
					),
				sessionData: {},
			});
			const form = useSearchResultsSnapshot({
				enabled: true,
				appId: "app",
				doc,
				moduleUuid: HOST_MODULE,
				formUuid: FOLLOWUP_FORM,
				caseTypes: doc.caseTypes ?? [],
				language: "eng",
				searchState: search,
			});
			return { recorder, form };
		});
		try {
			if (history) expect(result.current.recorder.kind).toBe("lookup-failed");
			expect(result.current.form.state).toMatchObject({
				kind: "error",
				reason: "lookup",
			});
			result.current.form.retry();
			expect(reload).toHaveBeenCalledOnce();
			tables.mockReturnValue({ kind: "loading" });
			rerender();
			expect(result.current.form.state.kind).toBe("loading");
			expect(read).not.toHaveBeenCalled();
			tables.mockReturnValue({ kind: "data", data: lookup });
			rerender();
			await waitFor(() => expect(result.current.form.state.kind).toBe("data"));
			expect(read).toHaveBeenCalledOnce();
			expect(
				searchCsqlForRead({
					doc,
					moduleUuid: HOST_MODULE,
					caseListConfig: config,
					keyed: false,
					lookupNaming: lookup.naming,
					wire: read.mock.calls[0][0].csqlRuntime,
				}),
			).toMatchObject({ unfoldedDeviceRead: false, query: selected });
			tables.mockReturnValue({ kind: "error" });
			rerender();
			expect(result.current.form.state.kind).toBe("data");
			expect(read).toHaveBeenCalledOnce();
		} finally {
			unmount();
			read.mockReset();
			reload.mockReset();
			tables.mockReset();
			vi.mocked(usePreviewDevice).mockReset();
		}
	},
);

describe("submittedSearchDeviceValues", () => {
	it("sends nothing without a submission", () => {
		expect(submittedSearchDeviceValues(undefined, [], "ready")).toEqual({
			kind: "none",
		});
	});

	it("waits for a submission none were kept for", () => {
		expect(
			submittedSearchDeviceValues(
				submission,
				[undefined, { key: "search-a", values: { value, source: "rows" } }],
				"ready",
			),
		).toEqual({ kind: "pending" });
	});

	it("sends the values kept for the submission, the module's search first", () => {
		const kept = {
			value: { ...value, choices: { "0": true } },
			source: "rows",
		};
		expect(
			submittedSearchDeviceValues(
				submission,
				[
					{ key: "search-b", values: kept },
					{ key: "search-b", values: { value, source: "rows" } },
				],
				"ready",
			),
		).toEqual({ kind: "ready", value: kept.value });
		expect(
			submittedSearchDeviceValues(
				submission,
				[
					undefined,
					{ key: "search-b", values: { value: undefined, source: "rows" } },
				],
				"failed",
			),
		).toEqual({ kind: "ready", value: undefined });
	});

	it("fails a submission whose world failed to load, rather than waiting", () => {
		expect(submittedSearchDeviceValues(submission, [], "failed")).toEqual({
			kind: "unavailable",
		});
		expect(submittedSearchDeviceValues(submission, [], "waiting")).toEqual({
			kind: "pending",
		});
	});
});

describe("searchWorld", () => {
	const cases = { rows: [], indices: [] };
	const world = (
		readsCaseDatabase: boolean,
		deviceCases: typeof cases | null,
		deviceCasesLoad: "idle" | "loading" | "ready" | "error",
		lookup = "data",
		session: { readonly identityPending?: true } = {},
	) =>
		searchWorld({
			session,
			readsCaseDatabase,
			deviceCases,
			deviceCasesLoad,
			lookup: { kind: lookup },
		});

	it("waits for the device's cases only for a search that reads them", () => {
		expect(world(true, null, "loading")).toBe("waiting");
		expect(world(true, cases, "ready")).toBe("ready");
		// An app whose forms read no cases never loads them: a search that
		// reads none sends at once.
		expect(world(false, null, "idle")).toBe("ready");
		expect(world(false, null, "loading")).toBe("ready");
	});

	it("fails a search that reads the device's cases when their load failed", () => {
		expect(world(true, null, "error")).toBe("failed");
		// A search that reads none is not held by their failure.
		expect(world(false, null, "error")).toBe("ready");
	});

	it("waits for the worker while the session has none, whatever else is ready", () => {
		const pending = { identityPending: true } as const;
		expect(world(false, null, "idle", "data", pending)).toBe("waiting");
		expect(world(true, cases, "ready", "data", pending)).toBe("waiting");
		// A session still waiting is not a failed world: the worker arrives.
		expect(world(true, null, "error", "data", pending)).toBe("waiting");
		expect(world(true, cases, "ready", "data")).toBe("ready");
	});

	it("waits for lookups still loading", () => {
		expect(world(false, null, "idle", "loading")).toBe("waiting");
		expect(world(true, cases, "ready", "idle")).toBe("ready");
		expect(world(true, cases, "ready", "error")).toBe("ready");
	});
});
