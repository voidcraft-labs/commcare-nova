// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import {
	promptLookupContext,
	promptLookupRows,
	searchPromptWorkerPlaceFixture,
	WORKER_PLACE_SEARCH_MENUS,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import { composeModuleXPathQueryEmission } from "@/lib/commcare/suite/case-search/moduleXPathQuery";
import { searchPromptWire } from "@/lib/commcare/suite/case-search/searchPrompts";
import { buildRuntimeCsqlPromptValidations } from "@/lib/commcare/suite/case-search/xpathQuery";
import {
	advancedSearchInputDef,
	hiddenSearchInputDef,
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
	tableLookup,
	term,
	whenInput,
} from "@/lib/domain/expression";
import {
	caseListReadsResults,
	caseListScreenStep,
} from "@/lib/preview/caseListPhase";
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
import { openSearchRangesAction } from "@/lib/preview/engine/openSearchRangesAction";
import { manualSearchSubmission } from "@/lib/preview/engine/searchInputValidation";
import { isRangeWithDefault } from "@/lib/preview/engine/searchRangeOpening";
import { applySearchAddressMessage } from "@/lib/preview/engine/searchRunState";
import { useSearchInputRunState } from "../useSearchInputRunState";

vi.mock("@/lib/preview/engine/openSearchRangesAction", () => ({
	openSearchRangesAction: vi.fn(),
}));

const searchInputs = [
	simpleSearchInputDef(
		testUuid("00000000-0000-4000-8000-000000000201"),
		"name",
		"Name",
		"text",
		"case_name",
	),
];
const session = previewSessionValues(
	previewAsMe({
		id: "worker-1",
		name: "Worker One",
		email: "worker@example.org",
	}),
	webAppsDevice(),
);

it.each(["named", "collection", "validation", "filter"] as const)(
	"indexes the earlier answers once as more fields read them by %s",
	(mode) => {
		if (promptLookupContext.kind !== "available")
			throw new Error("The prompt fixture needs its lookup tables.");
		const tableId = promptLookupContext.definitions[0].id;
		const parent = testUuid("household-search");
		const child = testUuid("member-search");
		const work = (size: number) => {
			let identities = 0;
			const fields = Array.from({ length: size }, (_, index) => {
				const field = simpleSearchInputDef(
					testUuid(`cohort-${index}`),
					`cohort_${index}`,
					`Cohort ${index}`,
					"text",
					"case_name",
				);
				return {
					...field,
					get uuid() {
						identities++;
						return field.uuid;
					},
				};
			});
			const choices = Array.from(
				{ length: size * 2 },
				(_, index): SearchInputDef => {
					const answer = term({
						kind: "input",
						searchInputUuid: fields[index % size].uuid,
						supplier: parent,
					});
					const test = eq(answer, literal("north"));
					if (mode === "validation")
						return simpleSearchInputDef(
							testUuid(`checked-${index}`),
							`checked_${index}`,
							`Checked ${index}`,
							"text",
							"case_name",
							{
								validation: {
									rule: test,
									message: "Choose a northern cohort.",
								},
							},
						);
					if (mode === "filter")
						return advancedSearchInputDef(
							testUuid(`filtered-${index}`),
							`filtered_${index}`,
							`Filtered ${index}`,
							"text",
							ifExpr(
								test,
								eq(prop("member", "case_name"), literal("North")),
								matchAll(),
							),
						);
					return {
						kind: "simple",
						type: "select",
						uuid: testUuid(`picker-${index}`),
						name: `picker_${index}`,
						label: `Picker ${index}`,
						property: "case_name",
						options: {
							kind: "query",
							tableId,
							rows:
								mode === "collection" && index % 2
									? term({ kind: "search-field-nodes", supplier: parent })
									: answer,
							rowLabel: term({
								kind: "choice-row-node",
								detail: "search-field-name",
							}),
							rowValue: term({ kind: "choice-row-node" }),
							rowSort: term({ kind: "choice-row-node" }),
						},
					};
				},
			);
			const doc = buildDoc({
				modules: [
					{
						uuid: parent,
						name: "Households",
						caseType: "household",
						caseSearchConfig: { formsReadSearch: true },
						caseListConfig: { ...caseListConfig([]), searchInputs: fields },
					},
					{
						uuid: child,
						name: "Members",
						caseType: "member",
						parentCaseModuleUuid: parent,
						caseSearchConfig: { formsReadSearch: true },
						caseListConfig: { ...caseListConfig([]), searchInputs: choices },
					},
				],
			});
			// Count supplier field visits and answer keys enumerated or read.
			// Waiting for the worker isolates this work from building choices.
			identities = 0;
			let visits = 0;
			const responses = new Proxy(
				Object.fromEntries(fields.map(({ name }) => [name, "north"])),
				{
					ownKeys(target) {
						const keys = Reflect.ownKeys(target);
						visits += keys.length;
						return keys;
					},
					get(target, key) {
						if (Object.hasOwn(target, key)) visits++;
						return Reflect.get(target, key);
					},
				},
			);
			const waiting = previewSessionValues(null, webAppsDevice());
			const environment = {
				doc,
				moduleUuid: child,
				earlierSearchAnswers: new Map([[parent, responses]]),
			};
			const { result, unmount } = renderHook(() =>
				useSearchInputRunState({
					scopeKey: "members",
					session: waiting,
					searchInputs: choices,
					environment,
				}),
			);
			try {
				expect(result.current.pending).toBe(true);
				expect(visits).toBeGreaterThanOrEqual(size);
				return identities + visits;
			} finally {
				unmount();
			}
		};
		expect(work(32)).toBeLessThanOrEqual(4 * work(8));
	},
);

