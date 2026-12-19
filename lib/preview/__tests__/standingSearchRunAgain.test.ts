// What the session does with a standing Search once the builder holds an
// edited app (`standingSearchRunAgain.ts`, `previewSearchState.ts`), as
// state: which searches run again and with what, how a form's opening and
// read wait on that run, what the run's result leaves the search with, and
// what is left for Search again. `StandingSearchKeeper.tsx`, the form's
// opening (`FormEntryScreen.tsx`) and its search read
// (`hooks/useSearchResultsSnapshot.ts`) act on exactly these.

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	admitNoMatchesDoc,
	HOST_MODULE,
	noMatchesDoc,
	REGISTER_FORM,
} from "@/lib/commcare/__tests__/noMatchesWireFixture";
import {
	type BlueprintDoc,
	type Expression,
	NEW_APP_SETTINGS,
	type SearchInputDef,
	simpleSearchInputDef,
} from "@/lib/domain";
import { eq, prop, sessionUser } from "@/lib/domain/expression";
import { count, input, term } from "@/lib/domain/expression/builders";
import {
	actionSearch,
	beginSearch,
	noMatchesActionAvailable,
	searchRanAgain,
	searchRunAgainRefused,
	searchRunPastItsList,
	settleSearch,
} from "@/lib/session/previewSearchState";
import type { PreviewSearchState } from "@/lib/session/types";
import { caseListRegistrationAdmission } from "../caseListRegistration";
import { blueprintRevisionDigest } from "../engine/caseDataBindingClient";
import {
	SEARCH_RAN_ON_EARLIER_APP,
	STANDING_SEARCH_CHANGED,
} from "../engine/formOpeningMessages";
import type { PreviewSearchSessionValues } from "../engine/identity";
import { searchDeviceValuesSource } from "../engine/searchCsqlRuntime";
import { searchOutcomeFromLoad } from "../engine/searchPhase";
import {
	chooseSearchResultDetail,
	pinnedTileSearchReading,
} from "../pinnedCaseTile";
import { previewPlatformRules } from "../platform";
import {
	previewSearchRoute,
	standingSearchesToRunAgain,
	standingSearchResponseStatus,
	withSearchDocumentDigests,
} from "../standingSearchRunAgain";
import { searchResultsDocument, workerListDocument } from "../workerModule";

type Completed = Extract<PreviewSearchState, { kind: "completed" }>;

const value = { segments: { '0:["right"]': "North" }, choices: {} };

/** The worker the device values were worked out for. */
const worker: PreviewSearchSessionValues = {
	context: {},
	user: { clinic: "North" },
	userPropertySlugs: {},
};

/** The app before the edit. */
const before = noMatchesDoc();

/** The values the device worked out for the app before the edit. */
const recorded = {
	value,
	source: searchDeviceValuesSource(before, HOST_MODULE, worker),
};

/** The worker searched "Maya" on the app before the edit and found nothing. */
const empty: Completed = {
	kind: "completed",
	attempt: 1,
	submission: "maya",
	answers: { patient_name: "Maya" },
	matchCount: 0,
	resultReceipt: "before",
	resultDocument: "doc-before",
	deviceValues: recorded,
};

function asCompleted(state: PreviewSearchState | undefined): Completed {
	if (state?.kind !== "completed") throw new Error("A completed search.");
	return state;
}

