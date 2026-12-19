// @vitest-environment happy-dom

// Hook orchestration at the Server Action boundary: actual resources, session
// state and invalidation; controlled action promises. Server authorization,
// SQL matching and persistence are proved by the action/Postgres suites.

import {
	act,
	cleanup,
	fireEvent,
	renderHook,
	waitFor,
} from "@testing-library/react";
import {
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	resolveCaseListConfig,
} from "@/lib/__tests__/docHelpers";
import {
	ReconcilerContext,
	type ReconcilerContextValue,
} from "@/lib/collab/context";
import { createLookupManifestBroker } from "@/lib/collab/lookupManifestFrame";
import {
	promptLookupContext,
	promptLookupRows,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { BlueprintDocProvider } from "@/lib/doc/provider";
import {
	type BlueprintDoc,
	type CalculatedSort,
	type CaseListConfig,
	type CaseType,
	NAMED_TILE_SLOTS,
	plainColumn,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	count,
	eq,
	gt,
	ifExpr,
	literal,
	matchAll,
	term,
} from "@/lib/domain/expression";
import { uuidSchema } from "@/lib/domain/uuid";
import {
	caseListPlaceOnReturn,
	NEW_LIST_PLACE,
} from "@/lib/preview/caseListReturn";
import {
	type CaseListSortChoice,
	LIST_ORDER,
} from "@/lib/preview/caseListSortMenu";
import { androidDevice } from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import type {
	CaseRowWithCalculated,
	LoadCasesResult,
} from "@/lib/preview/engine/caseDataBindingTypes";
import {
	previewAsMe,
	previewSessionValues,
} from "@/lib/preview/engine/identity";
import {
	predicateLookupsCovered,
	previewLookupData,
} from "@/lib/preview/engine/lookupEvaluation";
import {
	usePreviewPlatformRules,
	usePreviewSearchState,
	usePreviewSessionId,
} from "@/lib/session/hooks";
import {
	actionSearch,
	searchWithLatestInputs,
	submittedSearchKey,
	submittedSearchOf,
} from "@/lib/session/previewSearchState";
import { BuilderSessionContext } from "@/lib/session/provider";
import { createBuilderSessionStore } from "@/lib/session/store";

// The hook imports a Server Action from a `"use server"` module.
// Vitest's `vi.mock` is hoisted above every import, so the mocked
// surface is what `useResetSampleCases` resolves at call time. Each
// test sets `mockResolvedValueOnce` against the action it wants to
// drive.
vi.mock("@/lib/preview/engine/caseDataBinding", () => ({
	loadCaseCountAction: vi.fn(),
	loadCasesAction: vi.fn(),
	loadCaseDataAction: vi.fn(),
	populateSampleCasesAction: vi.fn(),
	resetSampleCasesAction: vi.fn(),
}));
vi.mock("@/lib/preview/engine/openSearchRangesAction", () => ({
	openSearchRangesAction: vi.fn(),
}));

import {
	loadCaseCountAction,
	loadCaseDataAction,
	loadCasesAction,
	resetSampleCasesAction,
} from "@/lib/preview/engine/caseDataBinding";
import {
	invalidateCaseData,
	useCaseDataReplacementRevision,
	useCaseDataRevision,
} from "../caseDataInvalidation";
import {
	useCaseCount,
	useCaseData,
	useCases,
	useResetSampleCases,
} from "../useCaseDataBinding";
import { useCaseListOrderPlan } from "../useCaseListOrderPlan";
import {
	type CaseListVisibility,
	useCaseListMenuReturnFocus,
	useCaseListPage,
	useCaseListSearch,
} from "../useCaseListPage";
import { useSearchInputRunState } from "../useSearchInputRunState";

const APP_ID = "app-hook-test";

/** The document the running Preview reads its platform and language from. */
function Doc({ children }: { children: ReactNode }) {
	return <BlueprintDocProvider appId={APP_ID}>{children}</BlueprintDocProvider>;
}

/** The live `CaseType` definition the hook forwards verbatim to the
 *  action — the hook never reads its shape, so an empty-property literal
 *  keeps the fixture cheap. */
const PATIENT: CaseType = { name: "patient", properties: [] };

const pendingActions = new Set<{
	promise: Promise<unknown>;
	cancel: () => void;
}>();
function scopeContext(projectScopeId: string): ReconcilerContextValue {
	const unexpected = (): never => {
		throw new Error("This resource only consumes reconciler runtime identity");
	};
	return {
		projectScopeId,
		get reconciler() {
			return unexpected();
		},
		activate: unexpected,
		subscribePresence: unexpected,
		subscribeAppOrganization: unexpected,
		subscribePreviewProjectSpace: unexpected,
		subscribePreviewTargetFacts: unexpected,
		subscribeLookupManifest: unexpected,
		subscribeProjectScopeReset: unexpected,
		isProjectScopeCurrent: unexpected,
	};
}
function ownedActionPromise<T>(
	executor: (resolve: (value: T | PromiseLike<T>) => void) => void,
): Promise<T> {
	const gate = Promise.withResolvers<T>();
	pendingActions.add({
		promise: gate.promise,
		cancel: () => gate.reject(new Error("Action peer closed during teardown")),
	});
	executor(gate.resolve);
	return gate.promise;
}
afterEach(async () => {
	cleanup();
	for (const task of pendingActions) task.cancel();
	await Promise.allSettled([...pendingActions].map((task) => task.promise));
	pendingActions.clear();
	vi.restoreAllMocks();
});
const CASE_ROW: CaseRowWithCalculated = {
	case_id: "source-case",
	app_id: APP_ID,
	case_type: "patient",
	owner_id: "worker",
	status: "open",
	opened_on: null,
	modified_on: null,
	closed_on: null,
	case_name: "Source patient",
	external_id: null,
	parent_case_id: null,
	properties: {},
	calculated: {},
};

beforeEach(() => {
	vi.mocked(loadCaseCountAction).mockReset();
	vi.mocked(loadCaseDataAction).mockReset();
	vi.mocked(loadCasesAction).mockReset();
	vi.mocked(resetSampleCasesAction).mockReset();
});

describe("useResetSampleCases", () => {
	it("forwards the selected persona so regenerated rows keep the visible worker owner", async () => {
		const personaUuid = "persona-asha";
		vi.mocked(resetSampleCasesAction).mockResolvedValueOnce({
			kind: "ok",
			inserted: 30,
		});
		const store = createBuilderSessionStore({ appId: APP_ID });
		store.getState().setPreviewPersonaUuid(personaUuid);
		const wrapper = ({ children }: { children: ReactNode }) => (
			<BuilderSessionContext value={store}>
				<Doc>{children}</Doc>
			</BuilderSessionContext>
		);
		const { result } = renderHook(
			() => useResetSampleCases({ appId: APP_ID, caseType: PATIENT }),
			{ wrapper },
		);

		await result.current();
		expect(resetSampleCasesAction).toHaveBeenCalledWith(
			APP_ID,
			PATIENT,
			personaUuid,
		);
	});

	it("drops the preview persona before edit-mode sample-data actions return", async () => {
		vi.mocked(resetSampleCasesAction).mockResolvedValueOnce({
			kind: "ok",
			inserted: 30,
		});
		const store = createBuilderSessionStore({ appId: APP_ID });
		store.getState().setPreviewing(true);
		store.getState().setPreviewPersonaUuid("persona-asha");
		const wrapper = ({ children }: { children: ReactNode }) => (
			<BuilderSessionContext value={store}>
				<Doc>{children}</Doc>
			</BuilderSessionContext>
		);
		const { result } = renderHook(
			() => useResetSampleCases({ appId: APP_ID, caseType: PATIENT }),
			{ wrapper },
		);

		act(() => store.getState().setPreviewing(false));
		await result.current();

		expect(resetSampleCasesAction).toHaveBeenCalledWith(
			APP_ID,
			PATIENT,
			undefined,
		);
	});

	it("invalidates every subscriber for the case type after a successful reset", async () => {
		vi.mocked(resetSampleCasesAction).mockResolvedValueOnce({
			kind: "ok",
			inserted: 30,
		});
		const revision = renderHook(
			() => useCaseDataRevision(APP_ID, PATIENT.name),
			{ wrapper: Doc },
		);
		const before = revision.result.current;
		const replacementRevision = renderHook(
			() => useCaseDataReplacementRevision(APP_ID, PATIENT.name),
			{ wrapper: Doc },
		);
		const replacementBefore = replacementRevision.result.current;
		const reset = renderHook(
			() => useResetSampleCases({ appId: APP_ID, caseType: PATIENT }),
			{ wrapper: Doc },
		);

		await act(async () => {
			await reset.result.current();
		});

		expect(revision.result.current).toBe(before + 1);
		expect(replacementRevision.result.current).toBe(replacementBefore + 1);
	});
});

describe("useCases query constraints", () => {
	it("masks source-Project rows at the epoch boundary and rejects their late settle", async () => {
		let resolveSource: ((value: LoadCasesResult) => void) | undefined;
		let resolveDestination: ((value: LoadCasesResult) => void) | undefined;
		vi.mocked(loadCasesAction)
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					resolveSource = resolve;
				}),
			)
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					resolveDestination = resolve;
				}),
			);
		const store = createBuilderSessionStore({ appId: APP_ID });
		const wrapper = ({ children }: { children: ReactNode }) => (
			<BuilderSessionContext value={store}>
				<Doc>{children}</Doc>
			</BuilderSessionContext>
		);
		const hook = renderHook(
			() => useCases({ appId: APP_ID, caseType: PATIENT.name }),
			{ wrapper },
		);

		await waitFor(() => expect(loadCasesAction).toHaveBeenCalledTimes(1));
		act(() => {
			store.getState().beginAccessRefresh();
		});
		// The epoch is part of the render identity, so source rows disappear in
		// the same render. The query is deliberately idle while no authoritative
		// Project snapshot exists; it becomes loading only after authorization.
		expect(hook.result.current.state).toEqual({ kind: "idle" });
		/* The new epoch is intentionally dormant until GET installs its atomic
		 * Project/role/doc snapshot. A pre-snapshot read could otherwise publish
		 * source-authorized data under the destination generation. */
		expect(loadCasesAction).toHaveBeenCalledTimes(1);

		await act(async () => {
			resolveSource?.({
				kind: "rows",
				rows: [
					{
						case_id: "source-case",
						app_id: APP_ID,
						case_type: PATIENT.name,
						owner_id: "source-owner",
						status: "open",
						opened_on: null,
						modified_on: null,
						closed_on: null,
						case_name: "Source household",
						external_id: null,
						parent_case_id: null,
						properties: {},
						calculated: {},
					},
				],
				constraintSource: "unconstrained",
			});
		});
		expect(hook.result.current.state).toEqual({ kind: "idle" });
		act(() => {
			store.getState().applyAccessSnapshot({
				projectId: "destination-project",
				role: "editor",
				canEdit: true,
			});
		});
		await waitFor(() => expect(loadCasesAction).toHaveBeenCalledTimes(2));

		await act(async () => {
			resolveDestination?.({
				kind: "empty",
				constraintSource: "unconstrained",
			});
		});
		await waitFor(() =>
			expect(hook.result.current.state).toEqual({
				kind: "empty",
				constraintSource: "unconstrained",
			}),
		);
	});

	it("forwards a bounded page and treats a page change as a request identity boundary", async () => {
		let resolveNext:
			| ((value: {
					kind: "rows";
					rows: CaseRowWithCalculated[];
					totalCount: number;
					pageOffset: number;
					pageSize: number;
					constraintSource: "unconstrained";
			  }) => void)
			| undefined;
		vi.mocked(loadCasesAction)
			.mockResolvedValueOnce({
				constraintSource: "unconstrained",
				kind: "rows",
				rows: [CASE_ROW],
				totalCount: 75,
				pageOffset: 0,
				pageSize: 50,
			})
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					resolveNext = resolve;
				}),
			);
		let page = { offset: 0, limit: 50 };
		const hook = renderHook(
			() => useCases({ appId: APP_ID, caseType: PATIENT.name, page }),
			{ wrapper: Doc },
		);

		await waitFor(() => expect(hook.result.current.state.kind).toBe("rows"));
		expect(loadCasesAction).toHaveBeenLastCalledWith(
			expect.objectContaining({ page: { offset: 0, limit: 50 } }),
		);

		page = { offset: 50, limit: 50 };
		hook.rerender();
		expect(hook.result.current.state).toEqual({ kind: "loading" });
		expect(loadCasesAction).toHaveBeenLastCalledWith(
			expect.objectContaining({ page: { offset: 50, limit: 50 } }),
		);

		await act(async () =>
			resolveNext?.({
				constraintSource: "unconstrained",
				kind: "rows",
				rows: [CASE_ROW],
				totalCount: 75,
				pageOffset: 50,
				pageSize: 50,
			}),
		);
		await waitFor(() =>
			expect(hook.result.current.state).toMatchObject({
				constraintSource: "unconstrained",
				kind: "rows",
				pageOffset: 50,
			}),
		);
	});

	it("pauses Android Search page two during a lookup refresh and redraws only for a new submission or session", async () => {
		if (promptLookupContext.kind !== "available")
			throw new Error("This Search reads the regions table.");
		const definitions = promptLookupContext.definitions;
		const [regions] = definitions;
		const initial = previewLookupData({
			projectRevision: "1",
			definitions,
			rowsByTable: promptLookupRows,
		});
		const refreshed = previewLookupData({
			projectRevision: "2",
			definitions,
			rowsByTable: new Map(
				[...promptLookupRows].map(([id, rows]) => [id, rows.slice(1)]),
			),
		});
		const worker = previewSessionValues(
			previewAsMe({ id: "worker", name: "Worker" }),
			androidDevice(),
		);
		const session = createBuilderSessionStore({ appId: APP_ID });
		session.getState().setPreviewPlatform("android");
		session.getState().setPreviewing(true);
		const broker = createLookupManifestBroker();
		const context = scopeContext("list");
		context.subscribeAppOrganization = () => () => {};
		context.subscribeLookupManifest = broker.subscribe;
		const wrapper = ({ children }: { children: ReactNode }) => (
			<BuilderSessionContext value={session}>
				<ReconcilerContext value={context}>
					<BlueprintDocProvider
						appId={APP_ID}
						initialDoc={toPersistableDoc(blueprint)}
					>
						{children}
					</BlueprintDocProvider>
				</ReconcilerContext>
			</BuilderSessionContext>
		);
		const config = caseListConfig([{ field: "case_name", header: "Name" }]);
		const regionCount = count({
			kind: "table-rows",
			tableId: regions.id,
			where: [],
		});
		const condition = gt(regionCount, literal(0));
		config.searchInputs = [
			simpleSearchInputDef(
				testUuid("patient-name"),
				"patient_name",
				"Name",
				"text",
				"case_name",
				{
					default: ifExpr(
						eq(regionCount, literal(3)),
						term(literal("Ada")),
						term(literal("Bea")),
					),
				},
			),
		];
		config.calculatedSorts = [
			{
				uuid: testUuid("visit-order"),
				expression: { kind: "call", fn: "random", args: [] },
				direction: "asc",
				priority: 0,
			},
		];
		const blueprint = buildDoc({
			appId: APP_ID,
			caseTypes: [PATIENT],
			modules: [
				{
					name: "Visits",
					caseType: PATIENT.name,
					caseListMenuItem: {},
					caseListConfig: config,
					caseSearchConfig: { searchButtonDisplayCondition: condition },
				},
			],
		});
		const moduleUuid = blueprint.moduleOrder[0];
		const answers = { patient_name: "Sam" };
		session.getState().setPreviewSearchState(moduleUuid, actionSearch(answers));
		const reply: LoadCasesResult = {
			kind: "rows",
			rows: [CASE_ROW],
			constraintSource: "worker-search",
		};
		vi.mocked(loadCasesAction).mockResolvedValue(reply);
		const { result, rerender } = renderHook(
			({ lookup }) => {
				const rules = usePreviewPlatformRules();
				const previewSessionId = usePreviewSessionId();
				const standing = submittedSearchOf(usePreviewSearchState(moduleUuid));
				const run = useSearchInputRunState({
					scopeKey: previewSessionId,
					searchInputs: config.searchInputs,
					session: worker,
					rules,
					environment: { doc: blueprint, moduleUuid, lookup },
					lookupLoading: !lookup,
				});
				// The action stays relevant on both revisions. While its table
				// loads, a standing Search must never fall back to Browse.
				const search = useCaseListSearch(true, "browse", {
					hasSubmitted: run.hasSubmitted,
					submitted: run.submitted,
					standingSearch: !!standing,
					readsRegisteredCase: false,
					searchRelevant: predicateLookupsCovered(condition, lookup)
						? true
						: "undecided",
				});
				const list = useCaseListPage({
					appId: APP_ID,
					scopeEpoch: 0,
					moduleUuid,
					previewSessionId,
					previewPersonaUuid: undefined,
					standingSubmission: standing?.submission ?? "",
					visibility: "list",
					platform: "android",
					orderDraws: rules.orderDraws,
					caseTypeName: PATIENT.name,
					config,
					orderConfig: config,
					orderPlan: useCaseListOrderPlan(
						moduleUuid,
						config,
						search.forPlace ? "search" : "case",
					),
					placeExclusions: undefined,
					search: search.forPlace,
					replacementRevision: 0,
				});
				const { state } = useCases({
					appId: APP_ID,
					blueprint,
					moduleUuid,
					caseType: search.readsList ? list.caseTypeForPage : undefined,
					caseListConfig: config,
					search: search.active !== undefined,
					inputValues: search.active,
					page: list.page,
					requestScopeKey: list.selectionScopeKey,
					orderDrawLoad: list.orderDrawLoad,
				});
				return { state, run, list };
			},
			{
				wrapper,
				initialProps: { lookup: initial as typeof initial | undefined },
			},
		);
		const read = async (offset: number, searched = true) => {
			await waitFor(() => expect(result.current.state.kind).toBe("rows"));
			const request = vi.mocked(loadCasesAction).mock.lastCall?.[0];
			expect(request).toMatchObject({
				device: { platform: "android" },
				page: { offset, limit: 50 },
				inputValues: searched ? answers : undefined,
			});
			expect(request?.search === true).toBe(searched);
			return uuidSchema.parse(request?.orderDrawLoad);
		};
		expect(result.current.run.defaults.get("patient_name")).toBe("Ada");
		expect(loadCasesAction).not.toHaveBeenCalled();
		const draft = new Map(Object.entries(answers));
		act(() => result.current.run.restore(draft));
		const load = await read(0);
		act(() => result.current.list.selectPage(1));
		expect(await read(50)).toBe(load);
		const selectedUnder = result.current.list.selectionScopeKey;
		rerender({ lookup: undefined });
		expect(result.current.run.refreshing).toBe(true);
		expect(result.current.state.kind).toBe("idle");
		let release: ((value: LoadCasesResult) => void) | undefined;
		vi.mocked(loadCasesAction).mockImplementationOnce(() =>
			ownedActionPromise((resolve) => {
				release = resolve;
			}),
		);
		act(() => {
			expect(
				broker.install({
					projectId: "project",
					projectRevision: "2",
					tables: [
						{
							id: regions.id,
							name: regions.name,
							tag: regions.tag,
							columnCount: regions.columns.length,
							rowCount: 2,
							dataBytes: 100,
							definitionRevision: "1",
							rowsRevision: "2",
							tableRevision: "2",
						},
					],
				}),
			).toBe(true);
		});
		expect(result.current.list.selectionScopeKey).not.toBe(selectedUnder);
		expect(result.current.list.orderDrawLoad).toBe(load);
		expect(result.current.list.page.offset).toBe(50);
		expect(loadCasesAction).toHaveBeenCalledTimes(2);
		rerender({ lookup: refreshed });
		expect(result.current.run.defaults.get("patient_name")).toBe("Bea");
		expect(result.current.state.kind).toBe("loading");
		await act(async () => release?.(reply));
		expect(await read(50)).toBe(load);
		expect(loadCasesAction).toHaveBeenCalledTimes(3);
		act(() => {
			result.current.run.submit(draft);
			session
				.getState()
				.setPreviewSearchState(moduleUuid, actionSearch(answers));
		});
		const next = await read(0);
		expect(next).not.toBe(load);
		expect(loadCasesAction).toHaveBeenCalledTimes(4);
		act(() => session.getState().setPreviewSearchRevision("new-calendar"));
		expect(await read(0, false)).not.toBe(next);
	});

	it.each([
		{ platform: "android", draws: true, leaving: "menu", interrupt: false },
		{ platform: "android", draws: true, leaving: "menu", interrupt: true },
		{ platform: "android", draws: true, leaving: "outgoing", interrupt: false },
		{ platform: "android", draws: false, leaving: "menu", interrupt: false },
		{ platform: "web-apps", draws: false, leaving: "menu", interrupt: false },
		{
			platform: "web-apps",
			draws: false,
			leaving: "outgoing",
			interrupt: false,
		},
	] as const)(
		"keeps outgoing rows and restores focus on Back from a menu ($platform, draws $draws, $leaving, interrupted $interrupt)",
		async ({ platform, draws, leaving, interrupt }) => {
			const session = createBuilderSessionStore({ appId: APP_ID });
			session.getState().setPreviewPlatform(platform);
			session.getState().setPreviewing(true);
			const config = caseListConfig([{ field: "case_name", header: "Name" }]);
			if (draws)
				config.calculatedSorts = [
					{
						uuid: testUuid("visit-order"),
						expression: { kind: "call", fn: "random", args: [] },
						direction: "asc",
						priority: 0,
					},
				];
			const blueprint = buildDoc({
				appId: APP_ID,
				caseTypes: [PATIENT],
				modules: [
					{
						name: "Visits",
						caseType: PATIENT.name,
						caseListMenuItem: {},
						caseListConfig: config,
					},
				],
			});
			const moduleUuid = blueprint.moduleOrder[0];
			const wrapper = ({ children }: { children: ReactNode }) => (
				<BuilderSessionContext value={session}>
					<BlueprintDocProvider
						appId={APP_ID}
						initialDoc={toPersistableDoc(blueprint)}
					>
						{children}
					</BlueprintDocProvider>
				</BuilderSessionContext>
			);
			const reply = {
				kind: "rows",
				rows: [CASE_ROW],
				constraintSource: "unconstrained",
			} as const;
			let release: ((value: LoadCasesResult) => void) | undefined;
			vi.mocked(loadCasesAction)
				.mockResolvedValueOnce(reply)
				.mockImplementationOnce(() =>
					ownedActionPromise((resolve) => {
						release = resolve;
					}),
				);
			const restore = vi.fn();
			const { result, rerender } = renderHook(
				({ visibility }: { visibility: CaseListVisibility }) => {
					const search = useCaseListSearch(visibility === "list", "browse", {
						hasSubmitted: false,
						submitted: new Map(),
						standingSearch: false,
						readsRegisteredCase: false,
						searchRelevant: false,
					});
					const list = useCaseListPage({
						appId: APP_ID,
						scopeEpoch: 0,
						moduleUuid,
						previewSessionId: usePreviewSessionId(),
						previewPersonaUuid: undefined,
						standingSubmission: "",
						visibility,
						platform,
						orderDraws: usePreviewPlatformRules().orderDraws,
						caseTypeName: PATIENT.name,
						config,
						orderConfig: config,
						orderPlan: useCaseListOrderPlan(moduleUuid, config),
						placeExclusions: undefined,
						search: search.forPlace,
						replacementRevision: 0,
					});
					const { state, fetching, waitingForOrder } = useCases({
						appId: APP_ID,
						blueprint,
						moduleUuid,
						outgoing: visibility === "outgoing",
						caseType: search.readsList ? list.caseTypeForPage : undefined,
						caseListConfig: config,
						page: list.page,
						requestScopeKey: list.selectionScopeKey,
						orderDrawLoad: list.orderDrawLoad,
					});
					useCaseListMenuReturnFocus({
						visibility,
						scope: list.selectionScopeKey,
						waiting:
							waitingForOrder ||
							fetching ||
							state.kind === "loading" ||
							state.kind === "idle",
						restore,
					});
					return state;
				},
				{ wrapper, initialProps: { visibility: "list" as CaseListVisibility } },
			);
			await waitFor(() => expect(result.current.kind).toBe("rows"));
			const load = vi.mocked(loadCasesAction).mock.lastCall?.[0].orderDrawLoad;
			rerender({ visibility: leaving });
			if (leaving === "outgoing") {
				// The outgoing Activity still needs its height, but not a
				// fresh read when another case changes on the way out.
				act(() => invalidateCaseData(APP_ID, PATIENT.name));
			}
			expect(loadCasesAction).toHaveBeenCalledTimes(1);
			expect(result.current.kind).toBe(
				draws && leaving === "menu" ? "idle" : "rows",
			);
			expect(restore).not.toHaveBeenCalled();
			rerender({ visibility: "list" });
			if (draws || leaving === "outgoing") {
				expect(loadCasesAction).toHaveBeenCalledTimes(2);
				const next =
					vi.mocked(loadCasesAction).mock.lastCall?.[0].orderDrawLoad;
				if (draws)
					expect(uuidSchema.parse(next)).not.toBe(uuidSchema.parse(load));
				else expect(next).toBeUndefined();
				expect(result.current.kind).toBe(draws ? "loading" : "rows");
				expect(restore).not.toHaveBeenCalled();
				if (interrupt) fireEvent.keyDown(document.body, { key: "Tab" });
				await act(async () => release?.(reply));
			} else {
				expect(load).toBeUndefined();
				expect(loadCasesAction).toHaveBeenCalledTimes(1);
			}
			expect(result.current.kind).toBe("rows");
			expect(restore).toHaveBeenCalledTimes(
				leaving === "menu" && !interrupt ? 1 : 0,
			);
		},
	);

	it.each([false, true])(
		"waits for the replayed Search on Back (interrupted %s)",
		async (interrupt) => {
			const session = createBuilderSessionStore({ appId: APP_ID });
			session.getState().setPreviewPlatform("web-apps");
			session.getState().setPreviewing(true);
			const moduleUuid = testUuid("patient-search");
			const original = {
				kind: "action",
				submission: testUuid("search"),
				answers: { name: "Source" },
			} as const;
			session.getState().setPreviewSearchState(moduleUuid, original);
			const edited = { name: "Next" };
			const replay = searchWithLatestInputs(
				original,
				edited,
				new Set(["name"]),
			);
			const wrapper = ({ children }: { children: ReactNode }) => (
				<BuilderSessionContext value={session}>
					<Doc>{children}</Doc>
				</BuilderSessionContext>
			);
			let release: ((value: LoadCasesResult) => void) | undefined;
			vi.mocked(loadCasesAction)
				.mockResolvedValueOnce({
					kind: "rows",
					rows: [CASE_ROW],
					constraintSource: "worker-search",
				})
				.mockImplementationOnce(() =>
					ownedActionPromise((resolve) => {
						release = resolve;
					}),
				);
			const restore = vi.fn();
			const { result, rerender } = renderHook(
				({ back }) => {
					const standing = submittedSearchOf(usePreviewSearchState(moduleUuid));
					const held = useRef(submittedSearchKey(original));
					const [answers, setAnswers] = useState<ReadonlyMap<string, string>>(
						() => new Map(Object.entries(original.answers)),
					);
					const { state, fetching, waitingForAnswers } = useCases({
						appId: APP_ID,
						caseType: PATIENT.name,
						search: true,
						inputValues: answers,
						searchSubmission: original.submission,
					});
					useCaseListMenuReturnFocus({
						visibility: back ? "list" : "menu",
						scope: original.submission,
						waiting: fetching || waitingForAnswers || state.kind === "loading",
						awaitingReplay: () =>
							standing !== undefined &&
							held.current !== submittedSearchKey(standing),
						restore,
					});
					// The shell's layout effect runs after the list's. The screen
					// takes the new answers in a subsequent passive effect.
					useLayoutEffect(() => {
						if (back)
							session.getState().setPreviewSearchState(moduleUuid, replay);
					}, [back]);
					useEffect(() => {
						if (!standing || held.current === submittedSearchKey(standing))
							return;
						held.current = submittedSearchKey(standing);
						setAnswers(new Map(Object.entries(standing.answers)));
					}, [standing]);
					return state;
				},
				{ wrapper, initialProps: { back: false } },
			);
			await waitFor(() => expect(result.current.kind).toBe("rows"));
			rerender({ back: true });
			expect(loadCasesAction).toHaveBeenCalledTimes(2);
			expect(vi.mocked(loadCasesAction).mock.lastCall?.[0].inputValues).toEqual(
				edited,
			);
			expect(result.current).toMatchObject({ kind: "rows", rows: [CASE_ROW] });
			expect(restore).not.toHaveBeenCalled();
			if (interrupt) fireEvent.keyDown(document.body, { key: "Tab" });
			await act(async () =>
				release?.({ kind: "empty", constraintSource: "worker-search" }),
			);
			expect(result.current.kind).toBe("empty");
			expect(restore).toHaveBeenCalledTimes(interrupt ? 0 : 1);
		},
	);

	it("waits for Android to restore the default sort before focusing a static list on Back", async () => {
		const session = createBuilderSessionStore({ appId: APP_ID });
		session.getState().setPreviewPlatform("android");
		session.getState().setPreviewing(true);
		const wrapper = ({ children }: { children: ReactNode }) => (
			<BuilderSessionContext value={session}>
				<Doc>{children}</Doc>
			</BuilderSessionContext>
		);
		const picked: CaseListSortChoice = {
			picks: [{ column: testUuid("name"), reversed: true }],
			thenListOrder: true,
		};
		const restore = vi.fn();
		let release: ((value: LoadCasesResult) => void) | undefined;
		vi.mocked(loadCasesAction)
			.mockResolvedValueOnce({
				kind: "rows",
				rows: [CASE_ROW],
				constraintSource: "unconstrained",
			})
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					release = resolve;
				}),
			);
		const { result, rerender } = renderHook(
			({ menu }) => {
				const left = { ...NEW_LIST_PLACE, sort: picked };
				const rules = usePreviewPlatformRules();
				const place = menu
					? left
					: caseListPlaceOnReturn(
							left,
							undefined,
							"back",
							rules.caseListReturn,
						);
				const { state, fetching, waitingForOrder } = useCases({
					appId: APP_ID,
					caseType: PATIENT.name,
					page: { offset: place.page * 50, limit: 50 },
					sortChoice: place.sort,
				});
				useCaseListMenuReturnFocus({
					visibility: menu ? "menu" : "list",
					scope: usePreviewSessionId(),
					waiting:
						waitingForOrder ||
						fetching ||
						state.kind === "loading" ||
						state.kind === "idle",
					restore,
				});
				return state;
			},
			{ wrapper, initialProps: { menu: true } },
		);
		await waitFor(() => expect(result.current.kind).toBe("rows"));
		expect(vi.mocked(loadCasesAction).mock.lastCall?.[0].sortChoice).toEqual(
			picked,
		);
		rerender({ menu: false });
		expect(loadCasesAction).toHaveBeenCalledTimes(2);
		expect(
			vi.mocked(loadCasesAction).mock.lastCall?.[0].sortChoice,
		).toBeUndefined();
		// The stale page has no deferred comparisons and remains visible,
		// but its only button will disappear when the new order arrives.
		expect(result.current).toMatchObject({ kind: "rows", rows: [CASE_ROW] });
		expect(restore).not.toHaveBeenCalled();
		await act(async () =>
			release?.({
				kind: "rows",
				rows: [{ ...CASE_ROW, case_id: "another" }],
				constraintSource: "unconstrained",
			}),
		);
		expect(result.current).toMatchObject({
			kind: "rows",
			rows: [{ case_id: "another" }],
		});
		expect(restore).toHaveBeenCalledTimes(1);
	});

	it("never requests the outgoing Web Apps page or exposes its rows to the next worker", async () => {
		const session = createBuilderSessionStore({ appId: APP_ID });
		session.getState().setPreviewPlatform("web-apps");
		session.getState().setPreviewing(true);
		const firstRun = session.getState().previewSessionId;
		const nextWorker = testUuid("second-worker");
		const picked: CaseListSortChoice = {
			picks: [{ column: testUuid("name"), reversed: true }],
			thenListOrder: false,
		};
		const wrapper = ({ children }: { children: ReactNode }) => (
			<BuilderSessionContext value={session}>
				<Doc>{children}</Doc>
			</BuilderSessionContext>
		);
		vi.mocked(loadCasesAction)
			.mockResolvedValueOnce({
				kind: "rows",
				rows: [CASE_ROW],
				constraintSource: "unconstrained",
			})
			.mockResolvedValue({
				kind: "rows",
				rows: [{ ...CASE_ROW, case_id: "next-worker-case" }],
				constraintSource: "unconstrained",
			});
		const { result, rerender } = renderHook(
			({ reopened }) => {
				const run = usePreviewSessionId();
				// Switching workers goes Home in the same interaction. Until
				// the next screen mounts the old list still holds page two.
				return useCases({
					appId: APP_ID,
					caseType: PATIENT.name,
					requestScopeKey: run,
					outgoing: !reopened && run !== firstRun,
					page: { offset: reopened ? 0 : 50, limit: 50 },
					sortChoice: reopened ? LIST_ORDER : picked,
				});
			},
			{ wrapper, initialProps: { reopened: false } },
		);
		await waitFor(() => expect(result.current.state.kind).toBe("rows"));
		expect(vi.mocked(loadCasesAction).mock.lastCall?.[0]).toMatchObject({
			page: { offset: 50 },
			sortChoice: picked,
		});
		act(() => session.getState().setPreviewPersonaUuid(nextWorker));
		expect(result.current.state.kind).toBe("idle");
		await act(async () => result.current.reload());
		expect(loadCasesAction).toHaveBeenCalledTimes(1);
		rerender({ reopened: true });
		await waitFor(() =>
			expect(result.current.state).toMatchObject({
				kind: "rows",
				rows: [{ case_id: "next-worker-case" }],
			}),
		);
		expect(loadCasesAction).toHaveBeenCalledTimes(2);
		const next = vi.mocked(loadCasesAction).mock.lastCall?.[0];
		expect(next).toMatchObject({
			personaUuid: nextWorker,
			page: { offset: 0 },
		});
		expect(next?.sortChoice).toBeUndefined();
	});

	it("waits for a fresh Android order even at the same offset with the same submission", async () => {
		const session = createBuilderSessionStore({ appId: APP_ID });
		session.getState().setPreviewPlatform("android");
		session.getState().setPreviewing(true);
		const wrapper = ({ children }: { children: ReactNode }) => (
			<BuilderSessionContext value={session}>
				<Doc>{children}</Doc>
			</BuilderSessionContext>
		);
		let release: ((value: LoadCasesResult) => void) | undefined;
		vi.mocked(loadCasesAction)
			.mockResolvedValueOnce({
				kind: "rows",
				rows: [CASE_ROW],
				constraintSource: "worker-search",
			})
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					release = resolve;
				}),
			);
		const { result, rerender } = renderHook(
			({ orderDrawLoad }) =>
				useCases({
					appId: APP_ID,
					caseType: PATIENT.name,
					search: true,
					page: { offset: 0, limit: 50 },
					requestScopeKey: "same-submission",
					orderDrawLoad,
				}),
			{ wrapper, initialProps: { orderDrawLoad: testUuid("first-load") } },
		);
		await waitFor(() => expect(result.current.state.kind).toBe("rows"));
		rerender({ orderDrawLoad: testUuid("second-load") });
		expect(result.current.state.kind).toBe("loading");
		await act(async () =>
			release?.({
				kind: "rows",
				rows: [{ ...CASE_ROW, case_id: "next" }],
				constraintSource: "worker-search",
			}),
		);
		expect(result.current.state).toMatchObject({
			kind: "rows",
			rows: [{ case_id: "next" }],
		});
	});

	it.each([true, false])(
		"uses only surviving named tile calculations for a Web Apps redraw (draw first: %s)",
		(drawFirst) => {
			const columns = NAMED_TILE_SLOTS.map((slot) =>
				plainColumn(testUuid(`visit-${slot}`), "case_name", slot),
			);
			const config = resolveCaseListConfig({
				columns,
				searchInputs: [],
				tile: {
					namedSlots: Object.fromEntries(
						NAMED_TILE_SLOTS.map((slot, i) => [slot, columns[i].uuid]),
					) as NonNullable<NonNullable<CaseListConfig["tile"]>["namedSlots"]>,
				},
				calculatedSorts: [drawFirst, !drawFirst].map(
					(draw, priority): CalculatedSort => ({
						uuid: testUuid(`order-${priority}`),
						priority,
						direction: "asc",
						expression: draw
							? { kind: "call", fn: "random", args: [] }
							: term(literal("fixed")),
					}),
				),
			});
			const blueprint = buildDoc({
				appId: APP_ID,
				caseTypes: [PATIENT],
				modules: [
					{
						name: "Visits",
						caseType: PATIENT.name,
						caseListMenuItem: {},
						caseListConfig: config,
						caseSearchConfig: {},
					},
				],
			});
			const moduleUuid = blueprint.moduleOrder[0];
			const wrapper = ({ children }: { children: ReactNode }) => (
				<BlueprintDocProvider
					appId={APP_ID}
					initialDoc={toPersistableDoc(blueprint)}
				>
					{children}
				</BlueprintDocProvider>
			);
			const search = new Map<string, string>();
			const { result } = renderHook(
				() =>
					useCaseListPage({
						appId: APP_ID,
						scopeEpoch: 0,
						moduleUuid,
						previewSessionId: "session",
						previewPersonaUuid: undefined,
						standingSubmission: "first",
						visibility: "list",
						platform: "web-apps",
						orderDraws: usePreviewPlatformRules().orderDraws,
						caseTypeName: PATIENT.name,
						config,
						orderConfig: config,
						orderPlan: useCaseListOrderPlan(moduleUuid, config, "search"),
						placeExclusions: undefined,
						search,
						replacementRevision: 0,
					}),
				{ wrapper },
			);
			expect(result.current.draws).toBe(drawFirst);
		},
	);

	it.each([
		{ action: "Clear", resetPick: true, failure: "invalidWaits" },
		{ action: "Clear", resetPick: false, failure: "invalidWaits" },
		{ action: "type", resetPick: false, failure: "invalidWaits" },
		{ action: "type", resetPick: false, failure: "replayLimits" },
	] as const)(
		"withholds deferred comparisons on Web Apps ($action, reset pick $resetPick, $failure)",
		async ({ action, resetPick, failure }) => {
			const column = testUuid("visit");
			const picked: CaseListSortChoice = {
				picks: [{ column, reversed: false }],
				thenListOrder: false,
			};
			const clearing = action === "Clear";
			const peers = clearing ? { sortPeers: { [column]: "one-group" } } : {};
			const first = { ...CASE_ROW, case_name: "East 01" };
			const second = { ...CASE_ROW, case_id: "second", case_name: "East 02" };
			let release: ((value: LoadCasesResult) => void) | undefined;
			vi.mocked(loadCasesAction)
				.mockResolvedValueOnce({
					kind: "rows",
					rows: [
						{ ...first, [failure]: [column], ...peers },
						{ ...second, ...peers },
					],
					constraintSource: "worker-search",
				})
				.mockImplementationOnce(() =>
					ownedActionPromise((resolve) => {
						release = resolve;
					}),
				);
			const { result, rerender } = renderHook(
				({ edited }) =>
					useCases({
						appId: APP_ID,
						caseType: PATIENT.name,
						search: true,
						filterBeforeSort: edited ? !clearing : clearing,
						sortChoice: resetPick && !edited ? picked : LIST_ORDER,
						filterRedraw: edited && !resetPick ? 1 : 0,
					}),
				{ wrapper: Doc, initialProps: { edited: false } },
			);
			await waitFor(() => expect(result.current.state.kind).toBe("rows"));
			rerender({ edited: true });
			// Clearing reveals the second case. Typing may reach the failed
			// field directly. Neither can use the previous draw's failure.
			expect(result.current.state.kind).toBe("loading");
			expect(result.current.waitingForOrder).toBe(true);
			await act(async () =>
				release?.({
					kind: "rows",
					rows: [first, second],
					constraintSource: "worker-search",
				}),
			);
			expect(result.current.waitingForOrder).toBe(false);
			expect(result.current.state).toMatchObject({
				kind: "rows",
				rows: [first, second],
			});
		},
	);

	it("keeps reload dependencies fixed-length when pagination appears", async () => {
		vi.mocked(loadCasesAction).mockResolvedValue({
			kind: "empty",
			constraintSource: "unconstrained",
		});
		const consoleError = vi.spyOn(console, "error");
		let page: { offset: number; limit: number } | undefined;
		try {
			const hook = renderHook(
				() => useCases({ appId: APP_ID, caseType: PATIENT.name, page }),
				{ wrapper: Doc },
			);
			await waitFor(() => expect(hook.result.current.state.kind).toBe("empty"));

			page = { offset: 0, limit: 50 };
			hook.rerender();
			await waitFor(() => expect(hook.result.current.state.kind).toBe("empty"));

			expect(
				consoleError.mock.calls.some((call) =>
					call.some(
						(value) =>
							typeof value === "string" &&
							value.includes("changed size between renders"),
					),
				),
			).toBe(false);
		} finally {
			consoleError.mockRestore();
		}
	});

	it("keeps the reload effect fixed-length when Results rules hydrate after mount", async () => {
		vi.mocked(loadCasesAction).mockResolvedValue({
			kind: "empty",
			constraintSource: "unconstrained",
		});
		const consoleError = vi.spyOn(console, "error");
		let blueprint: BlueprintDoc | undefined;
		let moduleUuid: string | undefined;
		let caseListConfig: CaseListConfig | undefined;
		let excludedOwnerIdsExpression: ReturnType<typeof term> | undefined;
		let caseTypes: readonly CaseType[] | undefined;
		try {
			const hook = renderHook(
				() =>
					useCases({
						appId: APP_ID,
						caseType: PATIENT.name,
						blueprint,
						moduleUuid,
						caseListConfig,
						excludedOwnerIdsExpression,
						caseTypes,
					}),
				{ wrapper: Doc },
			);
			await waitFor(() => expect(loadCasesAction).toHaveBeenCalledTimes(1));

			caseListConfig = resolveCaseListConfig({
				columns: [],
				searchInputs: [],
				filter: matchAll(),
			});
			excludedOwnerIdsExpression = term(literal("owner-a"));
			caseTypes = [PATIENT];
			blueprint = buildDoc({
				appId: APP_ID,
				caseTypes: [...caseTypes],
				modules: [
					{
						name: "Patients",
						caseType: PATIENT.name,
						caseListConfig,
						caseSearchConfig: { excludedOwnerIds: excludedOwnerIdsExpression },
					},
				],
			});
			moduleUuid = blueprint.moduleOrder[0];
			hook.rerender();

			await waitFor(() => expect(loadCasesAction).toHaveBeenCalledTimes(2));
			expect(loadCasesAction).toHaveBeenLastCalledWith(
				expect.objectContaining({
					blueprint,
					moduleUuid,
					caseListConfig,
					excludedOwnerIdsExpression,
					caseTypes,
				}),
			);
			expect(
				consoleError.mock.calls.some((call) =>
					call.some(
						(value) =>
							typeof value === "string" &&
							value.includes("changed size between renders"),
					),
				),
			).toBe(false);
		} finally {
			consoleError.mockRestore();
		}
	});

	it("does not reload for a fresh page object with unchanged primitive values", async () => {
		vi.mocked(loadCasesAction).mockResolvedValue({
			kind: "empty",
			constraintSource: "unconstrained",
		});
		const hook = renderHook(
			() =>
				useCases({
					appId: APP_ID,
					caseType: PATIENT.name,
					page: { offset: 0, limit: 50 },
				}),
			{ wrapper: Doc },
		);

		await waitFor(() => expect(hook.result.current.state.kind).toBe("empty"));
		expect(loadCasesAction).toHaveBeenCalledTimes(1);
		hook.rerender();
		expect(loadCasesAction).toHaveBeenCalledTimes(1);
	});

	it("hides rows synchronously when the app or case type changes", async () => {
		let resolveNext:
			| ((value: { kind: "empty"; constraintSource: "unconstrained" }) => void)
			| undefined;
		vi.mocked(loadCasesAction)
			.mockResolvedValueOnce({
				kind: "rows",
				rows: [CASE_ROW],
				constraintSource: "unconstrained",
			})
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					resolveNext = resolve;
				}),
			);
		let identity = { appId: APP_ID, caseType: PATIENT.name };
		const hook = renderHook(() => useCases(identity), { wrapper: Doc });

		await waitFor(() => expect(hook.result.current.state.kind).toBe("rows"));
		identity = { appId: "other-app", caseType: "visit" };
		hook.rerender();

		expect(hook.result.current.state).toEqual({ kind: "loading" });
		expect(hook.result.current.queryConstraintSource).toBe("unconstrained");

		await act(async () =>
			resolveNext?.({ kind: "empty", constraintSource: "unconstrained" }),
		);
		await waitFor(() => expect(hook.result.current.state.kind).toBe("empty"));
	});

	it("does not carry rows between modules that share a case type", async () => {
		let resolveNext:
			| ((value: { kind: "empty"; constraintSource: "authored-rules" }) => void)
			| undefined;
		vi.mocked(loadCasesAction)
			.mockResolvedValueOnce({
				kind: "rows",
				rows: [CASE_ROW],
				constraintSource: "unconstrained",
			})
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					resolveNext = resolve;
				}),
			);
		let requestScopeKey = "module-a";
		const hook = renderHook(
			() =>
				useCases({
					appId: APP_ID,
					caseType: PATIENT.name,
					requestScopeKey,
				}),
			{ wrapper: Doc },
		);

		await waitFor(() => expect(hook.result.current.state.kind).toBe("rows"));
		requestScopeKey = "module-b";
		hook.rerender();
		expect(hook.result.current.state).toEqual({ kind: "loading" });

		await act(async () =>
			resolveNext?.({ kind: "empty", constraintSource: "authored-rules" }),
		);
		await waitFor(() => expect(hook.result.current.state.kind).toBe("empty"));
	});

	it("hides deleted rows synchronously after a population replacement", async () => {
		let resolveNext:
			| ((value: { kind: "empty"; constraintSource: "unconstrained" }) => void)
			| undefined;
		vi.mocked(loadCasesAction)
			.mockResolvedValueOnce({
				kind: "rows",
				rows: [CASE_ROW],
				constraintSource: "unconstrained",
			})
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					resolveNext = resolve;
				}),
			);
		const hook = renderHook(
			() =>
				useCases({
					appId: APP_ID,
					caseType: PATIENT.name,
					requestScopeKey: "module-a",
				}),
			{ wrapper: Doc },
		);

		await waitFor(() => expect(hook.result.current.state.kind).toBe("rows"));
		act(() => invalidateCaseData(APP_ID, PATIENT.name, "replacement"));
		expect(hook.result.current.state).toEqual({ kind: "loading" });

		await act(async () =>
			resolveNext?.({ kind: "empty", constraintSource: "unconstrained" }),
		);
		await waitFor(() => expect(hook.result.current.state.kind).toBe("empty"));
	});
});