it("keeps the query reference stable across draft renders and masks an old scope during render", () => {
	const environment = runEnvironment(searchInputs);
	const observed: { scope: string; submitted: ReadonlyMap<string, string> }[] =
		[];
	const { result, rerender } = renderHook(
		({ scope }) => {
			const state = useSearchInputRunState({
				scopeKey: scope,
				searchInputs,
				session,
				environment,
			});
			observed.push({ scope, submitted: state.submitted });
			return state;
		},
		{ initialProps: { scope: "module-a" } },
	);
	act(() => result.current.submit(new Map([["name", "Alice"]])));
	const submitted = result.current.submitted;
	act(() => result.current.changeDraft(new Map([["name", "Ada"]])));
	expect(result.current.submitted).toBe(submitted);
	rerender({ scope: "module-b" });
	expect(
		observed
			.filter((item) => item.scope === "module-b")
			.every((item) => item.submitted.size === 0),
	).toBe(true);
});

it.each(["case_name", "phone"] as const)(
	"runs Android Search again after no matches with the same answer against %s",
	(property) => {
		const screen = (target: string) => {
			const fields = [
				simpleSearchInputDef(
					testUuid("phone"),
					"phone",
					"Phone",
					"text",
					target,
				),
			];
			const doc = buildDoc({
				caseTypes: [
					{
						name: "person",
						properties: [{ name: "phone", label: "Phone", data_type: "text" }],
					},
				],
				modules: [
					{
						uuid: "people",
						name: "People",
						caseType: "person",
						caseListConfig: { ...caseListConfig([]), searchInputs: fields },
					},
				],
			});
			return {
				searchInputs: fields,
				environment: { doc, moduleUuid: doc.moduleOrder[0] },
			};
		};
		const android = previewSessionValues(
			previewAsMe({ id: "worker" }),
			androidDevice(),
		);
		const { result, rerender, unmount } = renderHook(
			(props) =>
				useSearchInputRunState({
					...props,
					scopeKey: "people",
					session: android,
					rules: ANDROID_RULES,
				}),
			{ initialProps: screen("case_name") },
		);
		try {
			const draft = new Map([["phone", `O'Brien said "hello"`]]);
			const opening = result.current.defaults;
			act(() => result.current.submit(draft));
			const empty = result.current.submitted;
			const reads = () =>
				caseListReadsResults(
					caseListScreenStep({
						workflow: "listFirst",
						formsReadSearch: false,
						searchRelevant: true,
						hasSubmitted: result.current.hasSubmitted,
						submittedFoundNothing: empty === result.current.submitted,
						rules: ANDROID_RULES,
					}),
					{
						hasSubmitted: result.current.hasSubmitted,
						readsRegisteredCase: false,
						standingSearch: true,
						searchRelevant: true,
					},
				);
			expect(reads()).toBe(false);
			rerender(screen(property));
			expect(result.current.submitted).toBe(empty);
			act(() => result.current.submit(result.current.draft));
			expect(reads()).toBe(true);
			expect(result.current.draft).toBe(draft);
			expect(result.current.defaults).toBe(opening);
			expect(result.current.submitted).toEqual(draft);
			const repeated = result.current.submitted;
			rerender(screen(property));
			expect(result.current.submitted).toBe(repeated);
		} finally {
			unmount();
		}
	},
);