describe("a Search keeps the document its response ran on", () => {
	it("pins the page the worker chose without replacing the form's Search response", () => {
		const menu = before.modules[HOST_MODULE];
		const first: Completed = {
			...empty,
			matchCount: 51,
			resultDetailReceipt: "first-page",
		};
		const choice = chooseSearchResultDetail(first, "second-page");
		if (!choice) throw new Error("Expected a signed selection.");
		expect(choice.search).toEqual({
			...first,
			resultDetailReceipt: "second-page",
		});
		expect(choice.opening).toEqual({
			receipt: "second-page",
			submission: first.submission,
		});
		expect(pinnedTileSearchReading(menu, choice.search)?.detailOpening).toEqual(
			choice.opening,
		);
		// Sorting back to the first page offers a new set of rows.
		const sorted = chooseSearchResultDetail(choice.search, "sorted-page");
		expect(
			pinnedTileSearchReading(menu, sorted?.search)?.detailOpening,
		).toEqual({ receipt: "sorted-page", submission: first.submission });
		expect(chooseSearchResultDetail(first, undefined)).toBeUndefined();
	});

	it("opens standalone Search Details without changing the action or pinning its page", () => {
		const action = actionSearch({ patient_name: "Maya" }, "standalone");
		const choice = chooseSearchResultDetail(action, "page");
		expect(choice?.opening).toEqual({
			receipt: "page",
			submission: "standalone",
		});
		expect(choice?.search).toBe(action);
	});

	it("settles with the document the list's response was kept for", () => {
		const running = beginSearch(undefined, { patient_name: "Maya" }, "maya");
		expect(
			settleSearch(running, 1, {
				kind: "completed",
				matchCount: 0,
				resultReceipt: "r",
				resultDocument: "d",
			}),
		).toMatchObject({ resultReceipt: "r", resultDocument: "d" });
		// A document with no response names nothing.
		expect(
			settleSearch(running, 1, {
				kind: "completed",
				matchCount: 0,
				resultDocument: "d",
			}),
		).not.toHaveProperty("resultDocument");
	});

	it("keeps the list's answers, device values and document once history runs past it", () => {
		const prompts = new Set(["patient_name"]);
		const rerun = asCompleted(
			searchRunPastItsList(empty, { patient_name: "Esi" }, prompts),
		);
		expect(rerun).toMatchObject({
			answers: { patient_name: "Esi" },
			previousResultReceipt: "before",
			previousResultDocument: "doc-before",
			listed: { answers: { patient_name: "Maya" }, deviceValues: recorded },
			rerunPastList: true,
		});
		// A later rerun keeps the list that served the choice.
		expect(
			searchRunPastItsList(rerun, { patient_name: "Kofi" }, prompts),
		).toMatchObject({
			answers: { patient_name: "Kofi" },
			previousResultReceipt: "before",
			previousResultDocument: "doc-before",
			listed: { answers: { patient_name: "Maya" } },
		});
	});
});

/* Android keeps the response its step got and never runs it again
 * (`platform.ts::formSearchRerun`): a companion whose arguments read the
 * Search's results (`CaseListScreen`'s `companionResults`, through
 * `useSearchResultsSnapshot`) reads the response kept for the app it ran on,
 * and after an edit is told the Search ran on an earlier app. A load that
 * kept only a Details frame keeps no response, so it is never read as one. */
describe("an Android companion reads the response its Search kept", () => {
	const runsAgain = previewPlatformRules("android").formSearchRerun;
	const settled = (load: Parameters<typeof searchOutcomeFromLoad>[0]) => {
		const outcome = searchOutcomeFromLoad(load);
		if (outcome === undefined) throw new Error("A settled load.");
		return asCompleted(
			settleSearch(
				beginSearch(undefined, { patient_name: "Maya" }, "maya"),
				1,
				outcome,
			),
		);
	};
	const rows = {
		kind: "rows" as const,
		rows: [],
		totalCount: 1,
		constraintSource: "worker-search" as const,
	};

	it("reads it on the app it ran on, and refuses it after an edit", () => {
		expect(runsAgain).toBe(false);
		const kept = settled({
			...rows,
			resultReceipt: "response",
			resultDetailReceipt: "details",
			resultDocument: "doc-before",
		});
		expect(kept).toMatchObject({
			resultReceipt: "response",
			resultDetailReceipt: "details",
			resultDocument: "doc-before",
		});
		expect(standingSearchResponseStatus(kept, "doc-before", runsAgain)).toEqual(
			{ kind: "current" },
		);
		expect(standingSearchResponseStatus(kept, "doc-after", runsAgain)).toEqual({
			kind: "refused",
			message: SEARCH_RAN_ON_EARLIER_APP,
		});
	});

	it("never takes a Details frame for a response", () => {
		const detailOnly = settled({
			...rows,
			resultReceipt: "details",
			resultDetailReceipt: "details",
		});
		expect(detailOnly).not.toHaveProperty("resultReceipt");
		expect(detailOnly).not.toHaveProperty("resultDocument");
		expect(detailOnly.resultDetailReceipt).toBe("details");
		for (const document of ["doc-before", "doc-after"])
			expect(
				standingSearchResponseStatus(detailOnly, document, runsAgain),
			).toEqual({ kind: "current" });
		expect(
			standingSearchesToRunAgain(
				before,
				{ [HOST_MODULE]: detailOnly },
				() => "doc-after",
				worker,
			),
		).toEqual({ run: [], changed: [] });
	});
});

