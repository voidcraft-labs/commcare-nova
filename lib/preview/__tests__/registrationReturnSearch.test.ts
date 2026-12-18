// What a form's opening does past a registration's return in Web Apps
// (`registrationReturnSearch.ts`), as state: which menus' searches it runs
// again, what it sends, and what the result leaves the form with. The
// browser's form opening (`FormEntryScreen.tsx`) and the form's search read
// (`hooks/useSearchResultsSnapshot.ts`) both act on exactly these, and App
// Tests record the same rule (`app-tests/submission.ts`).

import { describe, expect, it } from "vitest";
import { editDoc } from "@/lib/__tests__/docHelpers";
import {
	FOLLOWUP_FORM,
	HOST_MODULE,
	NAME_FIELD,
	NAME_INPUT,
	noMatchesDoc,
	REGISTER_FORM,
} from "@/lib/commcare/__tests__/noMatchesWireFixture";
import { promptLookupRows } from "@/lib/commcare/__tests__/searchPromptFixture";
import type { BlueprintDoc } from "@/lib/domain";
import {
	count,
	eq,
	input,
	literal,
	term,
} from "@/lib/domain/expression/builders";
import { afterEmptySearchRegistrationFormOf } from "@/lib/domain/menuForms";
import {
	recordRegisteredCase,
	searchRunPastItsList,
} from "@/lib/session/previewSearchState";
import type { PreviewSearchState } from "@/lib/session/types";
import {
	formSearchReads,
	type SearchResultsSnapshot,
} from "../engine/xpathInstances";
import {
	formSearchFrames,
	REGISTERED_CASE_NOT_FOUND,
	type RegistrationReturnSearch,
	registrationReturnMenu,
	registrationReturnSearchesFromStart,
	startingSearchOutcome,
	startingSearchRequest,
} from "../registrationReturnSearch";

/** The worker searched "Maya", found nothing, and registered a case. */
const typed: PreviewSearchState = {
	kind: "completed",
	attempt: 1,
	submission: "maya",
	answers: { patient_name: "Maya" },
	matchCount: 0,
	resultReceipt: "maya-response",
};

function returned(platform: "web-apps" | "android") {
	return recordRegisteredCase(typed, "new-case", true, true, platform);
}

/** The Search screen as it opens: the name has a starting value. */
const starting: Extract<RegistrationReturnSearch, { kind: "ready" }> = {
	kind: "ready",
	answers: new Map([["patient_name", "Nobody registered"]]),
	csqlRuntime: undefined,
};

function withWorkflow(doc: BlueprintDoc, workflow: "skipToResults") {
	const host = doc.modules[HOST_MODULE];
	return editDoc(doc, (draft) => {
		draft.modules[HOST_MODULE] = {
			...host,
			caseSearchConfig: { ...host.caseSearchConfig, workflow },
		};
	});
}

function frames(
	doc: BlueprintDoc,
	search: PreviewSearchState,
	run: RegistrationReturnSearch,
	direct = false,
	lookupFailed = false,
) {
	const standingSearches = { [HOST_MODULE]: search };
	const returnMenu = registrationReturnMenu({
		doc,
		formUuid: FOLLOWUP_FORM,
		moduleUuid: HOST_MODULE,
		direct,
		standingSearches,
	});
	return {
		returnMenu,
		frames: formSearchFrames({
			doc,
			formUuid: FOLLOWUP_FORM,
			moduleUuid: HOST_MODULE,
			direct,
			standingSearches,
			returnMenu,
			startingRun: run,
			lookupFailed,
		}),
	};
}

/** The fixture's Visit form, its note starting from the name searched for. */
function visitReadsSearch(): BlueprintDoc {
	const doc = noMatchesDoc();
	const note = Object.values(doc.fields).find(
		(field) => field.id === "note" && field.kind === "text",
	);
	if (note?.kind !== "text") throw new Error("The fixture's note is missing.");
	return editDoc(doc, (draft) => {
		draft.fields[note.uuid] = {
			...note,
			default_value: term(input(NAME_INPUT)),
		};
	});
}