it("hands a new revision of the screen one query reference, from its first render through the commit that stores it", () => {
	/* A screen that adjusts its own state during render when the query
	 * reference moves (the case list's place on a search run again) settles
	 * only if each render of one revision reads one reference. */
	const environment = runEnvironment(searchInputs);
	const revised = [
		...searchInputs,
		simpleSearchInputDef(
			testUuid("00000000-0000-4000-8000-000000000203"),
			"village",
			"Village",
			"text",
			"village",
		),
	];
	const observed: {
		inputs: readonly SearchInputDef[];
		submitted: ReadonlyMap<string, string>;
	}[] = [];
	const { result, rerender } = renderHook(
		({ inputs }) => {
			const state = useSearchInputRunState({
				scopeKey: "module",
				searchInputs: inputs,
				session,
				environment,
			});
			observed.push({ inputs, submitted: state.submitted });
			return state;
		},
		{ initialProps: { inputs: searchInputs as readonly SearchInputDef[] } },
	);
	act(() => result.current.submit(new Map([["name", "Alice"]])));
	rerender({ inputs: revised });
	const references = new Set(
		observed
			.filter((item) => item.inputs === revised)
			.map((item) => item.submitted),
	);
	expect(references.size).toBe(1);
	expect(result.current.submitted.get("name")).toBe("Alice");
});

it("validates a prospective search with the latest identity while preserving the standing search", () => {
	const inputs = [
		...searchInputs,
		hiddenSearchInputDef(
			testUuid("00000000-0000-4000-8000-000000000202"),
			"run_by",
			"Run by",
			term(sessionContext("username")),
		),
	];
	const environment = runEnvironment(inputs);
	const { result, rerender } = renderHook(
		({ identity }) =>
			useSearchInputRunState({
				scopeKey: "module",
				searchInputs: inputs,
				session: identity,
				environment,
			}),
		{ initialProps: { identity: session } },
	);
	act(() => result.current.submit(new Map([["name", "Alice"]])));
	const standing = result.current.submitted;
	const nextIdentity = previewSessionValues(
		previewAsMe({
			id: "worker-2",
			name: "Second Worker",
			email: "next@example.org",
		}),
		webAppsDevice(),
	);
	rerender({ identity: nextIdentity });
	expect(result.current.resolveHidden().get("run_by")).toBe("next@example.org");
	expect(result.current.submitted).toBe(standing);
	expect(result.current.submitted.get("run_by")).toBe("worker@example.org");
	act(() => result.current.submit(new Map([["name", "Ada"]])));
	expect(result.current.submitted.get("run_by")).toBe("next@example.org");
});

it("waits for the lookup data its choice lists read, then refuses an empty table as the screen opens", () => {
	/* Skip to results launches its default search only once the screen has
	 * opened (`caseListPhase.ts::caseListLaunchesDefaultSearch` reads
	 * `pending`), so a choice list Core refuses as Formplayer's query screen
	 * is built (`QueryScreen.init`) refuses before any search runs. */
	const doc = searchPromptWorkerPlaceFixture();
	const moduleUuid =
		doc.moduleOrder[WORKER_PLACE_SEARCH_MENUS.indexOf("choices")];
	const inputs = doc.modules[moduleUuid]?.caseListConfig?.searchInputs ?? [];
	if (promptLookupContext.kind !== "available")
		throw new Error("The prompt fixture holds its lookup tables.");
	const empty = previewLookupData({
		projectRevision: "1",
		definitions: promptLookupContext.definitions,
		rowsByTable: new Map(
			[...promptLookupRows].map(([tableId]) => [tableId, []]),
		),
	});
	const { result, rerender } = renderHook(
		({ lookup, failed }) =>
			useSearchInputRunState({
				scopeKey: "choices",
				searchInputs: inputs,
				session,
				environment: {
					doc,
					moduleUuid,
					...(lookup !== undefined && { lookup }),
				},
				lookupLoadFailed: failed,
			}),
		{
			initialProps: {
				lookup: undefined as typeof empty | undefined,
				failed: false,
			},
		},
	);
	expect(result.current.pending).toBe(true);
	expect(result.current.refusal).toBeUndefined();
	rerender({ lookup: empty, failed: false });
	expect(result.current.pending).toBeUndefined();
	expect(result.current.refusal).toBeDefined();
	// A failed lookup load opens the screen over what it holds, never waiting.
	rerender({ lookup: undefined, failed: true });
	expect(result.current.pending).toBeUndefined();
	expect(result.current.refusal).toBeUndefined();
});