describe("after an edit, the standing Search runs again", () => {
	const doc = before;

	it("is current for the document its response ran on, and runs again for any other", () => {
		expect(standingSearchResponseStatus(empty, "doc-before", true)).toEqual({
			kind: "current",
		});
		expect(standingSearchResponseStatus(empty, "doc-after", true)).toEqual({
			kind: "running-again",
		});
		// The platform keeps the response its step got: the form says the
		// Search ran on an earlier app.
		expect(standingSearchResponseStatus(empty, "doc-after", false)).toEqual({
			kind: "refused",
			message: SEARCH_RAN_ON_EARLIER_APP,
		});
		// A search holding no response, such as a registration's return keyed
		// to its case, has nothing to run again.
		const { resultReceipt: _r, resultDocument: _d, ...keyed } = empty;
		expect(
			standingSearchResponseStatus(
				{ ...keyed, registeredCaseId: "c" },
				"doc-after",
				true,
			),
		).toEqual({ kind: "current" });
		expect(standingSearchResponseStatus(undefined, "doc-after", true)).toEqual({
			kind: "current",
		});
	});

	it("runs a search with its own answers, device values and default-search flag", () => {
		expect(
			standingSearchesToRunAgain(
				doc,
				{ [HOST_MODULE]: { ...empty, automatic: true } },
				() => "doc-after",
				worker,
			),
		).toEqual({
			run: [
				{
					moduleUuid: HOST_MODULE,
					submission: "maya",
					response: "results",
					answers: { patient_name: "Maya" },
					deviceValues: recorded,
					automatic: true,
				},
			],
			changed: [],
		});
		// Nothing runs for the document it ran on.
		expect(
			standingSearchesToRunAgain(
				doc,
				{ [HOST_MODULE]: empty },
				() => "doc-before",
				worker,
			),
		).toEqual({ run: [], changed: [] });
	});

	it("runs the list history ran past with the answers that list ran with", () => {
		const rerun = asCompleted(
			searchRunPastItsList(
				empty,
				{ patient_name: "Esi" },
				new Set(["patient_name"]),
			),
		);
		expect(standingSearchResponseStatus(rerun, "doc-after", true)).toEqual({
			kind: "running-again",
		});
		expect(
			standingSearchesToRunAgain(
				doc,
				{ [HOST_MODULE]: rerun },
				() => "doc-after",
				worker,
			).run,
		).toEqual([
			{
				moduleUuid: HOST_MODULE,
				submission: "maya",
				response: "listed",
				answers: { patient_name: "Maya" },
				deviceValues: recorded,
			},
		]);
	});

	it("keeps only the readings and answer parts of prompts that are still present", () => {
		const rerun = (answers: Completed["answers"]) =>
			standingSearchesToRunAgain(
				doc,
				{ [HOST_MODULE]: { ...empty, answers } },
				() => "doc-after",
				worker,
			);
		const observed = '[{"name":"now","value":1789257600000}]';
		const answers = {
			patient_name: "Maya",
			"=observed:patient_name": observed,
		};
		expect(rerun(answers)).toMatchObject({ run: [{ answers }], changed: [] });
		for (const key of [
			"=observed:previous_name",
			"=blank:previous_name",
			"patient_name:unknown",
		])
			expect(rerun({ [key]: observed })).toMatchObject({
				run: [],
				changed: [{ submission: "maya" }],
			});
	});

	it("keeps a blank checkbox or range only while the edited prompt still takes it", () => {
		const rerun = (
			input: SearchInputDef,
			answers: Completed["answers"],
			automatic = false,
		) => {
			const host = doc.modules[HOST_MODULE];
			const config = host.caseListConfig;
			if (!config) throw new Error("Expected the Search settings.");
			const edited = editDoc(doc, (draft) => {
				draft.modules[HOST_MODULE] = {
					...host,
					caseListConfig: { ...config, searchInputs: [input] },
				};
			});
			return standingSearchesToRunAgain(
				edited,
				{
					[HOST_MODULE]: {
						...empty,
						answers,
						...(automatic && { automatic: true as const }),
					},
				},
				() => "doc-after",
				worker,
			);
		};
		const name = "patient_name";
		const uuid = testUuid("name");
		const field = simpleSearchInputDef(
			uuid,
			name,
			"Patient name",
			"text",
			"case_name",
		);
		const range = simpleSearchInputDef(
			uuid,
			name,
			"Visit dates",
			"date-range",
			"visit_date",
		);
		for (const key of ["=blank:patient_name", "patient_name:blank"]) {
			const answers = { [key]: "true" };
			expect(rerun({ ...field, allowBlank: true }, answers)).toMatchObject({
				run: [{ answers }],
				changed: [],
			});
			expect(rerun(field, answers)).toMatchObject({
				run: [],
				changed: [{ submission: "maya" }],
			});
		}
		const bounds = {
			"=from:patient_name": "2026-04-01",
			"=to:patient_name": "2026-04-02",
		};
		expect(rerun(range, bounds)).toMatchObject({
			run: [{ answers: bounds }],
			changed: [],
		});
		expect(rerun(field, bounds)).toMatchObject({
			run: [],
			changed: [{ submission: "maya" }],
		});
		expect(rerun(range, { patient_name: "Maya" })).toMatchObject({
			run: [],
			changed: [{ submission: "maya" }],
		});
		const address = {
			uuid,
			kind: "address",
			type: "address",
			name,
			label: "Address",
		} as const;
		const start = { patient_name: "Portland" };
		expect(rerun(address, start, true)).toMatchObject({
			run: [{ answers: start, automatic: true }],
			changed: [],
		});
		expect(rerun(address, start)).toMatchObject({
			run: [],
			changed: [{ submission: "maya" }],
		});
	});

	it("leaves Search again where the edited Search cannot take the answers", () => {
		// The field the worker answered is gone from the Search.
		const renamed = noMatchesDoc();
		const host = renamed.modules[HOST_MODULE];
		const config = host.caseListConfig;
		if (!config) throw new Error("Expected the Search settings.");
		const edited = editDoc(renamed, (draft) => {
			draft.modules[HOST_MODULE] = {
				...host,
				caseListConfig: {
					...config,
					searchInputs: config.searchInputs.map((field) => ({
						...field,
						name: "patient_nickname",
					})),
				},
			};
		});
		expect(
			standingSearchesToRunAgain(
				edited,
				{ [HOST_MODULE]: empty },
				() => "doc-after",
				worker,
			),
		).toMatchObject({ run: [], changed: [{ submission: "maya" }] });
		// The menu's forms no longer read its Search.
		const { caseSearchConfig: _read, ...searchOnly } = host;
		const unread = editDoc(renamed, (draft) => {
			draft.modules[HOST_MODULE] = searchOnly;
		});
		expect(
			standingSearchesToRunAgain(
				unread,
				{ [HOST_MODULE]: empty },
				() => "doc-after",
				worker,
			),
		).toMatchObject({ run: [], changed: [{ submission: "maya" }] });
	});

	/* The device worked its values out from the Search's rows and the
	 * worker's own values, and the server folds whatever sits at a row's
	 * position into the edited row. So values worked out from anything the
	 * edit changed would answer a Search the edited app does not run: the
	 * worker searches again, as the device would work them out again. */
	it("leaves Search again where the edit changes what the device values were worked out from", () => {
		const reading = (field: string): BlueprintDoc => {
			const host = before.modules[HOST_MODULE];
			const config = host.caseListConfig;
			if (!config) throw new Error("Expected the Search settings.");
			return editDoc(before, (draft) => {
				draft.modules[HOST_MODULE] = {
					...host,
					caseListConfig: {
						...config,
						searchCondition: eq(
							prop("patient", "case_name"),
							sessionUser(field),
						),
					},
				};
			});
		};
		const clinic = reading("clinic");
		const searched = {
			...empty,
			deviceValues: {
				value,
				source: searchDeviceValuesSource(clinic, HOST_MODULE, worker),
			},
		};
		// An edit elsewhere in the app keeps the values: the search runs.
		const renamed = editDoc(clinic, (draft) => {
			draft.appName = "Registry North";
		});
		expect(
			standingSearchesToRunAgain(
				renamed,
				{ [HOST_MODULE]: searched },
				() => "doc-after",
				worker,
			),
		).toMatchObject({ run: [{ submission: "maya" }], changed: [] });
		// The filter now reads another worker property at the same position.
		expect(
			standingSearchesToRunAgain(
				reading("district"),
				{ [HOST_MODULE]: searched },
				() => "doc-after",
				worker,
			),
		).toMatchObject({ run: [], changed: [{ submission: "maya" }] });
		// The filter reads the same property, whose value for the worker the
		// edit changed (a persona's worker property).
		expect(
			standingSearchesToRunAgain(
				renamed,
				{ [HOST_MODULE]: searched },
				() => "doc-after",
				{ ...worker, user: { clinic: "South" } },
			),
		).toMatchObject({ run: [], changed: [{ submission: "maya" }] });
		// The list history ran past is judged by the values it ran with.
		const past = asCompleted(
			searchRunPastItsList(
				searched,
				{ patient_name: "Esi" },
				new Set(["patient_name"]),
			),
		);
		expect(
			standingSearchesToRunAgain(
				reading("district"),
				{ [HOST_MODULE]: past },
				() => "doc-after",
				worker,
			),
		).toMatchObject({
			run: [],
			changed: [{ submission: "maya", response: "listed" }],
		});
		// Values recorded with nothing to say what they were worked out from
		// are never folded into an edited app.
		expect(
			standingSearchesToRunAgain(
				renamed,
				{ [HOST_MODULE]: { ...searched, deviceValues: { value } as never } },
				() => "doc-after",
				worker,
			),
		).toMatchObject({ run: [], changed: [{ submission: "maya" }] });
	});

	it("takes the run's response for the edited app, and counts what it found", () => {
		const run = {
			submission: "maya",
			response: "results" as const,
			answers: { patient_name: "Maya" },
		};
		const refused = asCompleted(
			searchRunAgainRefused(empty, run, "doc-other", STANDING_SEARCH_CHANGED),
		);
		const kept = asCompleted(
			searchRanAgain(refused, run, {
				document: "doc-after",
				resultReceipt: "after",
				matchCount: 2,
			}),
		);
		expect(kept).toMatchObject({
			resultReceipt: "after",
			resultDocument: "doc-after",
			matchCount: 2,
			answers: { patient_name: "Maya" },
			deviceValues: recorded,
		});
		expect(kept).not.toHaveProperty("runAgainRefused");
		expect(standingSearchResponseStatus(kept, "doc-after", true)).toEqual({
			kind: "current",
		});
		// The run found cases where the first found none, so the menu offers
		// its registration no more.
		expect(noMatchesActionAvailable(empty)).toBe(true);
		expect(noMatchesActionAvailable(kept)).toBe(false);
	});

	/* The registration the worker opened on an empty Search stays open when
	 * that Search, run again for an edited app, now finds cases: a running
	 * entry keeps the opening it has, and a new opening asks the server,
	 * whose answer (`finds-cases`) offers Back to results. The Search the
	 * worker ran finding cases is still refused here. */
	it("keeps the registration an empty Search offered admitted when the run again finds cases", () => {
		const doc = before;
		const launch = { moduleUuid: HOST_MODULE, attempt: 1 };
		const admission = (searchState: PreviewSearchState | undefined) =>
			caseListRegistrationAdmission({
				doc,
				formUuid: REGISTER_FORM,
				moduleUuid: HOST_MODULE,
				launch,
				searchState,
			});
		expect(admission(empty)).toMatchObject({ kind: "admitted" });
		const findsCases = searchRanAgain(
			empty,
			{
				submission: "maya",
				response: "results",
				answers: { patient_name: "Maya" },
			},
			{ document: "doc-after", resultReceipt: "after", matchCount: 1 },
		);
		expect(findsCases).toMatchObject({ matchCount: 1, ranAgain: true });
		expect(admission(findsCases)).toEqual({
			kind: "admitted",
			answers: { patient_name: "Maya" },
		});
		// Results no longer offer the registration.
		expect(noMatchesActionAvailable(findsCases)).toBe(false);
		// The worker's own Search finding cases offers no registration.
		expect(admission({ ...empty, matchCount: 1 })).toEqual({
			kind: "refused",
			reason: "has-matches",
		});
		// A new Search starts without the run's mark.
		const next = settleSearch(
			beginSearch(findsCases, { patient_name: "Kofi" }, "kofi"),
			2,
			{ kind: "completed", matchCount: 1 },
		);
		expect(next).not.toHaveProperty("ranAgain");
		expect(
			caseListRegistrationAdmission({
				doc,
				formUuid: REGISTER_FORM,
				moduleUuid: HOST_MODULE,
				launch: { moduleUuid: HOST_MODULE, attempt: 2 },
				searchState: next,
			}),
		).toEqual({ kind: "refused", reason: "has-matches" });
	});

	it("replaces the response that served the list history ran past", () => {
		const rerun = asCompleted(
			searchRunPastItsList(
				empty,
				{ patient_name: "Esi" },
				new Set(["patient_name"]),
			),
		);
		const kept = searchRanAgain(
			rerun,
			{
				submission: "maya",
				response: "listed",
				answers: { patient_name: "Maya" },
			},
			{ document: "doc-after", resultReceipt: "after", matchCount: 1 },
		);
		expect(kept).toMatchObject({
			answers: { patient_name: "Esi" },
			previousResultReceipt: "after",
			previousResultDocument: "doc-after",
			matchCount: 1,
			rerunPastList: true,
		});
		expect(standingSearchResponseStatus(kept, "doc-after", true)).toEqual({
			kind: "current",
		});
	});

	/* The Details frame names the response its Details read and the document
	 * that response ran on. A run again for the edited app keeps a frame
	 * beside its own response, and the pinned tile reads that one; a run
	 * that keeps none leaves none, never the frame of the run before. */
	it("keeps the Details frame again with the run, so a pinned tile reads what it found", () => {
		const run = {
			submission: "maya",
			response: "results" as const,
			answers: { patient_name: "Maya" },
		};
		const listed: Completed = {
			...empty,
			matchCount: 1,
			resultDetailReceipt: "detail-before",
		};
		const menu = before.modules[HOST_MODULE];
		expect(pinnedTileSearchReading(menu, listed)?.detailOpening).toEqual({
			receipt: "detail-before",
			submission: "maya",
		});
		const kept = asCompleted(
			searchRanAgain(listed, run, {
				document: "doc-after",
				resultReceipt: "after",
				matchCount: 1,
				resultDetailReceipt: "detail-after",
			}),
		);
		expect(kept).toMatchObject({
			resultReceipt: "after",
			resultDocument: "doc-after",
			resultDetailReceipt: "detail-after",
		});
		expect(pinnedTileSearchReading(menu, kept)?.detailOpening).toEqual({
			receipt: "detail-after",
			submission: "maya",
		});
		const keptNone = asCompleted(
			searchRanAgain(listed, run, {
				document: "doc-after",
				resultReceipt: "after",
				matchCount: 0,
			}),
		);
		expect(keptNone).not.toHaveProperty("resultDetailReceipt");
		expect(
			pinnedTileSearchReading(menu, keptNone)?.detailOpening,
		).toBeUndefined();
	});

	it("drops a run that settles after the search moved on", () => {
		const run = {
			submission: "maya",
			response: "results" as const,
			answers: { patient_name: "Maya" },
		};
		const kept = { document: "d", resultReceipt: "r", matchCount: 1 };
		// The worker searched again.
		const next = beginSearch(empty, { patient_name: "Kofi" }, "kofi");
		expect(searchRanAgain(next, run, kept)).toBe(next);
		// History gave the search back with other answers.
		const other = { ...empty, answers: { patient_name: "Ama" } };
		expect(searchRanAgain(other, run, kept)).toBe(other);
		// History ran it past its list: the run named its own response.
		const past = asCompleted(
			searchRunPastItsList(
				empty,
				{ patient_name: "Esi" },
				new Set(["patient_name"]),
			),
		);
		expect(searchRanAgain(past, run, kept)).toBe(past);
		expect(searchRunAgainRefused(next, run, "d", "m")).toBe(next);
	});

	it("says what stopped the run for the edited app, once", () => {
		const run = {
			submission: "maya",
			response: "results" as const,
			answers: { patient_name: "Maya" },
		};
		const refused = searchRunAgainRefused(
			empty,
			run,
			"doc-after",
			STANDING_SEARCH_CHANGED,
		);
		expect(standingSearchResponseStatus(refused, "doc-after", true)).toEqual({
			kind: "refused",
			message: STANDING_SEARCH_CHANGED,
		});
		expect(
			searchRunAgainRefused(refused, run, "doc-after", STANDING_SEARCH_CHANGED),
		).toBe(refused);
		// It runs nothing more for that document, and runs again for the next.
		expect(
			standingSearchesToRunAgain(
				doc,
				{ [HOST_MODULE]: refused },
				() => "doc-after",
				worker,
			),
		).toEqual({ run: [], changed: [] });
		expect(
			standingSearchesToRunAgain(
				doc,
				{ [HOST_MODULE]: refused },
				() => "doc-next",
				worker,
			).run,
		).toHaveLength(1);
	});
});