describe("useCaseCount request identity", () => {
	it("does not dedupe stalled calls across remounted reconciler runtimes at epoch zero", async () => {
		const resolvers: Array<(value: { kind: "count"; count: number }) => void> =
			[];
		vi.mocked(loadCaseCountAction).mockImplementation(() =>
			ownedActionPromise((resolve) => {
				resolvers.push(resolve);
			}),
		);
		const wrapperFor = (projectScopeId: string) => {
			const session = createBuilderSessionStore({ appId: APP_ID });
			return ({ children }: { children: ReactNode }) => (
				<BuilderSessionContext value={session}>
					<ReconcilerContext value={scopeContext(projectScopeId)}>
						<Doc>{children}</Doc>
					</ReconcilerContext>
				</BuilderSessionContext>
			);
		};

		const source = renderHook(
			() => useCaseCount({ appId: APP_ID, caseType: PATIENT.name }),
			{ wrapper: wrapperFor("source-runtime") },
		);
		await waitFor(() => expect(loadCaseCountAction).toHaveBeenCalledTimes(1));
		const destination = renderHook(
			() => useCaseCount({ appId: APP_ID, caseType: PATIENT.name }),
			{ wrapper: wrapperFor("destination-runtime") },
		);
		await waitFor(() => expect(loadCaseCountAction).toHaveBeenCalledTimes(2));

		await act(async () => {
			resolvers[0]?.({ kind: "count", count: 1 });
			resolvers[1]?.({ kind: "count", count: 2 });
		});
		await waitFor(() =>
			expect(destination.result.current.state).toEqual({
				kind: "count",
				count: 2,
			}),
		);
		expect(source.result.current.state).toEqual({ kind: "count", count: 1 });
	});

	it("hides the prior count synchronously when the case type changes", async () => {
		let resolveNext:
			| ((value: { kind: "count"; count: number }) => void)
			| undefined;
		vi.mocked(loadCaseCountAction)
			.mockResolvedValueOnce({ kind: "count", count: 30 })
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					resolveNext = resolve;
				}),
			);
		let caseType = PATIENT.name;
		const hook = renderHook(() => useCaseCount({ appId: APP_ID, caseType }), {
			wrapper: Doc,
		});

		await waitFor(() =>
			expect(hook.result.current.state).toEqual({ kind: "count", count: 30 }),
		);
		caseType = "visit";
		hook.rerender();

		expect(hook.result.current.state).toEqual({ kind: "loading" });

		await act(async () => resolveNext?.({ kind: "count", count: 2 }));
		await waitFor(() =>
			expect(hook.result.current.state).toEqual({ kind: "count", count: 2 }),
		);
	});

	it("refetches and forwards the exact selected-parent population", async () => {
		vi.mocked(loadCaseCountAction).mockResolvedValue({
			kind: "count",
			count: 0,
		});
		let parentCase = {
			caseType: "household",
			caseIds: ["household-a", "household-b"],
		};
		const hook = renderHook(
			() => useCaseCount({ appId: APP_ID, caseType: "visit", parentCase }),
			{ wrapper: Doc },
		);

		await waitFor(() => expect(loadCaseCountAction).toHaveBeenCalledTimes(1));
		expect(loadCaseCountAction).toHaveBeenLastCalledWith({
			appId: APP_ID,
			caseType: "visit",
			includeHeld: false,
			parentCase: {
				caseType: "household",
				caseIds: ["household-a", "household-b"],
			},
		});

		parentCase = {
			caseType: "household",
			caseIds: ["household-b", "household-a"],
		};
		hook.rerender();
		await waitFor(() => expect(loadCaseCountAction).toHaveBeenCalledTimes(2));
		expect(loadCaseCountAction).toHaveBeenLastCalledWith({
			appId: APP_ID,
			caseType: "visit",
			includeHeld: false,
			parentCase: {
				caseType: "household",
				caseIds: ["household-b", "household-a"],
			},
		});
	});
});