it("keeps the submitted Search when refreshing a starting answer from a table", () => {
	if (promptLookupContext.kind !== "available")
		throw new Error("The prompt fixture needs its lookup tables.");
	const definitions = promptLookupContext.definitions;
	const fields = [
		simpleSearchInputDef(
			testUuid("query"),
			"query",
			"Query",
			"text",
			"case_name",
			{
				default: ifExpr(
					eq(
						count({
							kind: "table-rows",
							tableId: definitions[0].id,
							where: [],
						}),
						literal(3),
					),
					term(literal("Ada")),
					term(literal("Bea")),
				),
			},
		),
	];
	const environment = runEnvironment(fields);
	const { result, rerender, unmount } = renderHook(
		({ refreshed }) =>
			useSearchInputRunState({
				scopeKey: "people",
				searchInputs: fields,
				session,
				environment: {
					...environment,
					lookup: previewLookupData({
						projectRevision: refreshed ? "2" : "1",
						definitions,
						rowsByTable: refreshed
							? new Map([...promptLookupRows].map(([id]) => [id, []]))
							: promptLookupRows,
					}),
				},
			}),
		{ initialProps: { refreshed: false } },
	);
	try {
		expect(result.current.draft.get("query")).toBe("Ada");
		const draft = new Map([["query", "Carlos"]]);
		act(() => result.current.submit(draft));
		const submitted = result.current.submitted;
		rerender({ refreshed: true });
		expect(result.current.defaults.get("query")).toBe("Bea");
		expect(result.current.draft).toEqual(draft);
		expect(result.current.submitted).toBe(submitted);
		act(() => result.current.submit(draft));
		expect(result.current.submitted).not.toBe(submitted);
		expect(result.current.submitted).toEqual(draft);
	} finally {
		unmount();
	}
});

it("offers Clear for a hidden-only starting answer and retires stale posts on a fresh opening", () => {
	const fields = [
		hiddenSearchInputDef(
			testUuid("run-by"),
			"run_by",
			"Run by",
			term(sessionContext("username")),
		),
	];
	const environment = runEnvironment(fields);
	const { result, rerender, unmount } = renderHook(
		(scopeKey: string) =>
			useSearchInputRunState({
				scopeKey,
				searchInputs: fields,
				session,
				rules: WEB_APPS_RULES,
				environment,
			}),
		{ initialProps: "first" },
	);
	try {
		const first = result.current;
		expect(first.draftActive).toBe(true);
		// The default search carries a hidden answer outside the editable map.
		act(() => first.submit(first.defaults, true));
		expect(result.current.queryActive).toBe(true);
		act(() => result.current.clear());
		const cleared = result.current;
		expect(cleared.draftActive).toBe(false);
		expect(cleared.queryActive).toBe(false);
		expect(cleared.requestAnswers(cleared.draft)).toEqual({});
		rerender("again");
		act(() => cleared.submit(cleared.draft));
		expect(result.current.hasSubmitted).toBe(false);
		expect(result.current.requestAnswers(result.current.draft)).toEqual({
			run_by: "worker@example.org",
		});
	} finally {
		unmount();
	}
});

