import { describe, expect, it } from "vitest";
import {
	actionSearch,
	beginSearch,
	manualSearch,
	NOT_SEARCHED,
	newSearchSubmission,
	noMatchesActionAvailable,
	recordRegisteredCase,
	recordSearchDeviceValues,
	searchAttemptOf,
	searchesAwaitingDeviceValues,
	searchRunPastItsList,
	searchWithLatestInputs,
	settleSearch,
	submittedSearchOf,
} from "../previewSearchState";
import type { PreviewSearchDeviceValues, PreviewSearchState } from "../types";

const answers = { patient_name: "Zzz", search_time: "2026-09-04T10:00:00Z" };

/** Device values worked out for one Search's rows. */
const device = (
	value: PreviewSearchDeviceValues["value"],
): PreviewSearchDeviceValues => ({ value, source: "the Search's rows" });

describe("previewSearchState", () => {
	it("begins a first search at attempt 1 with the worker's answers", () => {
		expect(beginSearch(undefined, answers, "s1")).toEqual({
			kind: "running",
			attempt: 1,
			submission: "s1",
			answers,
		});
		expect(beginSearch(NOT_SEARCHED, answers, "s1")).toEqual({
			kind: "running",
			attempt: 1,
			submission: "s1",
			answers,
		});
	});

	it("numbers a later search after the last one, whatever it settled to", () => {
		const completed: PreviewSearchState = {
			kind: "completed",
			attempt: 3,
			submission: "s3",
			answers,
			matchCount: 0,
		};
		expect(beginSearch(completed, { patient_name: "A" })).toMatchObject({
			attempt: 4,
		});
		const failed: PreviewSearchState = {
			kind: "failed",
			attempt: 2,
			submission: "s2",
			answers,
			reason: "error",
		};
		expect(beginSearch(failed, answers)).toMatchObject({ attempt: 3 });
	});

	it("settles the running attempt to completed with its match count", () => {
		const running = beginSearch(undefined, answers, "s1");
		const completed = { kind: "completed", attempt: 1, submission: "s1" };
		expect(
			settleSearch(running, 1, { kind: "completed", matchCount: 0 }),
		).toEqual({ ...completed, answers, matchCount: 0 });
		expect(
			settleSearch(running, 1, { kind: "completed", matchCount: 12 }),
		).toEqual({ ...completed, answers, matchCount: 12 });
	});

	it("settles the running attempt to failed with its reason", () => {
		const running = beginSearch(undefined, answers, "s1");
		expect(
			settleSearch(running, 1, { kind: "failed", reason: "invalid-search" }),
		).toEqual({
			kind: "failed",
			attempt: 1,
			submission: "s1",
			answers,
			reason: "invalid-search",
		});
	});

	it("ignores a settlement for a stale attempt or when nothing runs", () => {
		const second = beginSearch(beginSearch(undefined, answers), answers);
		expect(second.kind === "running" && second.attempt).toBe(2);
		expect(settleSearch(second, 1, { kind: "completed", matchCount: 0 })).toBe(
			second,
		);
		const completed = settleSearch(second, 2, {
			kind: "completed",
			matchCount: 0,
		});
		expect(
			settleSearch(completed, 2, { kind: "completed", matchCount: 5 }),
		).toBe(completed);
		expect(
			settleSearch(undefined, 1, { kind: "failed", reason: "error" }),
		).toBe(undefined);
	});

	it("offers registration only on a completed search that found nothing", () => {
		expect(noMatchesActionAvailable(undefined)).toBe(false);
		expect(noMatchesActionAvailable(NOT_SEARCHED)).toBe(false);
		const running = beginSearch(undefined, answers);
		expect(noMatchesActionAvailable(running)).toBe(false);
		expect(
			noMatchesActionAvailable(
				settleSearch(running, 1, { kind: "failed", reason: "error" }),
			),
		).toBe(false);
		expect(
			noMatchesActionAvailable(
				settleSearch(running, 1, { kind: "completed", matchCount: 2 }),
			),
		).toBe(false);
		expect(
			noMatchesActionAvailable(
				settleSearch(running, 1, { kind: "completed", matchCount: 0 }),
			),
		).toBe(true);
	});

	it("records the registered case as the one match of the same attempt", () => {
		const empty = settleSearch(beginSearch(undefined, answers, "s1"), 1, {
			kind: "completed",
			matchCount: 0,
		});
		const registered = recordRegisteredCase(empty, "case-new");
		expect(registered).toEqual({
			kind: "completed",
			attempt: 1,
			submission: "s1",
			answers,
			matchCount: 1,
			registeredCaseId: "case-new",
		});
		// Registration closes the no-matches door for this attempt.
		expect(noMatchesActionAvailable(registered)).toBe(false);
	});

	it("records a registration that created no case as no match, and offers no registration on it", () => {
		const searched = settleSearch(beginSearch(undefined, answers, "s1"), 1, {
			kind: "completed",
			matchCount: 3,
		});
		const registered = recordRegisteredCase(searched, "case-new", false);
		expect(registered).toEqual({
			kind: "completed",
			attempt: 1,
			submission: "s1",
			answers,
			matchCount: 0,
			registeredCaseId: "case-new",
		});
		// The search is keyed to the registered case, not one that found
		// nothing.
		expect(noMatchesActionAvailable(registered)).toBe(false);
	});

	it("lists no row where the return frame ends on the search, the door still closed", () => {
		const searched: PreviewSearchState = {
			kind: "completed",
			attempt: 1,
			submission: "s1",
			answers,
			matchCount: 0,
		};
		const registered = recordRegisteredCase(searched, "case-new", true, false);
		expect(registered).toEqual({
			kind: "completed",
			attempt: 1,
			submission: "s1",
			answers,
			matchCount: 1,
			registeredCaseId: "case-new",
			listsNoRow: true,
		});
		expect(noMatchesActionAvailable(registered)).toBe(false);
	});

	it("runs from the starting values past a Web Apps return that chose the new case", () => {
		const empty: PreviewSearchState = {
			kind: "completed",
			attempt: 1,
			submission: "s1",
			answers,
			matchCount: 0,
			resultReceipt: "r1",
		};
		expect(
			recordRegisteredCase(empty, "case-new", true, true, "web-apps"),
		).toEqual({
			kind: "completed",
			attempt: 1,
			submission: "s1",
			answers,
			matchCount: 1,
			registeredCaseId: "case-new",
			searchesFromStart: true,
		});
		// A frame that ends on the search chooses no case, a registration
		// that created none chooses nothing to look up, and Android keeps the
		// query in its frame.
		expect(
			recordRegisteredCase(empty, "case-new", true, false, "web-apps"),
		).not.toHaveProperty("searchesFromStart");
		expect(
			recordRegisteredCase(empty, "case-new", false, true, "web-apps"),
		).not.toHaveProperty("searchesFromStart");
		expect(
			recordRegisteredCase(empty, "case-new", true, true, "android"),
		).not.toHaveProperty("searchesFromStart");
		expect(recordRegisteredCase(empty, "case-new")).not.toHaveProperty(
			"searchesFromStart",
		);
	});

	it("records a registration with no search context as a fresh completed attempt", () => {
		expect(recordRegisteredCase(undefined, "case-new")).toEqual({
			kind: "completed",
			attempt: 1,
			submission: expect.any(String),
			answers: {},
			matchCount: 1,
			registeredCaseId: "case-new",
		});
	});
});

