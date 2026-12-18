// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildMenuHeldCaseBlueprint,
	MENU_HELD_CASE_SEED,
} from "@/e2e/lib/menuHeldCaseSeed";
import {
	buildSearchStandingBlueprint,
	SEARCH_STANDING_SEED,
} from "@/e2e/lib/searchStandingSeed";
import { BlueprintDocContext } from "@/lib/doc/provider";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { Uuid } from "@/lib/doc/types";
import { pushBuilderHistory } from "@/lib/routing/useClientPath";
import { usePreviewCaseTarget } from "@/lib/session/hooks";
import { actionSearch, manualSearch } from "@/lib/session/previewSearchState";
import { BuilderSessionContext } from "@/lib/session/provider";
import { createBuilderSessionStore } from "@/lib/session/store";
import type { PreviewSearchState } from "@/lib/session/types";
import { assertAdmittedPreviewDoc } from "../../__tests__/fixtures/admittedDoc";
import type { FormOpeningState } from "../../engine/formOpeningSnapshot";
import { openingEntryChoices } from "../../engine/previousTask";
import { formSearchStep } from "../../searchStanding";
import { usePreviewSearchArrival } from "../usePreviewSearchArrival";
import { usePreviewSelectionsArrival } from "../usePreviewSelectionsArrival";
import {
	usePreviewStandingSearchState,
	useSetPreviewStandingSearchState,
} from "../usePreviewStandingSearch";

const { searching, finding, searched, other, prompt } = SEARCH_STANDING_SEED;
const answers = { [prompt.name]: searched.answer };
const changed = { [prompt.name]: other.answer };
const completed = {
	kind: "completed",
	submission: testUuid("patient-search"),
	attempt: 1,
	answers,
	matchCount: 1,
	resultReceipt: "first-list",
} as const;

function listWithMenu(moduleUuid: Uuid, search?: PreviewSearchState) {
	const doc = createBlueprintDocStore();
	doc
		.getState()
		.load(assertAdmittedPreviewDoc(buildSearchStandingBlueprint("app")));
	const session = createBuilderSessionStore({ appId: "app" });
	session.getState().setPreviewPlatform("web-apps");
	session.getState().setPreviewing(true);
	const run = session.getState().previewSessionId;
	const loc = { kind: "cases", moduleUuid } as const;
	const address = `/build/app/${moduleUuid}/results`;
	pushBuilderHistory(address);
	const { result } = renderHook(
		() => {
			usePreviewSearchArrival("preview", loc, moduleUuid);
			return {
				search: usePreviewStandingSearchState(moduleUuid),
				setSearch: useSetPreviewStandingSearchState(),
			};
		},
		{
			wrapper: ({ children }: { children: ReactNode }) => (
				<BlueprintDocContext value={doc}>
					<BuilderSessionContext value={session}>
						{children}
					</BuilderSessionContext>
				</BlueprintDocContext>
			),
		},
	);
	if (search) act(() => result.current.setSearch(moduleUuid, search));
	return {
		result,
		edit: (next: Record<string, string>) =>
			act(() => session.getState().setPreviewSearchInputs(moduleUuid, next)),
		// Choosing a case leaves the very same location and Search record
		// on two entries. Only the menu holds the selected case.
		choose: () =>
			act(() =>
				pushBuilderHistory(address, false, {
					session: run,
					menu: { moduleUuid, cases: [{ caseId: "first" }] },
				}),
			),
	};
}

it.each(["debounced", "interrupted", "cleared"])(
	"Web Apps counts the %s answers on Back from a form menu at the list address",
	(timing) => {
		const { result, edit, choose } = listWithMenu(
			searching.moduleUuid,
			completed,
		);
		const latest: Record<string, string> = timing === "cleared" ? {} : changed;
		if (timing === "debounced") edit(latest);
		expect(result.current.search).toEqual(completed);
		choose();
		if (timing === "debounced") {
			// A form can read the replay but keeps the original selection.
			expect(result.current.search).toMatchObject({
				kind: "completed",
				answers: latest,
				rerunPastList: true,
				previousResultReceipt: completed.resultReceipt,
				listed: { answers },
			});
		} else {
			// The pane's cleanup publishes its interrupted edit once covered.
			edit(latest);
			expect(result.current.search).toEqual(completed);
		}
		act(() => window.history.back());
		expect(result.current.search).toEqual({
			kind: "running",
			submission: completed.submission,
			attempt: completed.attempt,
			answers: latest,
		});
	},
);

it("a Search action waits for Back to take the new answers", () => {
	const action = actionSearch(answers, testUuid("find-patient"));
	const { result, edit, choose } = listWithMenu(finding.moduleUuid, action);
	edit(changed);
	choose();
	expect(result.current.search).toEqual(action);
	act(() => window.history.back());
	expect(result.current.search).toEqual({ ...action, answers: changed });
});