it("offers Clear for a blank starting node that makes Name required until the widget is cleared", async () => {
	const mode = testUuid("search-mode");
	const message = "Please add a name.";
	const fields = [
		hiddenSearchInputDef(mode, "mode", "Mode", term(literal(""))),
		simpleSearchInputDef(
			testUuid("name"),
			"name",
			"Name",
			"text",
			"case_name",
			{ required: { when: gt(count(term(input(mode))), literal(0)), message } },
		),
	];
	const environment = runEnvironment(fields);
	const config = environment.doc.modules[environment.moduleUuid].caseListConfig;
	if (!config) throw new Error("Missing Search.");
	const { result, rerender, unmount } = renderHook(
		(scopeKey: string) =>
			useSearchInputRunState({
				scopeKey,
				searchInputs: fields,
				session,
				rules: WEB_APPS_RULES,
				environment,
			}),
		{ initialProps: "first" },
	);
	const press = () =>
		manualSearchSubmission(
			WEB_APPS_RULES,
			config,
			"person",
			result.current.widgetAnswers(result.current.draft),
			session,
			environment,
			{ openingAnswers: result.current.openingAnswers },
		);
	try {
		act(() => result.current.submit(new Map([["name", "Ada"]])));
		rerender("again");
		expect((await press()).errors.get("name")).toBe(message);
		expect(result.current.draftActive).toBe(true);
		act(() => result.current.clear());
		expect(result.current.draft.get("mode")).toBe("");
		expect(result.current.draftActive).toBe(false);
		expect((await press()).errors.size).toBe(0);
	} finally {
		unmount();
	}
});

it("checks an untouched Search against the refreshed hidden Region before posting", async () => {
	if (promptLookupContext.kind !== "available")
		throw new Error("The prompt fixture needs its lookup tables.");
	const definitions = promptLookupContext.definitions;
	const [[tableId, rows]] = promptLookupRows;
	const region = testUuid("hidden-region");
	const fields = [
		hiddenSearchInputDef(
			region,
			"region",
			"Region",
			tableLookup(tableId, definitions[0].columns[0].id, matchAll()),
		),
		simpleSearchInputDef(
			testUuid("name"),
			"name",
			"Name",
			"text",
			"case_name",
			{ required: { when: eq(input(region), literal("north")) } },
		),
	];
	const base = runEnvironment(fields);
	const config = base.doc.modules[base.moduleUuid].caseListConfig;
	if (!config) throw new Error("Missing Search.");
	const snapshot = (row: number) => ({
		...base,
		lookup: previewLookupData({
			projectRevision: String(row + 1),
			definitions,
			rowsByTable: new Map([[tableId, [rows[row]]]]),
		}),
	});
	const north = snapshot(0);
	const south = snapshot(2);
	const { result, rerender, unmount } = renderHook(
		(environment) =>
			useSearchInputRunState({
				scopeKey: "people",
				searchInputs: fields,
				session,
				rules: WEB_APPS_RULES,
				environment,
			}),
		{ initialProps: north },
	);
	const press = (environment: typeof north) =>
		manualSearchSubmission(
			WEB_APPS_RULES,
			config,
			"person",
			result.current.widgetAnswers(result.current.draft),
			session,
			environment,
			{ openingAnswers: result.current.openingAnswers },
		);
	try {
		const draft = result.current.draft;
		const blocked = await press(north);
		expect(blocked.openingBlocked).toBe(true);
		expect(blocked.errors.has("name")).toBe(true);
		rerender(south);
		expect(result.current.draft).toBe(draft);
		const opening = result.current.openingAnswers;
		expect(opening?.get("region")).toBe("south");
		// An unrelated render must not retire an in-flight check.
		rerender({ ...south });
		expect(result.current.openingAnswers).toBe(opening);
		const posted = await press(south);
		expect(posted.errors.size).toBe(0);
		expect(posted.values.get("region")).toBe("south");
		act(() => result.current.changeDraft(new Map([["name", "Ada"]])));
		rerender(north);
		expect(result.current.openingAnswers).toBeUndefined();
	} finally {
		unmount();
	}
});