// A device works out a search's `_xpath_query` rows once, as it sends the
// search, and keeps that query for the session's query step: Results and the
// module's forms read the value kept with the attempt.
describe("a search's device values", () => {
	const first = { segments: { '0:["right"]': "North" }, choices: {} };
	const later = { segments: { '0:["right"]': "South" }, choices: {} };

	it("keeps the first value for the attempt and carries it to the settled search", () => {
		const running = recordSearchDeviceValues(
			beginSearch(undefined, answers, "s1"),
			"s1",
			device(first),
		);
		expect(running).toMatchObject({ deviceValues: { value: first } });
		expect(recordSearchDeviceValues(running, "s1", device(later))).toBe(
			running,
		);
		expect(
			settleSearch(running, 1, { kind: "completed", matchCount: 2 }),
		).toEqual({
			kind: "completed",
			attempt: 1,
			submission: "s1",
			answers,
			matchCount: 2,
			deviceValues: device(first),
		});
	});

	it("records nothing for another search, and a new search starts without", () => {
		const running = beginSearch(undefined, answers, "s1");
		expect(recordSearchDeviceValues(running, "s2", device(first))).toBe(
			running,
		);
		const settled = settleSearch(
			recordSearchDeviceValues(running, "s1", device(first)),
			1,
			{ kind: "completed", matchCount: 0 },
		);
		expect(beginSearch(settled, answers)).not.toHaveProperty("deviceValues");
	});

	it("keeps a search retired by Search again apart from the next, whose count starts over", () => {
		// Search again replaces the module's search with the Search screen
		// asked for again, so the next search is attempt 1 again: its values
		// are its own, never the last search's.
		const retired = recordSearchDeviceValues(
			beginSearch(undefined, answers, "s1"),
			"s1",
			device(first),
		);
		expect(retired).toMatchObject({ deviceValues: { value: first } });
		const next = searchAttemptOf(beginSearch(manualSearch("s2"), answers));
		if (next === undefined) throw new Error("Not begun.");
		expect(next.attempt).toBe(1);
		expect(next.submission).not.toBe("s1");
		// The retired search's evaluation, arriving late, lands nowhere.
		expect(recordSearchDeviceValues(next, "s1", device(first))).toBe(next);
		expect(
			recordSearchDeviceValues(next, next.submission, device(later)),
		).toMatchObject({ attempt: 1, deviceValues: { value: later } });
	});

	it("keeps a search with no row to fold apart from one not worked out", () => {
		expect(
			recordSearchDeviceValues(
				beginSearch(undefined, answers, "s1"),
				"s1",
				device(undefined),
			),
		).toMatchObject({ deviceValues: { value: undefined } });
	});
});