describe("a menu listing another menu's forms keeps its Search on its own document", () => {
	const LISTING = testUuid("standing-search-listing-menu");
	/** Menu "Listing" lists the patient menu's forms and has its own Search. */
	function listingDoc(): BlueprintDoc {
		const doc = noMatchesDoc();
		const host = doc.modules[HOST_MODULE];
		const { caseType: _type, ...listed } = host;
		return editDoc(doc, (draft) => {
			draft.modules[LISTING] = {
				...listed,
				uuid: LISTING,
				name: "Listing",
				formsFromMenu: { menuUuid: HOST_MODULE },
				...(host.caseListConfig && {
					caseListConfig: { ...host.caseListConfig, selection: undefined },
				}),
			};
			draft.moduleOrder = [...doc.moduleOrder, LISTING];
		});
	}

	it("reads the listed menu's case type on the document its Results list sends", async () => {
		const doc = listingDoc();
		const read = searchResultsDocument(doc, LISTING);
		expect(read.menu?.caseType).toBe("patient");
		expect(read.menu?.caseSearchConfig).toEqual(
			doc.modules[LISTING].caseSearchConfig,
		);
		// The Results list sends `workerListDocument` for its Search, and its
		// response is kept for that document's digest.
		expect(await blueprintRevisionDigest(read.doc)).toBe(
			await blueprintRevisionDigest(workerListDocument(doc, LISTING)),
		);
		expect(await blueprintRevisionDigest(read.doc)).not.toBe(
			await blueprintRevisionDigest(doc),
		);
		// One object per document and menu; any other menu reads the document.
		expect(searchResultsDocument(doc, LISTING)).toBe(read);
		expect(searchResultsDocument(doc, HOST_MODULE).doc).toBe(doc);
	});

	it("runs nothing again while the listing menu's response was kept for its document", async () => {
		const doc = listingDoc();
		const listed = await blueprintRevisionDigest(
			searchResultsDocument(doc, LISTING).doc,
		);
		const kept: Completed = { ...empty, resultDocument: listed };
		expect(standingSearchResponseStatus(kept, listed, true)).toEqual({
			kind: "current",
		});
		// Compared with the builder's whole document, the response would
		// never be current, and the form would wait on a run forever.
		expect(
			standingSearchResponseStatus(
				kept,
				await blueprintRevisionDigest(doc),
				true,
			),
		).toEqual({ kind: "running-again" });
		expect(
			standingSearchesToRunAgain(
				doc,
				{ [LISTING]: kept },
				(menu) => (menu === LISTING ? listed : undefined),
				worker,
			),
		).toEqual({ run: [], changed: [] });
	});
});