it("keeps a guarded default pending through a missing restore and a failed table load", () => {
	if (promptLookupContext.kind !== "available")
		throw new Error("The prompt fixture needs its lookup tables.");
	const tables = promptLookupContext.definitions;
	const lookup = previewLookupData({
		projectRevision: "1",
		definitions: tables,
		rowsByTable: promptLookupRows,
	});
	const uuid = testUuid("guarded-query");
	const initial = `O'Brien said "hello"`;
	const condition = and(
		matchesPattern(count({ kind: "worker-groups", where: [] }), "^1$"),
		eq(
			count({ kind: "table-rows", tableId: tables[0].id, where: [] }),
			literal(3),
		),
	);
	const fields = [
		advancedSearchInputDef(
			uuid,
			"query",
			"Query",
			"text",
			ifExpr(
				condition,
				whenInput(input(uuid), eq(prop("person", "case_name"), input(uuid))),
				matchAll(),
			),
			{ default: term(literal(initial)) },
		),
	];
	const environment = runEnvironment(fields);
	const { result, rerender, unmount } = renderHook(
		({
			restored,
			table,
			scope,
			revision,
		}: {
			restored: boolean;
			table: "loading" | "error" | "ready";
			scope?: string;
			revision?: ReturnType<typeof runEnvironment>;
		}) =>
			useSearchInputRunState({
				scopeKey: scope ?? "people",
				searchInputs:
					revision?.doc.modules[revision.moduleUuid].caseListConfig
						?.searchInputs ?? fields,
				session,
				environment: {
					...(revision ?? environment),
					caseDatabase: restored
						? {
								rows: [],
								indices: [],
								workerGroups: [{ id: "north", name: "North", details: [] }],
							}
						: null,
					lookup: table === "ready" ? lookup : undefined,
				},
				lookupLoading: table === "loading",
				lookupLoadFailed: table === "error",
			}),
		{ initialProps: { restored: false, table: "ready" } },
	);
	try {
		expect(result.current.pending).toBe(true);
		expect(result.current.draft.size).toBe(0);
		rerender({ restored: true, table: "error" });
		expect(result.current.pending).toBe(true);
		expect(result.current.pendingPromptData).toBe("lookup");
		rerender({ restored: true, table: "loading" });
		expect(result.current.pending).toBe(true);
		rerender({ restored: true, table: "ready" });
		expect(result.current.pending).toBeUndefined();
		expect(result.current.draft.get("query")).toBe(initial);

		const draft = new Map([["query", "Ben"]]);
		act(() => result.current.changeDraft(draft));
		const previous = result.current;
		rerender({ restored: true, table: "loading" });
		expect(result.current.pending).toBe(true);
		expect(result.current.draft).toBe(draft);
		act(() => previous.submit(draft));
		rerender({ restored: true, table: "error" });
		act(() => result.current.submit(draft));
		expect(result.current.draft).toBe(draft);
		expect(result.current.hasSubmitted).toBe(false);
		rerender({ restored: true, table: "ready" });
		act(() => previous.submit(draft));
		expect(result.current.hasSubmitted).toBe(false);
		expect(result.current.draft).toBe(draft);

		act(() => result.current.submit(draft));
		const submitted = result.current.submitted;
		const edited = new Map([["query", "Ada"]]);
		act(() => result.current.changeDraft(edited));
		for (const table of ["loading", "error", "loading", "ready"] as const) {
			rerender({ restored: true, table });
			expect(result.current.submitted).toBe(submitted);
			expect(result.current.hasSubmitted).toBe(true);
			expect(result.current.draft).toBe(edited);
		}
		rerender({ restored: false, table: "ready" });
		expect(result.current.submitted).toBe(submitted);
		const updated = [
			...fields,
			simpleSearchInputDef(
				testUuid("new-name"),
				"name",
				"Name",
				"text",
				"case_name",
				{
					default: term(literal("New")),
				},
			),
		];
		rerender({
			restored: true,
			table: "ready",
			revision: runEnvironment(updated),
		});
		expect(result.current.draft.get("name")).toBe("New");
		expect(result.current.draft.get("query")).toBe("Ada");
		expect(result.current.submitted).toEqual(draft);

		rerender({ restored: true, table: "loading", scope: "other" });
		expect(result.current.draft.size).toBe(0);
		expect(result.current.submitted.size).toBe(0);
		rerender({ restored: true, table: "ready", scope: "other" });
		expect(result.current.hasSubmitted).toBe(false);
		expect(result.current.draft.get("query")).toBe(initial);
	} finally {
		unmount();
	}
});