describe("a form opened past a Web Apps registration return", () => {
	const doc = visitReadsSearch();

	it("runs its menu's search again once the starting values are worked out", () => {
		const search = returned("web-apps");
		expect(search).toMatchObject({ searchesFromStart: true });
		expect(frames(doc, search, { kind: "waiting" })).toEqual({
			returnMenu: HOST_MODULE,
			frames: null,
		});
		expect(frames(doc, search, { kind: "lookup-failed" }).frames).toBe(
			"lookup-failed",
		);
		expect(frames(doc, search, starting)).toEqual({
			returnMenu: HOST_MODULE,
			frames: {
				references: [],
				replays: [],
				returns: [{ menu: HOST_MODULE, search, run: starting }],
			},
		});
	});

	it("offers a table retry only while history needs new Search values", () => {
		const replay = searchRunPastItsList(
			typed,
			{ patient_name: "Ada" },
			new Set(["patient_name"]),
		);
		if (replay.kind !== "completed") throw new Error("Missing Search replay.");
		const waiting = (doc: BlueprintDoc, state: PreviewSearchState) =>
			frames(doc, state, { kind: "none" }, false, true).frames;
		expect(waiting(doc, replay)).toBeNull();
		const [tableId] = promptLookupRows.keys();
		const edited = editDoc(doc, (draft) => {
			const config = draft.modules[HOST_MODULE].caseListConfig;
			if (!config) throw new Error("Missing Search configuration.");
			config.searchCondition = eq(
				count({ kind: "table-rows", tableId, where: [] }),
				literal(3),
			);
		});
		expect(waiting(edited, replay)).toBe("lookup-failed");
		const kept = {
			...replay,
			deviceValues: { value: undefined, source: "rows" },
		};
		expect(waiting(edited, kept)).toMatchObject({
			replays: [{ menu: HOST_MODULE, search: kept }],
		});
	});

	it("runs nothing again on Android, when opened directly, or past a search the worker ran", () => {
		const none = { references: [], replays: [], returns: [] };
		// Android keeps the query keyed to the registered case in its frame.
		expect(frames(doc, returned("android"), { kind: "none" })).toEqual({
			returnMenu: undefined,
			frames: none,
		});
		expect(frames(doc, returned("web-apps"), { kind: "none" }, true)).toEqual({
			returnMenu: undefined,
			frames: none,
		});
		expect(frames(doc, typed, { kind: "none" })).toEqual({
			returnMenu: undefined,
			frames: {
				...none,
				references: [
					{
						menu: HOST_MODULE,
						submission: "maya",
						resultReceipt: "maya-response",
					},
				],
			},
		});
	});

	it("sends the starting values, never the answers the worker typed", () => {
		expect(startingSearchRequest(doc, HOST_MODULE, starting)).toEqual({
			inputValues: { patient_name: "Nobody registered" },
			startingSearch: { menu: HOST_MODULE },
		});
		// A menu that skips to results runs its query as its default search.
		expect(
			startingSearchRequest(
				withWorkflow(doc, "skipToResults"),
				HOST_MODULE,
				starting,
			),
		).toEqual({
			inputValues: { patient_name: "Nobody registered" },
			startingSearch: { menu: HOST_MODULE },
			defaultSearch: true,
		});
	});

	it("opens the form only on a run that finds the registered case", () => {
		const found: SearchResultsSnapshot = {
			rows: [],
			totalMatches: 2,
			primaryIds: ["amina", "new-case"],
		};
		const loaded = { kind: "data" as const, snapshot: found };
		expect(startingSearchOutcome(loaded, "new-case")).toBe(loaded);
		expect(startingSearchOutcome(loaded, "another-case")).toEqual({
			kind: "invalid-search",
			message: REGISTERED_CASE_NOT_FOUND,
		});
		const refused = { kind: "invalid-search" as const, message: "Changed." };
		expect(startingSearchOutcome(refused, "new-case")).toBe(refused);
	});

	it("runs the search again only where Web Apps goes on past it to a created case", () => {
		const reruns = [];
		for (const platform of ["web-apps", "android"] as const)
			for (const created of [true, false])
				for (const listed of [true, false])
					if (
						registrationReturnSearchesFromStart({ platform, created, listed })
					)
						reruns.push({ platform, created, listed });
		expect(reruns).toEqual([
			{ platform: "web-apps", created: true, listed: true },
		]);
	});
});

describe("the registration a menu offers after an empty Search", () => {
	/** The fixture's registration with its name no longer read from the
	 *  Search, so the form reads nothing of it. */
	function registrationReadingNothing(): BlueprintDoc {
		const doc = noMatchesDoc();
		const name = doc.fields[NAME_FIELD];
		if (name?.kind !== "text")
			throw new Error("The fixture's name is missing.");
		const { default_value: _read, ...unread } = name;
		return editDoc(doc, (draft) => {
			draft.fields[NAME_FIELD] = unread;
		});
	}

	it("opens on its own menu's empty response whether or not it reads it", () => {
		for (const doc of [noMatchesDoc(), registrationReadingNothing()]) {
			expect(afterEmptySearchRegistrationFormOf(doc, HOST_MODULE)).toBe(
				REGISTER_FORM,
			);
			expect(
				formSearchFrames({
					doc,
					formUuid: REGISTER_FORM,
					moduleUuid: HOST_MODULE,
					direct: false,
					standingSearches: { [HOST_MODULE]: typed },
					returnMenu: undefined,
					startingRun: { kind: "none" },
				}),
			).toEqual({
				references: [
					{
						menu: HOST_MODULE,
						submission: "maya",
						resultReceipt: "maya-response",
					},
				],
				replays: [],
				returns: [],
			});
		}
		// The second document's form reads nothing of the Search itself.
		expect(
			formSearchReads(registrationReadingNothing(), REGISTER_FORM, HOST_MODULE)
				.size,
		).toBe(0);
	});
});