/*
 * A menu listing another menu's forms chooses its parent on its own parent
 * menu's screen, over the cases of the listed menu's parent
 * (`listedForms.ts::basicMenuSelectionPath`). Where that own parent menu has
 * its forms read its Search, the worker runs that Search on the parent list,
 * which sends its own document (`workerModule.ts::searchResultsDocument`
 * with the entry's menu), and the response is kept for it.
 */
describe("the parent list of a listing menu's entry keeps its Search on the document it sends", () => {
	const HOUSEHOLDS = testUuid("standing-parent-households");
	const VILLAGES = testUuid("standing-parent-villages");
	const MEMBERS = testUuid("standing-parent-members");
	const VISIT = testUuid("standing-parent-visit");
	const LISTED = testUuid("standing-parent-listed-visits");
	const VILLAGE_NAME = testUuid("standing-parent-village-name");

	/** "Members" chooses its household on "Households"; "Listed visits"
	 *  lists Members' forms and chooses its parent on "Villages". Both parent
	 *  menus have their forms read their Search. Visit reads `reads`, where
	 *  given. */
	function parentListDoc(reads?: Expression): BlueprintDoc {
		const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
		const followup = (uuid: string) => ({
			uuid: testUuid(uuid),
			name: "Follow up",
			type: "followup" as const,
			fields: [f({ kind: "text", id: "notes" })],
		});
		const doc = buildDoc({
			appName: "Parents",
			caseTypes: [
				{ name: "household", properties: [] },
				{ name: "village", properties: [] },
				{ name: "member", parent_type: "household", properties: [] },
			],
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
			modules: [
				{
					uuid: HOUSEHOLDS,
					name: "Households",
					caseType: "household",
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: {
						...list(),
						searchInputs: [
							simpleSearchInputDef(
								testUuid("standing-parent-household-name"),
								"household_name",
								"Household",
								"text",
								"case_name",
							),
						],
					},
					forms: [followup("standing-parent-households-followup")],
				},
				{
					uuid: VILLAGES,
					name: "Villages",
					caseType: "village",
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: {
						...list(),
						searchInputs: [
							simpleSearchInputDef(
								VILLAGE_NAME,
								"village_name",
								"Village",
								"text",
								"case_name",
							),
						],
					},
					forms: [followup("standing-parent-villages-followup")],
				},
				{
					uuid: MEMBERS,
					name: "Members",
					caseType: "member",
					parentCaseModuleUuid: HOUSEHOLDS,
					caseListConfig: list(),
					forms: [
						{
							uuid: VISIT,
							name: "Visit",
							type: "followup",
							fields: [
								reads === undefined
									? f({ kind: "text", id: "notes" })
									: f({ kind: "hidden", id: "read", calculate: reads }),
							],
						},
					],
				},
			],
		});
		return editDoc(doc, (draft) => {
			draft.modules[HOUSEHOLDS] = {
				...doc.modules[HOUSEHOLDS],
				searchResultsName: "households",
			};
			draft.modules[VILLAGES] = {
				...doc.modules[VILLAGES],
				searchResultsName: "villages",
			};
			draft.modules[LISTED] = {
				uuid: LISTED,
				id: "listed_visits",
				name: "Listed visits",
				formsFromMenu: { menuUuid: MEMBERS },
				parentCaseModuleUuid: VILLAGES,
				caseListConfig: list(),
			};
			draft.moduleOrder = [...doc.moduleOrder, LISTED];
			draft.formOrder = { ...doc.formOrder, [LISTED]: [] };
		});
	}

	const searched: Completed = {
		kind: "completed",
		attempt: 1,
		submission: "north",
		answers: { village_name: "North" },
		matchCount: 1,
		resultReceipt: "north",
	};

	it("names the households the parent list shows on Villages' screen", () => {
		const doc = parentListDoc();
		admitNoMatchesDoc(doc);
		const read = searchResultsDocument(doc, VILLAGES, LISTED);
		expect(read.selectionSource).toBe(HOUSEHOLDS);
		expect(read.menu?.caseType).toBe("household");
		expect(read.doc).toEqual(
			workerListDocument(doc, VILLAGES, undefined, true, HOUSEHOLDS),
		);
		// Villages' own entry, and a reader naming no entry, read Villages.
		const own = searchResultsDocument(doc, VILLAGES, VILLAGES);
		expect(own.selectionSource).toBeUndefined();
		expect(own.doc).toBe(doc);
		expect(searchResultsDocument(doc, VILLAGES).doc).toBe(doc);
	});

	it("takes the entry from the parent list another menu asked for", () => {
		const request = {
			selectingModuleUuid: VILLAGES,
			returnModuleUuids: [LISTED],
		};
		expect(
			previewSearchRoute({ kind: "cases", moduleUuid: VILLAGES }, request),
		).toBe(LISTED);
		expect(
			previewSearchRoute({ kind: "cases", moduleUuid: VILLAGES }, undefined),
		).toBe(VILLAGES);
		expect(
			previewSearchRoute(
				{ kind: "form", moduleUuid: LISTED, formUuid: VISIT },
				undefined,
			),
		).toBe(LISTED);
		expect(previewSearchRoute({ kind: "home" }, request)).toBeUndefined();
	});

	it("runs nothing again for the app the response was kept for", async () => {
		const doc = parentListDoc();
		const sent = await blueprintRevisionDigest(
			searchResultsDocument(doc, VILLAGES, LISTED).doc,
		);
		const kept: Completed = { ...searched, resultDocument: sent };
		const plan = async (route: string | undefined) => {
			const digest = await blueprintRevisionDigest(
				searchResultsDocument(doc, VILLAGES, route as never).doc,
			);
			return standingSearchesToRunAgain(
				doc,
				{ [VILLAGES]: kept },
				() => digest,
				worker,
			);
		};
		const route = previewSearchRoute(
			{ kind: "cases", moduleUuid: VILLAGES },
			{ selectingModuleUuid: VILLAGES, returnModuleUuids: [LISTED] },
		);
		expect(await plan(route)).toEqual({ run: [], changed: [] });
		// Named without the entry, the response would read as kept for
		// another app, and Villages' Search would run again at once over
		// villages, replacing the households the worker chose from.
		expect((await plan(undefined)).run).toHaveLength(1);
	});

	it("is the only entry where the parent list's Search differs, and no form reads it there", () => {
		// The listed form is checked in every entry that offers it, so a
		// read of the Search before it must name one Search in all of them
		// (`entryDatumSupplies.ts::sharedFormDatumSupplies`: Households' in
		// Members' entry, Villages' in Listed visits'), and a read of Search
		// answers names only a Search its own menu's entry runs
		// (`expression/context.ts` `searchSuppliers`). Villages runs in
		// Listed visits' entry only, so no read of it is admitted, and no
		// form opening or submission stands on its response.
		const results = {
			kind: "cases" as const,
			source: "search-results" as const,
			where: [],
		};
		for (const reads of [
			count(results),
			count({ ...results, supplier: VILLAGES }),
			term({ ...input(VILLAGE_NAME), supplier: VILLAGES }),
		])
			expect(() => admitNoMatchesDoc(parentListDoc(reads))).toThrow(
				/SEARCH_RESULTS_NOT_SUPPLIED|INVALID_SEARCH_REF/,
			);
	});
});