// The session works a search's values out from its Search press, whatever
// screen shows: a search waits for them while it runs, and once recorded
// (and carried to the settled search) nothing works them out again, so no
// value is ever read from the device's cases after a claim.
describe("the searches awaiting the device's values", () => {
	const value = { segments: { '0:["right"]': "North" }, choices: {} };

	it("lists a pressed search until its values are recorded, then never again", () => {
		const running = beginSearch(undefined, answers, "s1");
		expect(searchesAwaitingDeviceValues({ m1: running })).toEqual([
			{ moduleUuid: "m1", submission: "s1", answers },
		]);
		const recorded = recordSearchDeviceValues(running, "s1", device(value));
		if (recorded === undefined) throw new Error("Not recorded.");
		expect(searchesAwaitingDeviceValues({ m1: recorded })).toEqual([]);
		const completed = settleSearch(recorded, 1, {
			kind: "completed",
			matchCount: 1,
		});
		if (completed === undefined) throw new Error("Not settled.");
		expect(completed).toMatchObject({ deviceValues: { value } });
		expect(searchesAwaitingDeviceValues({ m1: completed })).toEqual([]);
	});

	it("never works out values for a settled search, nor the registered case", () => {
		// A completed search holds its values or is the registered case, read
		// by its id: neither is the session's to evaluate after the fact.
		const registered = recordRegisteredCase(
			beginSearch(undefined, answers, "s1"),
			"case-1",
		);
		expect(searchesAwaitingDeviceValues({ m1: registered })).toEqual([]);
		const failed = settleSearch(beginSearch(undefined, answers, "s2"), 1, {
			kind: "failed",
			reason: "invalid-search",
		});
		if (failed === undefined) throw new Error("Not settled.");
		expect(searchesAwaitingDeviceValues({ m2: failed })).toEqual([]);
	});

	it("lists each module's search apart", () => {
		expect(
			searchesAwaitingDeviceValues({
				m1: beginSearch(undefined, answers, "s1"),
				m2: recordSearchDeviceValues(
					beginSearch(undefined, answers, "s2"),
					"s2",
					device(value),
				) as PreviewSearchState,
			}).map((search) => search.moduleUuid),
		).toEqual(["m1"]);
	});
});