describe("case-data invalidation", () => {
	it("refetches a pinned tile as Details or a line even without a Search receipt", async () => {
		vi.mocked(loadCaseDataAction).mockResolvedValue({
			kind: "row",
			row: CASE_ROW,
			ancestors: [],
		});
		const store = createBuilderSessionStore({ appId: APP_ID });
		const wrapper = ({ children }: { children: ReactNode }) => (
			<BuilderSessionContext value={store}>
				<Doc>{children}</Doc>
			</BuilderSessionContext>
		);
		let pinned: "tile" | "line" | undefined = "tile";
		const selected = renderHook(
			() =>
				useCaseData({
					appId: APP_ID,
					caseType: PATIENT.name,
					caseId: CASE_ROW.case_id,
					ancestorDepth: 0,
					deviceScoped: true,
					pinned,
				}),
			{ wrapper },
		);
		await waitFor(() => expect(selected.result.current.state.kind).toBe("row"));
		for (const mode of [undefined, "line"] as const) {
			pinned = mode;
			selected.rerender();
			expect(selected.result.current.state.kind).toBe("loading");
			await waitFor(() =>
				expect(selected.result.current.state.kind).toBe("row"),
			);
		}
		expect(
			vi.mocked(loadCaseDataAction).mock.calls.map((args) => args[22]),
		).toEqual(["tile", undefined, "line"]);
	});

	it("masks and refetches the selected row when Preview switches persona", async () => {
		let resolvePersona: ((value: { kind: "missing" }) => void) | undefined;
		vi.mocked(loadCaseDataAction)
			.mockResolvedValueOnce({ kind: "missing" })
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					resolvePersona = resolve;
				}),
			);
		const store = createBuilderSessionStore({ appId: APP_ID });
		const wrapper = ({ children }: { children: ReactNode }) => (
			<BuilderSessionContext value={store}>
				<Doc>{children}</Doc>
			</BuilderSessionContext>
		);
		const selected = renderHook(
			() =>
				useCaseData({
					appId: APP_ID,
					caseType: PATIENT.name,
					caseId: "case-1",
					ancestorDepth: 0,
				}),
			{ wrapper },
		);
		await waitFor(() =>
			expect(selected.result.current.state).toEqual({ kind: "missing" }),
		);

		act(() => store.getState().setPreviewPersonaUuid("persona-asha"));
		expect(selected.result.current.state).toEqual({ kind: "loading" });
		await waitFor(() => expect(loadCaseDataAction).toHaveBeenCalledTimes(2));
		// By position, not `at(-1)`: the persona is the ninth argument and the
		// action keeps growing trailing optional ones, so "last" drifts onto
		// whatever was appended most recently.
		expect(vi.mocked(loadCaseDataAction).mock.calls[1]?.[8]).toBe(
			"persona-asha",
		);

		await act(async () => resolvePersona?.({ kind: "missing" }));
		await waitFor(() =>
			expect(selected.result.current.state).toEqual({ kind: "missing" }),
		);
	});

	it("hides the prior selected row synchronously when its revision changes", async () => {
		let resolveReload: ((value: { kind: "missing" }) => void) | undefined;
		vi.mocked(loadCaseDataAction)
			.mockResolvedValueOnce({
				kind: "row",
				row: {
					case_id: "case-1",
					app_id: APP_ID,
					case_type: PATIENT.name,
					owner_id: "owner-1",
					status: "open",
					opened_on: null,
					modified_on: null,
					closed_on: null,
					case_name: "Alice",
					external_id: null,
					parent_case_id: null,
					properties: {},
					calculated: {},
				},
				ancestors: [],
			})
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					resolveReload = resolve;
				}),
			);
		const selected = renderHook(
			() =>
				useCaseData({
					appId: APP_ID,
					caseType: PATIENT.name,
					caseId: "case-1",
					ancestorDepth: 0,
				}),
			{ wrapper: Doc },
		);

		await waitFor(() => expect(selected.result.current.state.kind).toBe("row"));
		act(() => invalidateCaseData(APP_ID, PATIENT.name));
		/* The invalidation render returns `loading` before the refetch effect
		 * settles, never the row from the prior revision. */
		expect(selected.result.current.state).toEqual({ kind: "loading" });

		await act(async () => resolveReload?.({ kind: "missing" }));
		await waitFor(() =>
			expect(selected.result.current.state).toEqual({ kind: "missing" }),
		);
	});

	it("reloads the unfiltered count, list rows, and selected case after a write", async () => {
		vi.mocked(loadCaseCountAction).mockResolvedValue({
			kind: "count",
			count: 4,
		});
		vi.mocked(loadCasesAction).mockResolvedValue({
			constraintSource: "unconstrained",
			kind: "empty",
		});
		vi.mocked(loadCaseDataAction).mockResolvedValue({ kind: "missing" });

		const countHook = renderHook(
			() => useCaseCount({ appId: APP_ID, caseType: PATIENT.name }),
			{ wrapper: Doc },
		);
		const casesHook = renderHook(
			() => useCases({ appId: APP_ID, caseType: PATIENT.name }),
			{ wrapper: Doc },
		);
		const caseHook = renderHook(
			() =>
				useCaseData({
					appId: APP_ID,
					caseType: PATIENT.name,
					caseId: "case-1",
					ancestorDepth: 0,
				}),
			{ wrapper: Doc },
		);

		await waitFor(() => {
			expect(countHook.result.current.state).toEqual({
				kind: "count",
				count: 4,
			});
			expect(casesHook.result.current.state).toEqual({
				constraintSource: "unconstrained",
				kind: "empty",
			});
			expect(caseHook.result.current.state).toEqual({ kind: "missing" });
		});
		expect(loadCaseCountAction).toHaveBeenCalledTimes(1);
		expect(loadCasesAction).toHaveBeenCalledTimes(1);
		expect(loadCaseDataAction).toHaveBeenCalledTimes(1);

		act(() => invalidateCaseData(APP_ID, PATIENT.name));

		await waitFor(() => {
			expect(loadCaseCountAction).toHaveBeenCalledTimes(2);
			expect(loadCasesAction).toHaveBeenCalledTimes(2);
			expect(loadCaseDataAction).toHaveBeenCalledTimes(2);
		});
	});

	it("keeps invalidation scoped to the written case type", async () => {
		vi.mocked(loadCaseCountAction).mockResolvedValue({
			kind: "count",
			count: 2,
		});
		renderHook(() => useCaseCount({ appId: APP_ID, caseType: "visit" }), {
			wrapper: Doc,
		});
		await waitFor(() => expect(loadCaseCountAction).toHaveBeenCalledTimes(1));

		act(() => invalidateCaseData(APP_ID, PATIENT.name));

		expect(loadCaseCountAction).toHaveBeenCalledTimes(1);
	});
});

