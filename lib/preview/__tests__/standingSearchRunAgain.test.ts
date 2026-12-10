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
	HOST_MODULE,
	noMatchesDoc,
	REGISTER_FORM,
} from "@/lib/commcare/__tests__/noMatchesWireFixture";
import type { BlueprintDoc } from "@/lib/domain";
import { eq, prop, sessionUser } from "@/lib/domain/expression";
import {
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
import { pinnedTileSearchReading } from "../pinnedCaseTile";
import { previewPlatformRules } from "../platform";
import {
	standingSearchesToRunAgain,
	standingSearchResponseStatus,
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

	it("leaves Search again where the edited Search cannot take the answers", () => {
		// The field the worker answered is gone from the Search.
		const renamed = noMatchesDoc();
		const host = renamed.modules[HOST_MODULE];
		const config = host.caseListConfig;
		if (!config) throw new Error("Expected the Search settings.");
		const edited: BlueprintDoc = {
			...renamed,
			modules: {
				...renamed.modules,
				[HOST_MODULE]: {
					...host,
					caseListConfig: {
						...config,
						searchInputs: config.searchInputs.map((field) => ({
							...field,
							name: "patient_nickname",
						})),
					},
				},
			},
		};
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
		const unread: BlueprintDoc = {
			...renamed,
			modules: { ...renamed.modules, [HOST_MODULE]: searchOnly },
		};
		expect(
			standingSearchesToRunAgain(
				unread,
				{ [HOST_MODULE]: empty },
				() => "doc-after",
				worker,
			),
		).toMatchObject({ run: [], changed: [{ submission: "maya" }] });
		// A range's bounds and search for blank name parts of a field the
		// Search still has.
		expect(
			standingSearchesToRunAgain(
				doc,
				{
					[HOST_MODULE]: {
						...empty,
						answers: { "patient_name:blank": "true" },
					},
				},
				() => "doc-after",
				worker,
			).changed,
		).toEqual([]);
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
			return {
				...before,
				modules: {
					...before.modules,
					[HOST_MODULE]: {
						...host,
						caseListConfig: {
							...config,
							searchCondition: eq(
								prop("patient", "case_name"),
								sessionUser(field),
							),
						},
					},
				},
			};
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
		const renamed: BlueprintDoc = { ...clinic, appName: "Registry North" };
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
		return {
			...doc,
			modules: {
				...doc.modules,
				[LISTING]: {
					...listed,
					uuid: LISTING,
					name: "Listing",
					formsFromMenu: { menuUuid: HOST_MODULE },
					...(host.caseListConfig && {
						caseListConfig: { ...host.caseListConfig, selection: undefined },
					}),
				},
			},
			moduleOrder: [...doc.moduleOrder, LISTING],
		};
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