/*
 * Web Apps replays the whole address on every request, so history returning
 * to a menu or a form past a list runs that list's query again with the
 * latest answers there (`MenuSessionRunnerService.advanceSessionWithSelections`
 * over `CloudcareUrl.fromJson`'s `Utils.getCurrentQueryInputs`), and a form of
 * a menu whose forms read the search reads what that run finds.
 */
describe("a search history runs again past its list", () => {
	const prompts = new Set(["patient_name", "region"]);
	const value = { segments: { '0:["right"]': "North" }, choices: {} };
	const found: Extract<PreviewSearchState, { kind: "completed" }> = {
		kind: "completed",
		attempt: 2,
		submission: "s",
		answers: { patient_name: "Kofi", region: "n" },
		matchCount: 3,
		deviceValues: device(value),
	};
	const latest = { patient_name: "Ama", region: "n" };

	it("stays completed with the latest answers, its device values to work out again", () => {
		const rerun = searchRunPastItsList(found, latest, prompts);
		expect(rerun).toEqual({
			kind: "completed",
			attempt: 2,
			submission: "s",
			answers: latest,
			matchCount: 3,
			rerunPastList: true,
		});
		// The form reads the new run's results, which wait for the values the
		// device works out for these answers.
		expect(searchesAwaitingDeviceValues({ m1: rerun })).toEqual([
			{ moduleUuid: "m1", submission: "s", answers: latest },
		]);
		const recorded = recordSearchDeviceValues(rerun, "s", device(value));
		expect(recorded).toMatchObject({
			rerunPastList: true,
			deviceValues: { value },
		});
		if (recorded === undefined) throw new Error("Not recorded.");
		expect(searchesAwaitingDeviceValues({ m1: recorded })).toEqual([]);
	});

	it("keeps the response the worker chose from through every later rerun", () => {
		const served = { ...found, resultReceipt: "served" };
		const rerun = searchRunPastItsList(served, latest, prompts);
		expect(rerun).toMatchObject({
			previousResultReceipt: "served",
			rerunPastList: true,
		});
		expect(rerun).not.toHaveProperty("resultReceipt");
		if (rerun.kind !== "completed") throw new Error("A completed search.");
		const again = searchRunPastItsList(
			rerun,
			{ patient_name: "Esi", region: "n" },
			prompts,
		);
		expect(again).toMatchObject({
			previousResultReceipt: "served",
			answers: { patient_name: "Esi", region: "n" },
		});
	});

	it("offers no registration on a count no list made for its answers, and its list runs it again", () => {
		const rerun = searchRunPastItsList(
			{ ...found, matchCount: 0 },
			latest,
			prompts,
		);
		expect(noMatchesActionAvailable(rerun)).toBe(false);
		if (rerun.kind === "not-searched") throw new Error("A search.");
		// On show again, the list counts it, whatever the answers given since.
		expect(searchWithLatestInputs(rerun, latest, prompts)).toEqual({
			kind: "running",
			attempt: 2,
			submission: "s",
			answers: latest,
		});
		expect(searchWithLatestInputs(rerun, undefined, prompts)).toEqual({
			kind: "running",
			attempt: 2,
			submission: "s",
			answers: latest,
		});
	});

	it("is the same search where the answers agree, and where only its list reads it", () => {
		expect(
			searchRunPastItsList(
				found,
				{ patient_name: "Kofi", region: "n" },
				prompts,
			),
		).toBe(found);
		expect(searchRunPastItsList(found, undefined, prompts)).toBe(found);
		// The default search and a registration's return run as they are.
		const automatic = { ...found, automatic: true as const };
		expect(searchRunPastItsList(automatic, latest, prompts)).toBe(automatic);
		const registered = { ...found, registeredCaseId: "case-1" };
		expect(searchRunPastItsList(registered, latest, prompts)).toBe(registered);
		// A Search action's search is read by its list alone, and a search
		// still running or failed has no screen past its list.
		const action = actionSearch(answers, "a1");
		if (action.kind === "not-searched") throw new Error("A search.");
		expect(searchRunPastItsList(action, latest, prompts)).toBe(action);
		const running = beginSearch(undefined, answers, "r1");
		if (running.kind === "not-searched") throw new Error("A search.");
		expect(searchRunPastItsList(running, latest, prompts)).toBe(running);
	});
});

