// A form of a search-first module reads what the search found as the entry
// opened it: a device's session keeps its query step, and Preview's form keeps
// the snapshot it opened with. Every step of an App Test's entry, and its
// submission, read that one snapshot, even when the records the search reads
// change in between; a new entry reads the search again.
//
// The isolated store is replaced by a controlled one whose search population
// grows between steps; the session's own composition reads it.

import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap } from "@/lib/case-store";
import { lookupTableIdSchema, simpleSearchInputDef } from "@/lib/domain";
import {
	dateLiteral,
	gt,
	ifExpr,
	literal,
	term,
	today,
} from "@/lib/domain/expression";
import {
	instanceReadsDoc,
	reads,
	searchResults,
	withCalculate,
} from "@/lib/domain/expression/__tests__/instanceReadsFixture";
import { resolveAppLanguage } from "@/lib/domain/localization";
import {
	TEST_ANDROID_DEVICE_ID,
	WEB_APPS_RULES,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { serverPreviewDevice } from "@/lib/preview/engine/previewDevice";
import { previewAsMe } from "../../engine/identity";
import { previewLookupData } from "../../engine/lookupEvaluation";
import { evaluateSearchSnapshot } from "../../engine/searchEvaluation";
import type { AppTestContext } from "../context";
import { appTestHistoryEntry } from "../navigation";
import { prepareAppTestRecords } from "../records";
import { advanceAppTest } from "../run";
import type { AppTestSessionState } from "../types";

function patient(caseId: string) {
	return {
		case_id: caseId,
		app_id: "app-1",
		case_type: "patient",
		owner_id: "worker",
		case_name: caseId,
		status: "open",
		opened_on: new Date("2026-08-01T00:00:00.000Z"),
		modified_on: new Date("2026-08-02T00:00:00.000Z"),
		closed_on: null,
		external_id: null,
		properties: { district: "north" },
	};
}

function journey() {
	const doc = withCalculate(instanceReadsDoc(), reads.found, {
		kind: "count",
		via: searchResults(),
	});
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (identity === null) throw new Error("The fixture has no worker.");
	const population = [patient("p1")];
	let searchReads = 0;
	const store = {
		query: async () => {
			searchReads += 1;
			return population.map((row) => ({ ...row }));
		},
		count: async () => population.length,
		querySearchResults: async () => {
			searchReads += 1;
			return {
				rows: population.map((row) => ({ ...row, calculated: {} })),
				primaryCount: population.length,
				totalRows: population.length,
				offset: 0,
			};
		},
		readFlatCloseSelection: async () => {
			throw new Error("Unexpected flat close.");
		},
		queryAutomaticSelection: async () => {
			throw new Error("Unexpected automatic selection.");
		},
		queryGrouped: async () => {
			throw new Error("The search read is not grouped.");
		},
		readCaseDatabasePatch: async () => ({ rows: [], indices: [] }),
		readPhysicalCaseLinks: async () => {
			throw new Error("The search read uses no received-ID aliases.");
		},
		// The server's result instance: the search's records, read once a search.
		readSearchResultInstance: async () => {
			searchReads += 1;
			const rows = population.map((row) => ({ ...row }));
			return {
				rows,
				indices: [],
				primaryIds: rows.map((row) => row.case_id),
			};
		},
	};
	const language = resolveAppLanguage(doc.localization, undefined);
	const context = {
		language,
		clock: { timeZone: "UTC", today: "2026-08-03" },
		locations: [],
		testPlaceIds: [],
		testAssignmentPersonaIds: [],
		doc: doc,
		store,
		identity,
		caseTypeSchemas: buildCaseTypeMap(doc),
		restoreScope: { ownerIds: ["worker"] },
		device: serverPreviewDevice({
			platform: "web-apps",
			appLanguage: "en",
			androidDeviceId: TEST_ANDROID_DEVICE_ID,
		}),
		rules: WEB_APPS_RULES,
		lookup: previewLookupData({
			projectRevision: "0",
			definitions: [],
			rowsByTable: new Map(),
		}),
	} as unknown as AppTestContext;
	const entryCases = { rows: [patient("p1")], indices: [] };
	const state = {
		language,
		platform: "web-apps",
		androidDeviceId: TEST_ANDROID_DEVICE_ID,
		personaUuid: null,
		screen: {
			kind: "form",
			moduleUuid: reads.find,
			formUuid: reads.checkIn,
			caseIds: ["p1"],
			entryCases,
		},
		history: [
			appTestHistoryEntry(
				{ kind: "records", moduleUuid: reads.find, searchAnswers: [] },
				{},
			),
		],
		selections: {},
		deviceCases: entryCases,
	} as unknown as AppTestSessionState;
	return {
		context,
		state,
		scope: {
			appId: "app-1",
			actorUserId: "worker",
			projectId: "project-1",
			role: "owner",
			blueprintSeq: 1,
			blueprintDigest: "digest",
		},
		grow: () => population.push(patient(`p${population.length + 1}`)),
		searchReads: () => searchReads,
	};
}

function found(state: AppTestSessionState) {
	if (state.screen.kind !== "form") throw new Error("The form closed.");
	return state.screen.searchResults?.totalMatches;
}

it.each([991, 992])(
	"checks Clear against the Search pane Web Apps opens at %i pixels",
	async (windowWidth) => {
		const { context, state, scope } = journey();
		const doc = editDoc(context.doc, (draft) => {
			draft.modules[reads.find].caseSearchConfig = {
				formsReadSearch: true,
				workflow: "skipToResults",
				searchOnClear: true,
			};
		});
		const submitted = [{ name: "district", value: "north" }];
		const { search, read } = await prepareAppTestRecords(
			{ ...context, doc, device: { ...context.device, windowWidth } },
			scope,
			{
				...state,
				screen: {
					kind: "records",
					moduleUuid: reads.find,
					visibleList: "results",
					searchAnswers: submitted,
				},
				history: [],
			},
			"clearSearch",
		);
		if (windowWidth === 991) {
			// Search again opens blank and suppresses the automatic query.
			expect(search.draftActive).toBe(false);
			expect(search.submitted).toBeUndefined();
			expect(read).toBeUndefined();
		} else {
			expect(search.draftActive).toBe(true);
			expect(search.submitted).toEqual(submitted);
		}
	},
);

it.each([
	{ offered: "Later", fields: 2, clear: true },
	{ offered: "Earlier", fields: 2, clear: false },
	// With one prompt, discarding its choice exhausts Core's opening passes.
	{ offered: "Earlier", fields: 1, clear: false },
])(
	"checks Clear against today's choices ($offered, $fields fields)",
	async ({ offered, fields, clear }) => {
		const { context, state, scope, searchReads } = journey();
		const doc = editDoc(context.doc, (draft) => {
			const menu = draft.modules[reads.find];
			menu.caseSearchConfig = {
				formsReadSearch: true,
				workflow: "skipToResults",
			};
			const list = menu.caseListConfig;
			const district = list?.searchInputs?.[0];
			if (!list || !district) throw new Error("Missing district prompt.");
			const name = simpleSearchInputDef(
				testUuid("starting-name"),
				"case_name",
				"Name",
				"select",
				"case_name",
				{
					options: {
						kind: "restored-case-names",
						tableId: lookupTableIdSchema.parse(
							"0199abcd-deaf-7000-a000-000000000001",
						),
						caseType: "patient",
					},
					default: ifExpr(
						gt(today(), dateLiteral("2000-01-01")),
						term(literal("Later")),
						term(literal("Earlier")),
					),
				},
			);
			list.searchInputs = fields === 1 ? [name] : [name, district];
		});
		const deviceCases = {
			...state.deviceCases,
			rows: state.deviceCases.rows.map((row) => ({
				...row,
				case_name: offered,
			})),
		};
		// The held submission predates the cutoff. The App Test worker
		// evaluates Search again on its own clock.
		let previous: Awaited<ReturnType<typeof evaluateSearchSnapshot>>;
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(1999, 11, 31, 12) });
		try {
			previous = await evaluateSearchSnapshot(
				doc,
				{ moduleUuid: reads.find, promptObservations: "capture" },
				{ ...context, cases: deviceCases },
			);
		} finally {
			vi.useRealTimers();
		}
		expect(previous.hasSubmitted).toBe(true);
		expect(previous.displayedAnswers).toEqual(
			offered === "Earlier" ? [{ name: "case_name", value: offered }] : [],
		);
		const observed = await advanceAppTest(
			{ ...context, doc },
			scope,
			{
				...state,
				deviceCases,
				history: [],
				screen: {
					kind: "records",
					moduleUuid: reads.find,
					visibleList: "results",
					searchAnswers: previous.submitted,
					searchEntry: {
						draft: previous.draft,
						errors: {},
						defaultSearch: true,
						responseReplaced: true,
					},
				},
			},
			{ kind: "observe" },
		);
		expect(observed.observation.screen).toBe("results");
		expect(observed.state.screen).toMatchObject({
			searchAnswers: previous.submitted,
			searchEntry: { draft: previous.draft },
		});
		expect(searchReads()).toBe(1);
		if (clear) {
			expect(observed.observation.actions).toContain("clearSearch");
			const cleared = await advanceAppTest(
				{ ...context, doc },
				scope,
				observed.state,
				{ kind: "clearSearch" },
			);
			expect(cleared.observation.screen).toBe("search");
		} else {
			expect(observed.observation.actions).not.toContain("clearSearch");
		}
	},
);

it("reads the search once for the whole entry, and again for a new one", async () => {
	const { context, state, scope, grow, searchReads } = journey();
	const opened = await advanceAppTest(context, scope, state, {
		kind: "observe",
	});
	expect(found(opened.state)).toBe(1);

	grow();
	const answered = await advanceAppTest(context, scope, opened.state, {
		kind: "answer",
		answers: [{ path: "name", value: "Ada" }],
	});
	const observed = await advanceAppTest(context, scope, answered.state, {
		kind: "observe",
	});
	expect(found(observed.state)).toBe(1);
	expect(searchReads()).toBe(1);

	// Going Back to the form from a later screen opens a new entry.
	const reopened = await advanceAppTest(
		context,
		scope,
		{
			...observed.state,
			screen: { kind: "home" },
			history: [
				...observed.state.history,
				appTestHistoryEntry(observed.state.screen, observed.state.selections),
			],
		},
		{ kind: "back" },
	);
	expect(found(reopened.state)).toBe(2);
	expect(searchReads()).toBe(2);
});