it("waits for a hidden guard on Web Apps with a starting value and always on Android where it can be edited", () => {
	const uuid = testUuid("hidden-name");
	const fields = [
		hiddenSearchInputDef(uuid, "query", "Query", term(literal("North"))),
	];
	const doc = buildDoc({
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseSearchConfig: { workflow: "listFirst" },
				caseListConfig: {
					...caseListConfig([]),
					searchInputs: fields,
					searchCondition: ifExpr(
						matchesPattern(count({ kind: "worker-groups", where: [] }), "^1$"),
						whenInput(
							input(uuid),
							eq(prop("person", "case_name"), input(uuid)),
						),
						matchAll(),
					),
				},
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	const guard = buildRuntimeCsqlPromptValidations(
		composeModuleXPathQueryEmission(doc, moduleUuid),
	).get("query");
	const prompt = searchPromptWire(
		fields[0],
		guard,
		moduleExpressionContexts(doc, moduleUuid),
	);
	expect(prompt.hidden).toBe(true);
	expect(prompt.defaultValue).toBeDefined();
	expect(prompt.validation).toBeDefined();
	const unseeded = [hiddenSearchInputDef(uuid, "query", "Query", undefined)];
	const { result, rerender, unmount } = renderHook(
		({ android, projected, seeded }) =>
			useSearchInputRunState({
				scopeKey: android ? "android" : "web",
				searchInputs: projected ? [] : seeded ? fields : unseeded,
				session: android
					? previewSessionValues(
							previewAsMe({
								id: "worker",
								name: "Worker",
								email: "worker@example.org",
							}),
							androidDevice(),
						)
					: session,
				environment: { doc, moduleUuid, caseDatabase: null },
				rules: android ? ANDROID_RULES : WEB_APPS_RULES,
			}),
		{ initialProps: { android: false, projected: false, seeded: true } },
	);
	try {
		expect(result.current.pendingPromptData).toBe("cases");
		expect(result.current.drawnInputs).toHaveLength(0);
		rerender({ android: false, projected: false, seeded: false });
		expect(result.current.pending).toBeUndefined();
		rerender({ android: true, projected: false, seeded: false });
		expect(result.current.drawnInputs).toHaveLength(1);
		expect(result.current.pendingPromptData).toBe("cases");
		rerender({ android: true, projected: true, seeded: true });
		expect(result.current.pending).toBeUndefined();
	} finally {
		unmount();
	}
});

it("waits for the guard on an unseeded hidden Region the address picker can fill", async () => {
	if (promptLookupContext.kind !== "available")
		throw new Error("The prompt fixture needs its lookup tables.");
	const tables = promptLookupContext.definitions;
	const lookup = previewLookupData({
		projectRevision: "1",
		definitions: tables,
		rowsByTable: promptLookupRows,
	});
	const source = testUuid("home-address");
	const region = testUuid("home-region");
	const fields: SearchInputDef[] = [
		{
			kind: "address",
			type: "address",
			uuid: source,
			name: "home",
			label: "Home",
		},
		{
			...hiddenSearchInputDef(region, "region", "Region", undefined),
			addressReceiver: { kind: "address", source, parts: ["region"] },
		},
	];
	const base = runEnvironment(fields);
	const { moduleUuid } = base;
	const doc = editDoc(base.doc, (draft) => {
		const config = draft.modules[moduleUuid].caseListConfig;
		if (!config) throw new Error("Missing Search.");
		config.searchCondition = ifExpr(
			and(
				eq(count({ kind: "worker-groups", where: [] }), literal(1)),
				eq(
					count({ kind: "table-rows", tableId: tables[0].id, where: [] }),
					literal(3),
				),
			),
			whenInput(input(region), eq(prop("person", "case_name"), input(region))),
			matchAll(),
		);
	});
	const config = doc.modules[moduleUuid].caseListConfig;
	if (!config) throw new Error("Missing Search.");
	const environment = {
		doc,
		moduleUuid,
		caseDatabase: {
			rows: [],
			indices: [],
			workerGroups: [{ id: "north", name: "North", details: [] }],
		},
		lookup,
	};
	const { result, rerender, unmount } = renderHook(
		({ restored, loaded }) =>
			useSearchInputRunState({
				scopeKey: "people",
				searchInputs: fields,
				session,
				rules: WEB_APPS_RULES,
				environment: {
					doc,
					moduleUuid,
					caseDatabase: restored ? environment.caseDatabase : null,
					lookup: loaded ? lookup : undefined,
				},
				lookupLoading: !loaded,
			}),
		{ initialProps: { restored: false, loaded: true } },
	);
	try {
		expect(result.current.pendingPromptData).toBe("cases");
		expect(result.current.acceptsAnswers()).toBe(false);
		rerender({ restored: true, loaded: false });
		expect(result.current.pendingPromptData).toBe("lookup");
		expect(result.current.acceptsAnswers()).toBe(false);
		rerender({ restored: true, loaded: true });
		expect(result.current.acceptsAnswers()).toBe(true);
		expect(result.current.drawnInputs).toEqual([fields[0]]);
		const picked = applySearchAddressMessage(
			result.current.draft,
			fields,
			source,
			{ region: `O'Brien said "hello"` },
			undefined,
			WEB_APPS_RULES,
		);
		act(() => result.current.changeDraft(picked.answers));
		const submitted = await manualSearchSubmission(
			WEB_APPS_RULES,
			config,
			"person",
			result.current.widgetAnswers(result.current.draft),
			session,
			environment,
			{ openingAnswers: result.current.openingAnswers },
		);
		expect(submitted.errors.get("region")).toContain("quotation mark");
	} finally {
		unmount();
	}
});

function runEnvironment(inputs: readonly SearchInputDef[]) {
	const doc = buildDoc({
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				uuid: "people",
				name: "People",
				caseType: "person",
				caseListConfig: { ...caseListConfig([]), searchInputs: [...inputs] },
			},
		],
	});
	return { doc, moduleUuid: doc.moduleOrder[0] };
}