describe("the digests the keeper plans by", () => {
	it("keeps every menu's digest while a menu that comes to hold a response joins", () => {
		const doc = noMatchesDoc();
		const first = withSearchDocumentDigests(undefined, doc, HOST_MODULE, [
			[HOST_MODULE, "host"],
		]);
		const joined = withSearchDocumentDigests(first, doc, HOST_MODULE, [
			[HOST_MODULE, "host"],
			["other", "other"],
		]);
		expect(joined.digests).toEqual({ [HOST_MODULE]: "host", other: "other" });
		// Nothing new: the same record, so the plan and its runs stay.
		expect(
			withSearchDocumentDigests(joined, doc, HOST_MODULE, [["other", "other"]]),
		).toBe(joined);
		// A search being run again stays in the plan throughout.
		const kept: Completed = { ...empty, resultDocument: "doc-before" };
		const planned = (digests: Readonly<Record<string, string>>) =>
			standingSearchesToRunAgain(
				doc,
				{ [HOST_MODULE]: kept },
				(menu) => digests[menu],
				worker,
			).run.map((run) => run.moduleUuid);
		expect(planned(first.digests)).toEqual([HOST_MODULE]);
		expect(planned(joined.digests)).toEqual([HOST_MODULE]);
		// Another document or entry starts again.
		const edited = noMatchesDoc();
		expect(
			withSearchDocumentDigests(joined, edited, HOST_MODULE, [["other", "o2"]])
				.digests,
		).toEqual({ other: "o2" });
		expect(
			withSearchDocumentDigests(joined, doc, undefined, [["other", "o3"]])
				.digests,
		).toEqual({ other: "o3" });
	});
});