it.each([
	{ scenario: "unchanged", search: completed, next: { ...answers } },
	{
		scenario: "default",
		search: { ...completed, automatic: true },
		next: changed,
	},
	{
		scenario: "Search again",
		search: manualSearch(testUuid("search-again")),
		next: changed,
	},
	{ scenario: "no submission", search: undefined, next: changed },
] as const)(
	"Back leaves the Search alone with $scenario",
	({ search, next }) => {
		const { result, edit, choose } = listWithMenu(searching.moduleUuid, search);
		choose();
		edit(next);
		act(() => window.history.back());
		expect(result.current.search).toEqual(search);
	},
);

it("Android Back on a form's own address returns its picker and Search only within that opening", () => {
	const { formUuid, moduleUuid, listUuid } =
		MENU_HELD_CASE_SEED.pregnancySearch;
	const loc = { kind: "form", formUuid, moduleUuid } as const;
	const doc = createBlueprintDocStore();
	doc
		.getState()
		.load(assertAdmittedPreviewDoc(buildMenuHeldCaseBlueprint("app")));
	const session = createBuilderSessionStore({
		appId: "app",
		projectId: "project",
		role: "editor",
		canEdit: true,
	});
	session.getState().setPreviewing(true);
	session.getState().setPreviewPlatform("android");
	const run = session.getState().previewSessionId;
	const address = `/build/app/${formUuid}`;
	const entry = testUuid("review-entry");
	const selection = testUuid("review-pregnancy");
	const patient = { selection: testUuid("review-patient"), caseId: "patient" };
	// The opening service supplies a checkpoint after each manual choice.
	// Both have one form address and distinct evidence for the same entry.
	const show = (entryId: string, complete: boolean) => {
		const opening: FormOpeningState = {
			entry: entryId,
			blueprintDigest: "a".repeat(64),
			binding: {
				module: moduleUuid,
				run,
				evidence: {
					version: 1,
					content: entryId,
					signature: (complete ? "b" : "c").repeat(64),
				},
			},
			projection: {
				cases: { rows: [], indices: [] },
				lookup: { projectRevision: "1", definitions: [], rowsByTable: {} },
				choices: complete
					? [patient, { selection, caseId: "pregnancy" }]
					: [patient],
				primaryCaseIds: complete ? ["pregnancy"] : [],
				sessionData: {},
				datums: {},
				resolvedEntries: {},
				complete,
			},
			next: complete
				? undefined
				: {
						moduleUuid: listUuid,
						selectionUuid: selection,
						name: "Pregnancy",
						chosenCaseIds: { [patient.selection]: patient.caseId },
						confirms: true,
						autoSelectSingle: false,
					},
		};
		pushBuilderHistory(address);
		session.getState().setPreviewCaseTarget({
			formUuid,
			opening,
			entryChoices: openingEntryChoices(opening.projection),
		});
	};
	show(entry, false);
	function Wrapper({ children }: { children: ReactNode }) {
		return (
			<BlueprintDocContext value={doc}>
				<BuilderSessionContext value={session}>
					{children}
				</BuilderSessionContext>
			</BlueprintDocContext>
		);
	}
	const { result } = renderHook(
		() => {
			usePreviewSelectionsArrival("preview", loc);
			usePreviewSearchArrival("preview", loc, undefined);
			const opening = usePreviewCaseTarget()?.opening;
			const step = opening?.next
				? formSearchStep(opening.entry, opening.next.selectionUuid)
				: undefined;
			return {
				opening,
				search: usePreviewStandingSearchState(listUuid, step),
				setSearch: useSetPreviewStandingSearchState(step),
			};
		},
		{ wrapper: Wrapper },
	);
	const search = {
		kind: "action",
		submission: testUuid("find-pregnancy"),
		answers: { pregnancy_name: "Second pregnancy" },
	} as const;
	act(() => result.current.setSearch(listUuid, search));
	expect(result.current.search).toMatchObject(search);
	act(() => show(entry, true));
	expect(result.current.search).toBeUndefined();
	act(() => window.history.back());
	expect(result.current.opening?.next?.selectionUuid).toBe(selection);
	expect(result.current.search).toMatchObject(search);
	act(() => window.history.forward());
	expect(result.current.opening?.projection.complete).toBe(true);
	expect(result.current.search).toBeUndefined();
	const restarted = testUuid("other-entry");
	act(() => show(restarted, false));
	act(() => window.history.back());
	expect(result.current.opening?.entry).toBe(restarted);
	expect(result.current.search).toBeUndefined();
});