it("keeps opening dates and their receipt through an unrelated refresh and reads a new menu opening", async () => {
	const source = term(sessionContext("userid"));
	const uuid = testUuid("held-range");
	const fields = [
		simpleSearchInputDef(uuid, "period", "Dates", "date-range", "period", {
			default: source,
		}),
	];
	const environment = runEnvironment(fields);
	const field =
		environment.doc.modules[environment.moduleUuid].caseListConfig
			?.searchInputs[0];
	if (!field || !isRangeWithDefault(field))
		throw new Error("Expected a range with a default.");
	let week = "first week";
	vi.mocked(openSearchRangesAction)
		.mockImplementation(async () => ({
			kind: "opened",
			fields: [
				{
					field,
					answers: {
						"=starting:period": week,
						"=opening:period": `${week} proof`,
					},
				},
			],
		}))
		.mockResolvedValueOnce({
			kind: "opened",
			fields: [
				{
					field: { ...field, label: "Previous label" },
					answers: { "=starting:period": "obsolete dates" },
				},
			],
		});
	const { result, rerender, unmount } = renderHook(
		({ scope, active }) =>
			useSearchInputRunState({
				scopeKey: scope,
				searchInputs: fields,
				session,
				environment: { ...environment },
				rangeTarget: active
					? { appId: "demo", device: webAppsDevice() }
					: undefined,
			}),
		{ initialProps: { scope: "menu one", active: true } },
	);
	try {
		await waitFor(() => expect(result.current.retryOpening).toBeDefined());
		expect(result.current.pending).toBe(true);
		act(() => result.current.retryOpening?.());
		await waitFor(() =>
			expect(result.current.draft.get("=starting:period")).toBe("first week"),
		);
		act(() => result.current.submit(result.current.draft));
		week = "second week";
		rerender({ scope: "menu one", active: true });
		expect(result.current.submitted.get("=opening:period")).toBe(
			"first week proof",
		);
		expect(openSearchRangesAction).toHaveBeenCalledTimes(2);
		rerender({ scope: "menu two", active: false });
		rerender({ scope: "menu one again", active: true });
		await waitFor(() =>
			expect(result.current.draft.get("=starting:period")).toBe("second week"),
		);
		expect(openSearchRangesAction).toHaveBeenCalledTimes(3);
	} finally {
		unmount();
		vi.mocked(openSearchRangesAction).mockReset();
	}
});