// Optional identifiers keep resource hooks idle without sending a request.

describe("case resource completion and invalidation ownership", () => {
	it("shares simultaneous same-scope count reads and refetches after settlement", async () => {
		let finish: ((value: { kind: "count"; count: number }) => void) | undefined;
		vi.mocked(loadCaseCountAction)
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					finish = resolve;
				}),
			)
			.mockResolvedValueOnce({ kind: "count", count: 8 });
		const first = renderHook(
			() => useCaseCount({ appId: APP_ID, caseType: PATIENT.name }),
			{ wrapper: Doc },
		);
		const second = renderHook(
			() => useCaseCount({ appId: APP_ID, caseType: PATIENT.name }),
			{ wrapper: Doc },
		);
		expect(loadCaseCountAction).toHaveBeenCalledTimes(1);
		await act(async () => {
			finish?.({ kind: "count", count: 7 });
		});
		expect(first.result.current.state).toEqual({ kind: "count", count: 7 });
		expect(second.result.current.state).toEqual({ kind: "count", count: 7 });
		await act(async () => {
			await second.result.current.reload();
		});
		expect(loadCaseCountAction).toHaveBeenCalledTimes(2);
		expect(second.result.current.state).toEqual({ kind: "count", count: 8 });
	});
	it("keeps same-query rows until an awaited reload settles", async () => {
		let finish: ((value: LoadCasesResult) => void) | undefined;
		vi.mocked(loadCasesAction)
			.mockResolvedValueOnce({
				kind: "rows",
				rows: [CASE_ROW],
				constraintSource: "unconstrained",
			})
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					finish = resolve;
				}),
			);
		const h = renderHook(
			() => useCases({ appId: APP_ID, caseType: PATIENT.name }),
			{ wrapper: Doc },
		);
		await waitFor(() => expect(h.result.current.state.kind).toBe("rows"));
		let pending: Promise<void> | undefined;
		let settled = false;
		act(() => {
			pending = h.result.current.reload().then(() => {
				settled = true;
			});
		});
		expect(h.result.current.state).toMatchObject({
			kind: "rows",
			rows: [CASE_ROW],
		});
		expect(h.result.current.fetching).toBe(true);
		expect(settled).toBe(false);
		await act(async () => {
			finish?.({ kind: "empty", constraintSource: "unconstrained" });
			await pending;
		});
		expect(settled).toBe(true);
		expect(h.result.current.fetching).toBe(false);
		expect(h.result.current.state.kind).toBe("empty");
	});
	it("keeps settled rows on screen while a new claim re-reads the list", async () => {
		let finish: ((value: LoadCasesResult) => void) | undefined;
		vi.mocked(loadCasesAction)
			.mockResolvedValueOnce({
				kind: "rows",
				rows: [CASE_ROW],
				constraintSource: "unconstrained",
			})
			.mockImplementationOnce(() =>
				ownedActionPromise((resolve) => {
					finish = resolve;
				}),
			);
		const store = createBuilderSessionStore({ appId: APP_ID });
		const wrapper = ({ children }: { children: ReactNode }) => (
			<BuilderSessionContext value={store}>
				<Doc>{children}</Doc>
			</BuilderSessionContext>
		);
		const h = renderHook(
			() => useCases({ appId: APP_ID, caseType: PATIENT.name, search: true }),
			{ wrapper },
		);
		await waitFor(() => expect(h.result.current.state.kind).toBe("rows"));

		/* A claim that created a row invalidates every case type of the app
		 * (`useClaimSearchedCases`). */
		act(() => invalidateCaseData(APP_ID, PATIENT.name));
		expect(h.result.current.state).toMatchObject({
			kind: "rows",
			rows: [CASE_ROW],
		});
		await waitFor(() => expect(loadCasesAction).toHaveBeenCalledTimes(2));
		expect(h.result.current.state.kind).toBe("rows");
		expect(h.result.current.fetching).toBe(true);

		await act(async () =>
			finish?.({
				kind: "rows",
				rows: [{ ...CASE_ROW, case_id: "claimed-case" }],
				constraintSource: "unconstrained",
			}),
		);
		await waitFor(() => expect(h.result.current.fetching).toBe(false));
		expect(h.result.current.state).toMatchObject({
			kind: "rows",
			rows: [{ case_id: "claimed-case" }],
		});
	});

	it("does not announce source-scope replacement after access refresh", async () => {
		const session = createBuilderSessionStore({
			appId: APP_ID,
			projectId: "source",
			role: "editor",
			canEdit: true,
		});
		const wrapper = ({ children }: { children: ReactNode }) => (
			<BuilderSessionContext value={session}>
				<Doc>{children}</Doc>
			</BuilderSessionContext>
		);
		const h = renderHook(
			() => ({
				reset: useResetSampleCases({ appId: APP_ID, caseType: PATIENT }),
				revision: useCaseDataReplacementRevision(APP_ID, PATIENT.name),
			}),
			{ wrapper },
		);
		const before = h.result.current.revision;
		const gate = Promise.withResolvers<{ kind: "ok"; inserted: number }>();
		vi.mocked(resetSampleCasesAction).mockReturnValue(gate.promise);
		let pending: ReturnType<typeof h.result.current.reset> | undefined;
		try {
			act(() => {
				pending = h.result.current.reset();
				session.getState().beginAccessRefresh();
			});
			await act(async () => {
				gate.resolve({ kind: "ok", inserted: 2 });
				await pending;
			});
			expect(h.result.current.revision).toBe(before);
		} finally {
			await act(async () => {
				gate.resolve({ kind: "ok", inserted: 2 });
				await pending;
			});
		}
	});
});
