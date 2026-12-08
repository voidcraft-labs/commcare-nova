// The search a form runs past a registration's return, on the server that
// keeps its response (`loadSearchResultsSnapshotAction` with
// `startingSearch`), and the menu's default search it is on a menu that skips
// to results. Formplayer runs a default search with no prompt's answer and
// past a prompt's error (`MenuSessionRunnerService.doQuery` with
// `isDefaultSearch`, `RemoteQuerySessionManager.getRawQueryParams(true)`),
// for the list the menu opens on and for the replay alike; on a menu that
// opens on its search, the prompts' starting values narrow the run and a
// prompt's error stops it.

import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap, withProjectContext } from "@/lib/case-store";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { setPreviewSearchSettings } from "@/lib/deployment/previewSearchSettings";
import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import { simpleSearchInputDef } from "@/lib/domain";
import { input, literal, term } from "@/lib/domain/expression";
import { resolvePreviewSearchFacts } from "../../searchSettings";
import {
	loadCasesAction,
	loadSearchResultsSnapshotAction,
} from "../caseDataBinding";
import { webAppsDevice } from "./fixtures/previewDevices";

const ACTOR = "starting-search-worker";
const PROJECT = "starting-search-project";
const APP = "starting-search-app";
const LOCAL = { kind: "local" } as const;
const SESSION = "starting-search-session";
vi.mock("@/lib/auth-utils", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({
		user: { id: ACTOR, name: "Amara", email: "amara@dimagi.com" },
		session: { id: SESSION },
	}),
}));
vi.mock("../caseDataBindingTelemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("../caseDataBindingTelemetry")>()),
	reportUnexpectedActionError: (_action: string, error: unknown) => {
		throw error;
	},
}));
const h = setupAppStateTestDb("preview_starting_search_", {
	authSchema: "migrated",
	poolMax: 4,
});

const NAME = testUuid("starting-search-name");
const VILLAGE = testUuid("starting-search-village");
const RERUN_REFUSED = {
	kind: "invalid-search",
	message:
		"The search that supplied this form changed. You can run Search again to open it.",
};

/** A menu whose forms read the search: a name field that starts with a
 *  name no patient holds, and a required village field with no starting
 *  value. Visit reads both the answer and what the search found. */
async function seedMenu(workflow: "skipToResults" | undefined) {
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${SESSION}, ${SESSION}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	const doc = buildDoc({
		appId: APP,
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "village", label: "Village", data_type: "text" }],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseSearchConfig: {
					formsReadSearch: true,
					...(workflow && { workflow }),
				},
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [
						simpleSearchInputDef(NAME, "name", "Name", "text", "case_name", {
							default: term(literal("Nobody registered")),
						}),
						simpleSearchInputDef(
							VILLAGE,
							"village",
							"Village",
							"text",
							"village",
							{ required: {} },
						),
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [
							f({
								id: "searched_name",
								kind: "hidden",
								calculate: term(input(NAME)),
							}),
						],
					},
				],
			},
		],
	});
	await h.seedAppWithBlueprint(doc, {
		id: APP,
		owner: ACTOR,
		projectId: PROJECT,
	});
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.applySchemaChange({
		appId: APP,
		caseType: "patient",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	for (const name of ["Amina", "Beatriz"])
		await store.insert({
			appId: APP,
			row: {
				case_id: name,
				case_type: "patient",
				case_name: name,
				properties: { village: "north" },
			},
		});
	const saved = await setPreviewSearchSettings(
		{ appId: APP, projectId: PROJECT },
		ACTOR,
		LOCAL,
		"0",
		{
			maximum: 500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (saved.kind !== "saved")
		throw new Error(`Search settings refused: ${saved.kind}`);
	const revision = resolvePreviewSearchFacts(saved.catalog, LOCAL).revision;
	const moduleUuid = doc.moduleOrder[0];
	const request = {
		appId: APP,
		caseType: "patient",
		moduleUuid,
		formUuid: doc.formOrder[moduleUuid][0],
		blueprint: toRscSerializableDoc(doc),
		caseListConfig: doc.modules[moduleUuid].caseListConfig,
		device: {
			...webAppsDevice(),
			searchConfiguration: { target: LOCAL, revision },
		},
		// The Search screen's starting values: the village has none.
		inputValues: { name: "Nobody registered" },
	};
	return { moduleUuid, request };
}

it("runs a skip-to-results menu's search from its start as its default search", async () => {
	const { moduleUuid, request } = await seedMenu("skipToResults");
	const started = await loadSearchResultsSnapshotAction({
		...request,
		startingSearch: { menu: moduleUuid },
		defaultSearch: true,
	});
	if (started.kind !== "data" || !started.keptFrame)
		throw new Error(JSON.stringify(started));
	// The empty required village stops nothing. The name's filter reads the
	// Search screen's answers, which hold its starting value, so it still
	// narrows the run; the form reads that answer.
	expect(started.snapshot).toMatchObject({
		totalMatches: 0,
		primaryIds: [],
		formSearchAnswers: [["name", "Nobody registered"]],
	});
	// The menu's query is its default search, so a run from the start that
	// is not one is not the search Web Apps runs, even with every prompt
	// answered.
	expect(
		await loadSearchResultsSnapshotAction({
			...request,
			inputValues: { name: "Nobody registered", village: "north" },
			startingSearch: { menu: moduleUuid },
		}),
	).toEqual(RERUN_REFUSED);
	// The list the menu opens on runs the same default search, and a search
	// the worker presses checks every prompt.
	const list = (defaultSearch: boolean) =>
		loadCasesAction({
			...request,
			search: true,
			...(defaultSearch && { defaultSearch }),
			searchSubmission: crypto.randomUUID(),
			page: { offset: 0, limit: 10 },
		});
	// It runs past the empty village and finds no one by the starting name.
	expect(await list(true)).toMatchObject({
		kind: "empty",
		searchMatchCount: 0,
	});
	expect(await list(false)).toMatchObject({
		kind: "invalid-search",
		repair: "inputs",
	});
});

it("runs a search-first menu's search from its start with its starting values and checks", async () => {
	const { moduleUuid, request } = await seedMenu(undefined);
	expect(
		await loadSearchResultsSnapshotAction({
			...request,
			startingSearch: { menu: moduleUuid },
			defaultSearch: true,
		}),
	).toEqual(RERUN_REFUSED);
	// The required village has no starting value, so Formplayer runs no
	// query (`doQuery` with errors and no default search).
	expect(
		await loadSearchResultsSnapshotAction({
			...request,
			startingSearch: { menu: moduleUuid },
		}),
	).toMatchObject({ kind: "invalid-search" });
	const answered = await loadSearchResultsSnapshotAction({
		...request,
		inputValues: { name: "Nobody registered", village: "north" },
		startingSearch: { menu: moduleUuid },
	});
	if (answered.kind !== "data") throw new Error(JSON.stringify(answered));
	// The starting name narrows the run: no patient holds it.
	expect(answered.snapshot).toMatchObject({ totalMatches: 0, rows: [] });
});