// Every list's search stands and lets go by one rule, so the session also
// holds a Search action's search and a Search screen asked for again. Neither
// is an attempt of a menu whose forms read the search: neither settles, is
// worked out on the session, offers registration or numbers the next attempt.
describe("a Search action's search and a Search screen asked for again", () => {
	const action = actionSearch(answers, "a1");
	const manual = manualSearch("m1");

	it("hold their own identity, and the action its answers", () => {
		expect(action).toEqual({ kind: "action", submission: "a1", answers });
		expect(manual).toEqual({ kind: "manual", submission: "m1" });
		// Each request is its own, so an entry recording an earlier one holds
		// none of a later one.
		expect(manualSearch()).not.toEqual(manualSearch());
	});

	it("are no attempt; the action is a submitted search the list takes back, the Search screen is none", () => {
		expect(searchAttemptOf(action)).toBeUndefined();
		expect(searchAttemptOf(manual)).toBeUndefined();
		expect(submittedSearchOf(action)).toBe(action);
		expect(submittedSearchOf(manual)).toBeUndefined();
		const running = beginSearch(undefined, answers, "s1");
		expect(searchAttemptOf(running)).toBe(running);
		expect(submittedSearchOf(running)).toBe(running);
		expect(submittedSearchOf(NOT_SEARCHED)).toBeUndefined();
	});

	it("never settle, wait for the session's device values, take them, or offer registration", () => {
		for (const state of [action, manual]) {
			expect(settleSearch(state, 1, { kind: "completed", matchCount: 0 })).toBe(
				state,
			);
			expect(
				recordSearchDeviceValues(
					state,
					state.kind === "action" ? "a1" : "m1",
					device(undefined),
				),
			).toBe(state);
			expect(noMatchesActionAvailable(state)).toBe(false);
		}
		expect(searchesAwaitingDeviceValues({ m1: action, m2: manual })).toEqual(
			[],
		);
	});

	it("start the next attempt at 1, and a registration over them is a fresh attempt", () => {
		expect(beginSearch(action, answers)).toMatchObject({ attempt: 1 });
		expect(beginSearch(manual, answers)).toMatchObject({ attempt: 1 });
		expect(recordRegisteredCase(manual, "case-new")).toMatchObject({
			kind: "completed",
			attempt: 1,
			answers: {},
			registeredCaseId: "case-new",
		});
	});
});

describe("a search's identity", () => {
	it("is made without crypto.randomUUID, which only a secure context holds", () => {
		const own = Object.getOwnPropertyDescriptor(
			globalThis.crypto,
			"randomUUID",
		);
		Object.defineProperty(globalThis.crypto, "randomUUID", {
			value: undefined,
			configurable: true,
		});
		try {
			const ids = new Set([newSearchSubmission(), newSearchSubmission()]);
			expect(ids.size).toBe(2);
		} finally {
			if (own === undefined)
				Reflect.deleteProperty(globalThis.crypto, "randomUUID");
			else Object.defineProperty(globalThis.crypto, "randomUUID", own);
		}
	});
});
