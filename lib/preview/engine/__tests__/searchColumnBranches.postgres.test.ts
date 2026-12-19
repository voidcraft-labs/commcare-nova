import { findAll } from "domutils";
import { parseDocument } from "htmlparser2";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import * as caseStore from "@/lib/case-store";
import { PostgresCaseStore } from "@/lib/case-store/postgres/store";
import { compileCczParts } from "@/lib/commcare/compileParts";
import { expandDoc } from "@/lib/commcare/expander";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { setPreviewSearchSettings } from "@/lib/deployment/previewSearchSettings";
import { columnContentSnapshot } from "@/lib/doc/caseListColumnMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import {
	type BlueprintDoc,
	type CaseListConfig,
	calculatedColumn,
	caseSortDistanceValue,
	columnSort,
	NAMED_TILE_SLOTS,
	NEW_APP_SETTINGS,
	plainColumn,
	simpleSearchInputDef,
	startsWithMode,
} from "@/lib/domain";
import {
	concat,
	count,
	dateCoerce,
	dateLiteral,
	type Expression,
	eq,
	gt,
	ifExpr,
	input,
	literal,
	prop,
	term,
} from "@/lib/domain/expression";
import { createLookupTable, getLookupDefinitions } from "@/lib/lookup/service";
import { continueAppTest, startAppTest } from "../../app-tests/service";
import type { AppTestAction } from "../../app-tests/types";
import {
	caseListSortOptions,
	LIST_ORDER,
	pickCaseListSort,
} from "../../caseListSortMenu";
import { projectCalculatedValue } from "../../columnDisplay";
import { resolvePreviewSearchFacts } from "../../searchSettings";
import { loadCaseDataAction, loadCasesAction } from "../caseDataBinding";
import type { SearchResultDetailOpening } from "../caseDataBindingTypes";
import { previewWorkerCaseListOrderPlan } from "../caseListOrder";
import type { DeviceJournal } from "../deviceJournal";
import { resolveAuthorizedPreviewContext } from "../previewAuthorization";
import type { PreviewDevice } from "../previewDevice";
import { searchForBlankKey } from "../runtimeBindings";
import { openingCarryScope } from "../signedFormOpening";
import {
	ANDROID_RULES,
	androidDevice,
	webAppsDevice,
} from "./fixtures/previewDevices";

const appId = "search-branch-app";
const actorUserId = "search-worker";
const projectId = "search-project";
const scope = { appId, actorUserId, projectId };
const sessionId = "search-branch-session";
const target = { kind: "local" } as const;
const h = setupAppStateTestDb("search_branches_", {
	authSchema: "migrated",
	poolMax: 4,
});
vi.mock("@/lib/auth-utils", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({
		user: { id: actorUserId, name: "Amara", email: "amara@dimagi.com" },
		session: { id: sessionId },
	}),
}));

const status = testUuid("search-branch-status");
const hidden = testUuid("search-branch-hidden");
const extra = testUuid("search-branch-extra");
const ordinary = testUuid("search-branch-ordinary");
const otherWorker = testUuid("search-branch-other-worker");

async function people(
	platform: "android" | "web-apps",
	calculation?: Expression,
) {
	const name = prop("person", "case_name");
	// Only Ben would fail the local calculation. The worker can reach him
	// only through Search, which supplies a different formula.
	const local = ifExpr(
		eq(name, literal("Ben")),
		{ kind: "call", fn: "count-selected", args: [term(literal(5))] },
		term(literal("local")),
	);
	const hits = count({ kind: "cases", source: "search-results", where: [] });
	const list = caseListConfig([{ field: "case_name", header: "Name" }]);
	const fixture = buildDoc({
		appId,
		appSettings:
			platform === "web-apps"
				? { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" }
				: NEW_APP_SETTINGS,
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				name: "People",
				caseType: "person",
				...(platform === "android" && {
					caseSearchConfig: { formsReadSearch: true as const },
				}),
				caseListConfig: {
					columns: [
						...list.columns,
						{
							...calculatedColumn(status, "Status", local),
							...(calculation === undefined && {
								sort: columnSort("desc", 0),
							}),
							searchResultCalculation: {
								expression:
									calculation ?? concat(term(name), term(literal(" / ")), hits),
							},
						},
						{
							...calculatedColumn(extra, "Matches", local, {
								notOnList: true,
								visibleInList: false,
							}),
							searchResultCalculation: {
								expression: concat(term(literal("Found ")), hits),
							},
						},
						{
							// A hidden field on the list still supplies Quick Filter.
							...calculatedColumn(hidden, "Filter", local, {
								visibleInList: false,
								visibleInDetail: false,
							}),
							searchResultCalculation: {
								expression: concat(term(literal("Index ")), hits),
							},
						},
						calculatedColumn(ordinary, "Record", term(name)),
					],
					listColumnOrder: [
						...list.listColumnOrder,
						status,
						extra,
						hidden,
						ordinary,
					],
					detailColumnOrder: [
						...list.detailColumnOrder,
						status,
						extra,
						hidden,
						ordinary,
					],
					searchInputs: [
						simpleSearchInputDef(
							testUuid("search-branch-name"),
							"person_name",
							"Name",
							"text",
							"case_name",
						),
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ id: "note", kind: "text" })],
					},
				],
			},
		],
	});
	const verdict = mutationCommitVerdict(
		fixture,
		[{ kind: "addPersona", persona: { uuid: otherWorker, name: "Kim" } }],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	const doc = verdict.nextDoc;
	const moduleUuid = doc.moduleOrder[0];
	const config = doc.modules[moduleUuid].caseListConfig;
	await h.seedProjectMember(actorUserId, projectId, "owner");
	await h.seedAppWithBlueprint(doc, {
		id: appId,
		owner: actorUserId,
		projectId,
	});
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${sessionId}, ${sessionId}, ${actorUserId}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	await sql`INSERT INTO cases (app_id, project_id, case_id, case_type, case_name, status, owner_id, properties)
		VALUES (${appId}, ${projectId}, 'a-zoe', 'person', 'Zoe', 'open', ${actorUserId}, '{}'),
			(${appId}, ${projectId}, 'z-ben', 'person', 'Ben', 'open', ${otherWorker}, '{}')`.execute(
		h.db(),
	);
	const saved = await setPreviewSearchSettings(
		{ appId, projectId },
		actorUserId,
		target,
		"0",
		{ propertyMatchers: { ignoredText: [], fuzzyProperties: [] } },
	);
	if (saved.kind !== "saved") throw new Error(JSON.stringify(saved));
	const request = {
		appId,
		caseType: "person",
		moduleUuid,
		blueprint: toRscSerializableDoc(doc),
		caseListConfig: config,
		page: { offset: 0, limit: 1 },
		device: {
			...(platform === "android" ? androidDevice() : webAppsDevice()),
			searchConfiguration: {
				target,
				revision: resolvePreviewSearchFacts(saved.catalog, target).revision,
			},
		},
	};
	const detail = (
		id: string,
		opening?: SearchResultDetailOpening,
		journal?: DeviceJournal,
		viewerTimeZone?: string,
	) =>
		loadCaseDataAction(
			appId,
			"person",
			id,
			0,
			config,
			undefined,
			viewerTimeZone,
			undefined,
			undefined,
			true,
			undefined,
			request.blueprint,
			moduleUuid,
			true,
			undefined,
			request.device,
			undefined,
			undefined,
			undefined,
			opening,
			journal,
		);
	return { request, detail, form: doc.formOrder[moduleUuid][0] };
}

async function countDeviceReads<T>(read: () => Promise<T>) {
	const restores = vi.spyOn(
		PostgresCaseStore.prototype,
		"readDeviceCaseDatabase",
	);
	const journals = vi.spyOn(
		PostgresCaseStore.prototype,
		"readSubmittedCaseDatabaseJournal",
	);
	try {
		return {
			result: await read(),
			restores: restores.mock.calls.length,
			journals: journals.mock.calls.length,
		};
	} finally {
		journals.mockRestore();
		restores.mockRestore();
	}
}

it("orders Android Search results and opens Details with the same pending device cases in the worker's time zone", async () => {
	const name = prop("person", "case_name");
	const pending = count({
		kind: "cases",
		source: "casedb",
		where: [
			eq({ kind: "case-row-type" }, { kind: "case-type", caseType: "person" }),
			eq(name, literal("Pending Zoe")),
			eq(
				dateCoerce(term(prop("person", "last_modified"))),
				dateLiteral("2026-01-01"),
			),
		],
	});
	const { request, detail, form } = await people(
		"android",
		ifExpr(
			eq(name, literal("Zoe")),
			ifExpr(gt(pending, literal(0)), term(literal("A")), term(literal("Z"))),
			term(literal("M")),
		),
	);
	const context = await resolveAuthorizedPreviewContext({
		appId,
		device: request.device,
		required: "view",
		workerSession: true,
	});
	if (context.kind !== "ready" || !context.sessionId)
		throw new Error("The preview worker could not open the app.");
	const stored = await context.store.readCaseDatabasePatch({
		appId,
		caseIds: ["a-zoe"],
	});
	const previewRun = crypto.randomUUID();
	const journal = {
		run: previewRun,
		generation: crypto.randomUUID(),
		last: crypto.randomUUID(),
	};
	const receipt = {
		openingCarryScope: openingCarryScope({
			app: appId,
			project: projectId,
			actor: actorUserId,
			session: context.sessionId,
			worker: context.identity.ownerId,
			persona: null,
			device: context.device,
			run: previewRun,
			journalGeneration: journal.generation,
		}),
		primaryCaseIds: ["a-zoe"],
		createdChildren: [],
		operations: [],
		caseDatabasePatch: {
			...stored,
			rows: stored.rows.map((row) => ({
				...row,
				case_name: "Pending Zoe",
				modified_on: new Date("2026-01-02T03:00:00Z"),
				deviceLocalModifiedOn: true,
				deviceDiffersFromRestore: true,
			})),
		},
	};
	await sql`INSERT INTO form_submission_intents
		(app_id, project_id, created_by, entry_key, form_uuid, app_mutation_seq, request_digest, result, device_journal_order)
		VALUES (${appId}, ${projectId}, ${actorUserId}, ${journal.last}, ${form}, 0, ${"0".repeat(64)}, ${JSON.stringify(receipt)}::jsonb, 1)`.execute(
		h.db(),
	);
	const search = {
		...request,
		previewRun,
		viewerTimeZone: "America/New_York",
		search: true,
		inputValues: {},
		sortChoice: {
			picks: [{ column: status, reversed: false }],
			thenListOrder: true,
		},
	};
	// The receipt is invisible after Sync and to another generation.
	for (const deviceJournal of [
		undefined,
		{ ...journal, generation: crypto.randomUUID() },
	]) {
		expect(await loadCasesAction({ ...search, deviceJournal })).toMatchObject({
			kind: "rows",
			totalCount: 2,
			rows: [
				{
					case_id: "z-ben",
					heldOnDevice: false,
					calculated: { [status]: "M" },
				},
			],
		});
	}
	// The same edit is January 2 in UTC and January 1 in New York.
	// Only the latter puts Zoe's A ahead of Ben's M on a one-record page.
	expect(
		await loadCasesAction({
			...search,
			deviceJournal: journal,
			viewerTimeZone: "UTC",
		}),
	).toMatchObject({
		kind: "rows",
		totalCount: 2,
		rows: [{ case_id: "z-ben", calculated: { [status]: "M" } }],
	});
	const submission = crypto.randomUUID();
	const page = await countDeviceReads(() =>
		loadCasesAction({
			...search,
			searchSubmission: submission,
			deviceJournal: journal,
		}),
	);
	// Only the explicit device query sees the pending name. The selected
	// result, ordinary column and full Search count still come from HQ.
	const zoe = {
		case_id: "a-zoe",
		case_name: "Zoe",
		calculated: { [status]: "A", [ordinary]: "Zoe" },
	};
	expect(page.result).toMatchObject({
		kind: "rows",
		totalCount: 2,
		rows: [zoe],
	});
	expect(page).toMatchObject({ restores: 1, journals: 1 });
	if (page.result.kind !== "rows" || !page.result.resultDetailReceipt)
		throw new Error("Search needs a signed Details opening.");
	const opening = {
		receipt: page.result.resultDetailReceipt,
		submission,
		previewRun,
	};
	const details = await countDeviceReads(() =>
		detail("a-zoe", opening, journal, search.viewerTimeZone),
	);
	expect(details).toMatchObject({
		result: { kind: "row", row: zoe },
		restores: 1,
		journals: 1,
	});
	expect(
		await detail("a-zoe", opening, undefined, search.viewerTimeZone),
	).toMatchObject({
		kind: "row",
		row: { calculated: { [status]: "Z" } },
	});
});

it.each(["android", "web-apps"] as const)(
	"evaluates only the chosen formula in Search results and Details on %s",
	async (platform) => {
		const { request, detail } = await people(platform);
		const { moduleUuid } = request;
		// Both menus open on Search. Even a case we hold is a Search
		// result, with its own roster and signed Details opening.
		const previewRun = crypto.randomUUID();
		const heldSubmission = crypto.randomUUID();
		const held = await loadCasesAction({
			...request,
			search: true,
			searchSubmission: heldSubmission,
			previewRun,
			inputValues: { person_name: "Zoe" },
		});
		const zoe = { [status]: "Zoe / 1", [ordinary]: "Zoe" };
		expect(held).toMatchObject({
			kind: "rows",
			totalCount: 1,
			rows: [
				{
					case_id: "a-zoe",
					heldOnDevice: true,
					calculated: { ...zoe, [hidden]: "Index 1" },
				},
			],
		});
		if (held.kind !== "rows" || !held.resultDetailReceipt)
			throw new Error("The held result needs a signed Details opening.");
		const heldOpening = {
			receipt: held.resultDetailReceipt,
			submission: heldSubmission,
			previewRun,
		};
		expect(await detail("a-zoe", heldOpening)).toMatchObject({
			kind: "row",
			row: { calculated: { ...zoe, [extra]: "Found 1" } },
		});
		const submission = crypto.randomUUID();
		const results = await loadCasesAction({
			...request,
			search: true,
			searchSubmission: submission,
			previewRun,
			inputValues: { person_name: "Ben" },
		});
		const common = { [status]: "Ben / 1", [ordinary]: "Ben" };
		const found = { ...common, [hidden]: "Index 1" };
		const selected = { ...common, [extra]: "Found 1" };
		expect(results).toMatchObject({
			kind: "rows",
			rows: [{ case_id: "z-ben", heldOnDevice: false, calculated: found }],
		});
		if (results.kind !== "rows" || !results.resultDetailReceipt)
			throw new Error("Search needs a signed Details opening.");
		const opening = {
			receipt: results.resultDetailReceipt,
			submission,
			previewRun,
		};
		const details = await countDeviceReads(() =>
			detail("z-ben", opening, { run: previewRun, last: crypto.randomUUID() }),
		);
		expect(details).toMatchObject({
			result: { kind: "row", row: { calculated: selected } },
			restores: 0,
			journals: 0,
		});
		// The authored descending sort uses the Results value. The saved
		// alternative would fail on Ben before it could order either row.
		expect(
			await loadCasesAction({ ...request, search: true, inputValues: {} }),
		).toMatchObject({
			kind: "rows",
			totalCount: 2,
			rows: [{ case_id: "a-zoe", calculated: { [status]: "Zoe / 2" } }],
		});
		if (platform === "android") {
			// The worker can switch to ascending order.
			const sorted = await loadCasesAction({
				...request,
				search: true,
				inputValues: {},
				sortChoice: {
					picks: [{ column: status, reversed: true }],
					thenListOrder: true,
				},
			});
			expect(sorted).toMatchObject({
				kind: "rows",
				totalCount: 2,
				rows: [{ case_id: "z-ben", calculated: { [status]: "Ben / 2" } }],
			});
		}

		let current = await startAppTest(scope, {
			requestId: "search-branch-start",
			expectedBlueprintSeq: 0,
			input: {
				platform,
				searchTarget: target,
				purpose: "Open the Search result without evaluating its local formula",
				scenario: {
					records: [{ id: "z-ben", caseType: "person", name: "Ben" }],
				},
				owners: [
					{
						recordId: "z-ben",
						owner: { kind: "persona", personaUuid: otherWorker },
					},
				],
			},
		});
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				expectedStep: current.step,
				requestId: `branch-step-${current.step}`,
				action,
			});
			return current.observation;
		};
		try {
			if (platform === "android") await step({ kind: "continue" });
			expect(await step({ kind: "menu", moduleUuid })).toMatchObject({
				screen: "search",
			});
			expect(
				await step({
					kind: "search",
					answers: [{ name: "person_name", value: "Ben" }],
				}),
			).toMatchObject({
				screen: "results",
				results: { rows: [{ case_id: "z-ben", calculated: found }] },
			});
			expect(await step({ kind: "select", caseIds: ["z-ben"] })).toMatchObject({
				screen: "details",
				record: { calculated: selected },
			});
		} finally {
			await step({ kind: "finish" });
		}
	},
	15_000,
);

it("reports a decoded NUL in Android Search with or without sorting and records the App Test refusal", async () => {
	const { request } = await people("android", {
		kind: "call",
		fn: "json-property",
		args: [term(prop("person", "case_name")), term(literal("a"))],
	});
	// The case itself holds only printable characters. The Results
	// calculation reads the escaped value from it after Search returns.
	const name = '{"a":"Ben\\u0000"}';
	await sql`UPDATE cases SET case_name = ${name}
		WHERE app_id = ${appId} AND case_id = 'z-ben'`.execute(h.db());
	const search = { ...request, search: true, inputValues: {} };
	const refusal = {
		kind: "data-refused",
		reason: { kind: "search-result-nul" },
	};
	expect(await loadCasesAction(search)).toMatchObject(refusal);
	expect(
		await loadCasesAction({
			...search,
			sortChoice: {
				picks: [{ column: status, reversed: false }],
				thenListOrder: true,
			},
		}),
	).toMatchObject(refusal);
	expect(
		await loadCasesAction({ ...search, inputValues: { person_name: "Zoe" } }),
	).toMatchObject({ kind: "rows", rows: [{ calculated: { [status]: "" } }] });

	let current = await startAppTest(scope, {
		requestId: "nul-start",
		expectedBlueprintSeq: 0,
		input: {
			platform: "android",
			searchTarget: target,
			purpose:
				"Open Search results with a null character in a calculated column",
			scenario: { records: [{ id: "z-ben", caseType: "person", name }] },
			owners: [
				{
					recordId: "z-ben",
					owner: { kind: "persona", personaUuid: otherWorker },
				},
			],
		},
	});
	try {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: "nul-search",
			expectedStep: current.step,
			actions: [
				{ action: { kind: "continue" } },
				{ action: { kind: "menu", moduleUuid: request.moduleUuid } },
				{ action: { kind: "search", answers: [] } },
			],
		});
		expect(current).toMatchObject({
			stopped: { index: 2 },
			observation: {
				completed: false,
				error: expect.stringContaining("null character"),
			},
		});
	} finally {
		await continueAppTest(scope, {
			testId: current.testId,
			requestId: "nul-finish",
			expectedStep: current.step,
			action: { kind: "finish" },
		});
	}
}, 15_000);

it("sorts by a mixed Search value before paging and keeps it in Web Apps Details", async () => {
	const home = testUuid("search-home");
	const fixture = buildDoc({
		appId,
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		caseTypes: [
			{
				name: "person",
				properties: [
					{ name: "district", label: "District", data_type: "text" },
				],
			},
		],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: {
					columns: [
						plainColumn(testUuid("search-name"), "case_name", "Name", {
							sort: columnSort("asc", 1),
						}),
						{
							...calculatedColumn(status, "Status", term(literal("Local"))),
							sort: columnSort("asc", 0),
							searchResultCalculation: {
								expression: ifExpr(
									eq(prop("person", "case_name"), literal("Ada")),
									term(input(home)),
									term(literal(1)),
								),
							},
						},
					],
					searchInputs: [
						simpleSearchInputDef(home, "home", "Home", "text", "district", {
							mode: startsWithMode(),
						}),
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ id: "note", kind: "text" })],
					},
				],
			},
		],
	});
	const verdict = mutationCommitVerdict(
		fixture,
		[],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	const doc = verdict.nextDoc;
	const { request, records, page, openDetail } = await pagedPeople(
		doc,
		"Ada",
		webAppsDevice(),
		{ home: "West" },
	);
	// Both ID and Name put Ada first. The submitted text sorts after
	// all 50 numeric branches, which use Name to break their ties.
	const [ada, ...others] = records.map(({ id }) => id);
	const first = await page(0);
	if (first.kind !== "rows") throw new Error(JSON.stringify(first));
	expect(first.totalCount).toBe(51);
	expect(first.rows).toMatchObject(
		others.map((case_id) => ({ case_id, calculated: { [status]: "1" } })),
	);
	const second = await page(50);
	if (second.kind !== "rows") throw new Error(JSON.stringify(second));
	if (!second.resultDetailReceipt)
		throw new Error("Page two needs a signed Details opening.");
	expect(second.rows).toMatchObject([{ case_id: ada }]);
	const west = { kind: "value", text: "West" };
	expect(projectCalculatedValue(second.rows[0].calculated[status])).toEqual(
		west,
	);
	const detail = await openDetail(ada, second.resultDetailReceipt);
	if (detail.kind !== "row") throw new Error(JSON.stringify(detail));
	expect(detail.row.case_id).toBe(ada);
	expect(projectCalculatedValue(detail.row.calculated[status])).toEqual(west);

	const { moduleUuid } = request;
	const step = await pagedSearchJourney(
		"web-apps",
		records,
		"Read the submitted district on page two and in Details",
	);
	const cells = (text: string) =>
		expect.arrayContaining([expect.objectContaining({ uuid: status, text })]);
	try {
		expect(await step({ kind: "menu", moduleUuid })).toMatchObject({
			screen: "search",
		});
		expect(
			await step({
				kind: "search",
				answers: [{ name: "home", value: "West" }],
			}),
		).toMatchObject({
			screen: "results",
			renderedResults: {
				rows: others.map((recordId) => ({ recordId, cells: cells("1") })),
			},
		});
		expect(await step({ kind: "page", offset: 50 })).toMatchObject({
			screen: "results",
			renderedResults: { rows: [{ recordId: ada, cells: cells("West") }] },
		});
		expect(await step({ kind: "select", caseIds: [ada] })).toMatchObject({
			screen: "details",
			record: { case_id: ada },
			fields: cells("West"),
		});
	} finally {
		await step({ kind: "finish" });
	}
}, 15_000);

async function pagedPeople(
	doc: BlueprintDoc,
	firstName: string,
	device: PreviewDevice,
	inputValues: Record<string, string>,
	districts?: readonly string[],
) {
	const [moduleUuid] = doc.moduleOrder;
	await h.seedProjectMember(actorUserId, projectId, "owner");
	await h.seedAppWithBlueprint(doc, {
		id: appId,
		owner: actorUserId,
		projectId,
	});
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${sessionId}, ${sessionId}, ${actorUserId}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	const records = Array.from({ length: districts?.length ?? 51 }, (_, i) => ({
		id: `person-${i}`,
		caseType: "person",
		name: i === 0 ? firstName : `B${String(i).padStart(2, "0")}`,
		// Reading the case property would give the whole district.
		properties: {
			district: districts?.[i] ?? (i === 1 ? "West Park" : "West End"),
		},
	}));
	await sql`INSERT INTO cases (app_id, project_id, case_id, case_type, case_name, status, owner_id, properties)
		SELECT ${appId}, ${projectId}, r.id, 'person', r.name, 'open', ${actorUserId}, r.properties
		FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS r(id text, name text, properties jsonb)`.execute(
		h.db(),
	);
	const saved = await setPreviewSearchSettings(
		{ appId, projectId },
		actorUserId,
		target,
		"0",
		{
			maximum: 500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (saved.kind !== "saved") throw new Error(JSON.stringify(saved));
	const request = {
		appId,
		caseType: "person",
		moduleUuid,
		blueprint: toRscSerializableDoc(doc),
		caseListConfig: doc.modules[moduleUuid].caseListConfig,
		device: {
			...device,
			searchConfiguration: {
				target,
				revision: resolvePreviewSearchFacts(saved.catalog, target).revision,
			},
		},
		search: true,
		inputValues,
		searchSubmission: crypto.randomUUID(),
		previewRun: crypto.randomUUID(),
	};
	const page = (offset: number) =>
		loadCasesAction({ ...request, page: { offset, limit: 50 } });
	const openDetail = (id: string, receipt: string) =>
		loadCaseDataAction(
			appId,
			"person",
			id,
			0,
			request.caseListConfig,
			undefined,
			undefined,
			undefined,
			undefined,
			true,
			undefined,
			request.blueprint,
			moduleUuid,
			true,
			undefined,
			request.device,
			undefined,
			undefined,
			undefined,
			{
				receipt,
				submission: request.searchSubmission,
				previewRun: request.previewRun,
			},
		);
	return { request, records, page, openDetail };
}

async function pagedSearchJourney(
	platform: "android" | "web-apps",
	records: Awaited<ReturnType<typeof pagedPeople>>["records"],
	purpose: string,
) {
	let current = await startAppTest(scope, {
		requestId: "mixed-search",
		expectedBlueprintSeq: 0,
		input: {
			platform,
			searchTarget: target,
			purpose,
			scenario: { records },
		},
	});
	return async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			expectedStep: current.step,
			requestId: `mixed-step-${current.step}`,
			action,
		});
		return current.observation;
	};
}

function inlineAnswerFormulas(doc: BlueprintDoc) {
	const runtimeTarget = {
		server: "production",
		domain: "search-branch",
		appId,
	} as const;
	const archive = compileCczParts(
		expandDoc(doc, { runtimeTarget }),
		doc.appName,
		doc,
		{ runtimeTarget },
	);
	const suite = parseDocument(archive.files["suite.xml"], { xmlMode: true });
	const details = findAll(
		(node) => node.name === "detail" && node.attribs.id === "m0_case_short",
		suite.children,
	);
	expect(details).toHaveLength(1);
	return findAll((node) => node.name === "xpath", details[0].children)
		.map((node) => node.attribs.function)
		.filter((formula) =>
			formula.includes("instance('search-input:results:inline')"),
		);
}

function sortedInlinePeople(
	mode: "ordinary" | "deferred sibling",
	distanceValue?: Expression,
) {
	const optimized = mode !== "ordinary";
	const distance = distanceValue !== undefined;
	const query = testUuid("inline-district");
	const expression = ifExpr(
		eq(prop("person", "case_name"), literal("Ada")),
		term(input(query)),
		distanceValue ?? term(literal(2)),
	);
	const fixture = buildDoc({
		appId,
		appSettings: distance
			? { ...NEW_APP_SETTINGS, runsOnlyOn: "android" }
			: NEW_APP_SETTINGS,
		caseTypes: [
			{
				name: "person",
				properties: [
					{ name: "district", label: "District", data_type: "text" },
				],
			},
		],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseSearchConfig: { formsReadSearch: true },
				caseListConfig: {
					...(optimized && { optimizations: true as const }),
					columns: [
						plainColumn(testUuid("inline-name"), "case_name", "Name"),
						{
							...calculatedColumn(status, "Status", term(literal(""))),
							searchResultCalculation: { expression, searchOnly: true },
						},
						{
							...calculatedColumn(ordinary, "Note", term(literal("Open"))),
							...(optimized && { loadBehavior: "defer" as const }),
						},
					],
					searchInputs: [
						simpleSearchInputDef(
							query,
							"query",
							"District",
							"text",
							"district",
							{ mode: startsWithMode() },
						),
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ id: "note", kind: "text" })],
					},
				],
			},
		],
	});
	const initial = mutationCommitVerdict(
		fixture,
		[],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!initial.ok) throw new Error(JSON.stringify(initial.findings));
	const [moduleUuid] = initial.nextDoc.moduleOrder;
	const sort = distance
		? columnSort("asc", 0, "first", undefined, "distance")
		: columnSort("asc", 0);
	const sorted = mutationCommitVerdict(
		initial.nextDoc,
		[{ kind: "updateColumn", moduleUuid, uuid: status, sortPatch: sort }],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!sorted.ok) throw new Error(JSON.stringify(sorted.findings));
	const doc = sorted.nextDoc;
	const column = doc.modules[moduleUuid].caseListConfig?.columns.find(
		(item) => item.uuid === status,
	);
	expect(column).toMatchObject({ expression, sort });
	expect(column).not.toHaveProperty("searchResultCalculation");
	// Both the template and its new sort read the very same inline answer.
	const original = inlineAnswerFormulas(initial.nextDoc);
	expect(original).toEqual([expect.stringContaining("[@name = 'query']")]);
	expect(inlineAnswerFormulas(doc)).toEqual([original[0], original[0]]);
	return doc;
}

const missingInlineAnswer =
	"<invalid xpath: The problem was located in $calculated_property:\nInstance referenced by instance(search-input:results:inline)/input/field has not been loaded>";

it.each(["ordinary", "deferred sibling"] as const)(
	"reads the sorted inline Search column with %s loading on Android",
	async (loading) => {
		const optimized = loading === "deferred sibling";
		const { request, records, page, openDetail } = await pagedPeople(
			sortedInlinePeople(loading),
			"Ada",
			androidDevice(),
			{ query: "West" },
		);
		const ada = records[0].id;
		// Ada comes first by ID, by Name and by a substituted blank. Only
		// sorting the real field puts her after the 50 numeric branches.
		expect(
			await loadCasesAction({
				...request,
				searchSubmission: crypto.randomUUID(),
				device: {
					...webAppsDevice(),
					searchConfiguration: request.device.searchConfiguration,
				},
				page: { offset: 50, limit: 50 },
			}),
		).toMatchObject({
			kind: "rows",
			totalCount: 51,
			rows: [{ case_id: ada, calculated: { [status]: "West" } }],
		});
		expect(
			await loadCasesAction({
				...request,
				searchSubmission: crypto.randomUUID(),
				inputValues: { query: "West Park" },
				page: { offset: 0, limit: 50 },
			}),
		).toMatchObject({
			kind: "rows",
			totalCount: 1,
			rows: [{ case_name: "B01", calculated: { [status]: "2" } }],
		});
		const refusal = {
			kind: "data-refused",
			reason: { kind: "search-answers-not-loaded" },
		};
		const first = await page(0);
		if (!optimized) expect(first).toMatchObject(refusal);
		else {
			if (first.kind !== "rows") throw new Error(JSON.stringify(first));
			expect(first.rows.map((row) => row.calculated[status])).toEqual(
				Array(50).fill("2"),
			);
			const second = await page(50);
			if (second.kind !== "rows" || !second.resultDetailReceipt)
				throw new Error("Page two needs a signed Details opening.");
			expect(second.rows).toMatchObject([
				{
					case_id: ada,
					calculated: { [status]: missingInlineAnswer },
					androidSearchCellErrors: [status],
				},
			]);
			// Details still use the ordinary reader.
			expect(await openDetail(ada, second.resultDetailReceipt)).toMatchObject(
				refusal,
			);
		}

		const step = await pagedSearchJourney(
			"android",
			records,
			"Find the person whose Status needs a Search answer",
		);
		const stopped = {
			completed: false,
			error: expect.stringContaining("didn’t receive the Search answers"),
		};
		try {
			await step({ kind: "continue" });
			expect(
				await step({ kind: "menu", moduleUuid: request.moduleUuid }),
			).toMatchObject({ screen: "search" });
			const result = await step({
				kind: "search",
				answers: [{ name: "query", value: "West" }],
			});
			if (!optimized) expect(result).toMatchObject(stopped);
			else {
				expect(result).toMatchObject({
					screen: "results",
					results: { totalCount: 51 },
				});
				expect(await step({ kind: "page", offset: 50 })).toMatchObject({
					screen: "results",
					renderedResults: {
						rows: [
							{
								recordId: ada,
								cells: expect.arrayContaining([
									expect.objectContaining({
										uuid: status,
										text: missingInlineAnswer,
									}),
								]),
							},
						],
					},
				});
				expect(await step({ kind: "select", caseIds: [ada] })).toMatchObject(
					stopped,
				);
			}
		} finally {
			await step({ kind: "finish" });
		}
	},
	15_000,
);

it("keeps coordinates and metres distinct in a sorted inline Search on Android", async () => {
	const { request } = await pagedPeople(
		sortedInlinePeople("deferred sibling", term(literal("1 2"))),
		"Ada",
		androidDevice(),
		{ query: "West" },
	);
	// The distance comparison reads the error as NaN, after every numeric
	// distance. The visible text still comes from the field's own template.
	const result = await loadCasesAction({
		...request,
		viewerLocation: { latitude: 1.01, longitude: 2, altitude: 0, accuracy: 5 },
		page: { offset: 49, limit: 2 },
	});
	const metres = caseSortDistanceValue(status);
	expect(result).toMatchObject({
		kind: "rows",
		totalCount: 51,
		pageOffset: 49,
		rows: [
			{ calculated: { [status]: "1 2", [metres]: "1112" } },
			{
				case_name: "Ada",
				calculated: {
					[status]: missingInlineAnswer,
					[metres]:
						"<invalid xpath: The problem was located in if($calculated_property = '', 2147483647, round(distance($calculated_property, here()))):\nInstance referenced by instance(search-input:results:inline)/input/field has not been loaded>",
				},
				androidSearchCellErrors: [status],
			},
		],
	});
});

it.each(["ordinary", "deferred sibling"] as const)(
	"handles a nonnumeric distance in a sorted inline Search with %s loading",
	async (loading) => {
		const point = ifExpr(
			eq(prop("person", "case_name"), literal("B01")),
			term(prop("person", "district")),
			term(literal("1 2")),
		);
		const { request } = await pagedPeople(
			sortedInlinePeople(loading, point),
			"Bea",
			androidDevice(),
			{ query: "West" },
		);
		const read = () =>
			loadCasesAction({
				...request,
				searchSubmission: crypto.randomUUID(),
				viewerLocation: {
					latitude: 1.01,
					longitude: 2,
					altitude: 0,
					accuracy: 5,
				},
				page: { offset: 49, limit: 2 },
			});
		const refusal = {
			kind: "data-refused",
			reason: { kind: "invalid-case-location" },
		};
		if (loading === "ordinary") {
			expect(await read()).toMatchObject(refusal);
			return;
		}
		const metres = caseSortDistanceValue(status);
		expect(await read()).toMatchObject({
			kind: "rows",
			totalCount: 51,
			pageOffset: 49,
			rows: [
				{ calculated: { [status]: "1 2", [metres]: "1112" } },
				{
					case_name: "B01",
					calculated: {
						[status]: "West Park",
						[metres]:
							"<invalid xpath: The problem was located in if($calculated_property = '', 2147483647, round(distance($calculated_property, here()))):\ndistance() function requires arguments containing numeric values only, but received arguments: West Park and 1.01 2.0 0.0 5.0>",
					},
					androidSearchCellErrors: [status],
				},
			],
		});
		// A single token fails GeoPointData's count check before numeric
		// conversion, so the optimized sort cannot catch it as an XPath error.
		await sql`UPDATE cases SET properties = jsonb_build_object('district', 'West')
			WHERE app_id = ${appId} AND project_id = ${projectId} AND case_id = 'person-1'`.execute(
			h.db(),
		);
		expect(await read()).toMatchObject(refusal);
	},
);

async function orderedPeople(
	scenario: "android" | "web-apps" | "android-roster" | "android-name-first",
	loading?:
		| "cache"
		| "defer"
		| "cache-and-defer"
		| "defer-sibling"
		| "cache-sibling",
	spelling: "bare" | "string" | "past-end" | "negative-index" = "bare",
) {
	const web = scenario === "web-apps";
	const nameFirst = scenario === "android-name-first";
	const branchName = nameFirst || loading === "cache" ? "Zulu" : "Ada";
	const name = prop("person", "case_name");
	const prompt = testUuid("sort-prompt");
	const answer = term(input(prompt));
	const hits = {
		kind: "cases" as const,
		source: "search-results" as const,
		where: [],
	};
	const expression = web
		? ifExpr(
				gt(count(answer), literal(0)),
				ifExpr(
					eq(name, literal("Zoe")),
					term(literal("a")),
					term(literal("z")),
				),
				concat(term(literal("Missing ")), term(name)),
			)
		: scenario === "android-roster"
			? ifExpr(
					eq(name, literal("Ada")),
					term(literal("Z plain")),
					concat(
						term(name),
						term(literal(" / ")),
						count(hits),
						term(literal(" / ")),
						{
							kind: "call",
							fn: "join",
							args: [
								term(literal(" | ")),
								{ kind: "project", of: hits, value: name },
							],
						},
					),
				)
			: ifExpr(
					eq(name, literal(branchName)),
					concat(
						term(literal("ZZZ")),
						spelling === "string"
							? { kind: "call", fn: "string", args: [answer] }
							: spelling === "past-end" || spelling === "negative-index"
								? {
										kind: "call",
										fn: "selected-at",
										args: [
											term(name),
											term(literal(spelling === "past-end" ? 1 : -1)),
										],
									}
								: answer,
					),
					nameFirst ? term(literal("Ready")) : term(name),
				);
	const list = caseListConfig([{ field: "case_name", header: "Name" }]);
	const statusColumn = {
		...calculatedColumn(status, "Status", term(name), {
			visibleInDetail: false,
		}),
		...(loading &&
			loading !== "defer-sibling" &&
			loading !== "cache-sibling" && {
				loadBehavior: loading,
			}),
		searchResultCalculation: { expression },
	};
	const columns = nameFirst
		? [...list.columns, statusColumn]
		: [statusColumn, ...list.columns];
	if (loading === "defer-sibling" || loading === "cache-sibling")
		columns.push({
			...calculatedColumn(ordinary, "Note", term(literal("Open"))),
			loadBehavior: loading === "cache-sibling" ? "cache" : "defer",
		});
	if (scenario === "android-roster")
		columns.push({
			...calculatedColumn(extra, "Roster", term(name), {
				visibleInDetail: false,
			}),
			searchResultCalculation: {
				expression: {
					kind: "call",
					fn: "translate",
					args: [expression, term(literal("Z")), term(literal("X"))],
				},
			},
		});
	const order = columns.map(({ uuid }) => uuid);
	const fixture = buildDoc({
		appId,
		appSettings: web
			? { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" }
			: NEW_APP_SETTINGS,
		caseTypes: [
			{
				name: "person",
				properties: web
					? [{ name: "district", label: "District", data_type: "text" }]
					: [],
			},
		],
		modules: [
			{
				name: "People",
				caseType: "person",
				...(!web && { caseSearchConfig: { formsReadSearch: true as const } }),
				caseListConfig: {
					columns,
					...(loading && { optimizations: true as const }),
					listColumnOrder: order,
					detailColumnOrder: [...order],
					searchInputs: [
						web
							? simpleSearchInputDef(
									prompt,
									"district",
									"District",
									"text",
									"district",
									{ allowBlank: true },
								)
							: simpleSearchInputDef(
									prompt,
									"person_name",
									"Name",
									"text",
									"case_name",
								),
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ id: "note", kind: "text" })],
					},
				],
			},
		],
	});
	const verdict = mutationCommitVerdict(
		fixture,
		[],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	const doc = verdict.nextDoc;
	const moduleUuid = doc.moduleOrder[0];
	await h.seedProjectMember(actorUserId, projectId, "owner");
	await h.seedAppWithBlueprint(doc, {
		id: appId,
		owner: actorUserId,
		projectId,
	});
	const properties = web ? { district: "" } : {};
	await sql`INSERT INTO cases (app_id, project_id, case_id, case_type, case_name, status, owner_id, properties)
		SELECT ${appId}, ${projectId}, 'id-' || i, 'person',
			CASE i WHEN 1 THEN 'Zoe' WHEN 2 THEN ${branchName} ELSE 'B' || i END,
			'open', ${actorUserId}, ${JSON.stringify(properties)}::jsonb
		FROM generate_series(1, ${web ? 2 : 52}::integer) AS i`.execute(h.db());
	const saved = await setPreviewSearchSettings(
		{ appId, projectId },
		actorUserId,
		target,
		"0",
		{
			maximum: 500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (saved.kind !== "saved") throw new Error(JSON.stringify(saved));
	const request = {
		appId,
		caseType: "person",
		moduleUuid,
		blueprint: toRscSerializableDoc(doc),
		caseListConfig: doc.modules[moduleUuid].caseListConfig,
		page: { offset: 0, limit: web ? 1 : 50 },
		device: {
			...(web ? webAppsDevice() : androidDevice()),
			searchConfiguration: {
				target,
				revision: resolvePreviewSearchFacts(saved.catalog, target).revision,
			},
		},
	};
	return { doc, request };
}

it("orders Web Apps results by the shown calculation for absent and explicitly blank answers", async () => {
	const { request } = await orderedPeople("web-apps");
	const absent = {
		kind: "rows",
		totalCount: 2,
		rows: [{ case_name: "Ada", calculated: { [status]: "Missing Ada" } }],
	};
	expect(
		await loadCasesAction({ ...request, search: true, inputValues: {} }),
	).toMatchObject(absent);
	expect(await loadCasesAction({ ...request, search: true })).toMatchObject(
		absent,
	);
	const blank = {
		...request,
		search: true,
		inputValues: { [searchForBlankKey("district")]: "true" },
	};
	expect(await loadCasesAction(blank)).toMatchObject({
		kind: "rows",
		totalCount: 2,
		rows: [{ case_name: "Zoe", calculated: { [status]: "a" } }],
	});
	expect(
		await loadCasesAction({ ...blank, page: { offset: 1, limit: 1 } }),
	).toMatchObject({
		kind: "rows",
		totalCount: 2,
		rows: [{ case_name: "Ada", calculated: { [status]: "z" } }],
	});
});

it("checks the Android sort on every eligible case before paging and only follows reached branches", async () => {
	const { request } = await orderedPeople("android");
	// With an empty string substituted for the unloaded answer, Ada would
	// sort after all 50 B names and escape evaluation on the first page.
	expect(
		await loadCasesAction({ ...request, search: true, inputValues: {} }),
	).toMatchObject({
		kind: "data-refused",
		reason: { kind: "search-answers-not-loaded" },
	});
	expect(
		await loadCasesAction({
			...request,
			search: true,
			inputValues: { person_name: "Zoe" },
		}),
	).toMatchObject({
		kind: "rows",
		totalCount: 1,
		rows: [{ case_name: "Zoe", calculated: { [status]: "Zoe" } }],
	});
});

const tileQuery = testUuid("tile-query");

function namedSearchTile(
	left: ReturnType<typeof calculatedColumn>,
	right?: ReturnType<typeof calculatedColumn>,
	appended?: ReturnType<typeof calculatedColumn>,
) {
	const columns = NAMED_TILE_SLOTS.map((slot) =>
		slot === "topLeftText"
			? left
			: slot === "topRightText" && right
				? right
				: plainColumn(testUuid(slot), "case_name", slot),
	);
	const namedSlots = Object.fromEntries(
		NAMED_TILE_SLOTS.map((slot, index) => [slot, columns[index].uuid]),
	) as NonNullable<NonNullable<CaseListConfig["tile"]>["namedSlots"]>;
	if (appended) columns.push(appended);
	const fixture = buildDoc({
		appId,
		appSettings: NEW_APP_SETTINGS,
		caseTypes: [
			{
				name: "person",
				properties: [
					{ name: "district", label: "District", data_type: "text" },
				],
			},
		],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseSearchConfig: { formsReadSearch: true },
				caseListConfig: {
					...(left.loadBehavior && { optimizations: true as const }),
					columns,
					...(right && {
						listColumnOrder: [
							right.uuid,
							...columns.map((c) => c.uuid).filter((id) => id !== right.uuid),
						],
					}),
					tile: { namedSlots },
					searchInputs: [
						simpleSearchInputDef(
							tileQuery,
							"query",
							"District",
							"text",
							"district",
							{ mode: startsWithMode() },
						),
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ id: "note", kind: "text" })],
					},
				],
			},
		],
	});
	const initial = mutationCommitVerdict(
		fixture,
		[],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!initial.ok) throw new Error(JSON.stringify(initial.findings));
	return initial.nextDoc;
}

it("keeps the earlier Android tile pick when two slots compare one Search value differently", async () => {
	const expression = ifExpr(
		eq(prop("person", "case_name"), literal("X")),
		term(input(tileQuery)),
		term(prop("person", "district")),
	);
	const left = calculatedColumn(status, "Left", expression, {
		visibleInDetail: false,
	});
	const right = calculatedColumn(ordinary, "Right", expression, {
		visibleInDetail: false,
		sort: columnSort("asc", 0, undefined, undefined, "integer"),
	});
	const doc = namedSearchTile(left, right);
	const { request } = await pagedPeople(doc, "Ada", androidDevice(), {}, [
		"2",
		"02",
		"10",
	]);
	const menu = doc.modules[request.moduleUuid];
	const config = menu.caseListConfig;
	if (!config) throw new Error("Missing case list");
	const plan = previewWorkerCaseListOrderPlan(menu, doc, config);
	const { columns } = config;
	const rules = ANDROID_RULES.sortMenu;
	const options = caseListSortOptions({
		plan,
		columns,
		rules,
		tiled: true,
		choice: LIST_ORDER,
	});
	// Right comes first in the list. Left comes first on the tile and
	// takes the sort rule because the two slots show the same formula.
	const leftId = options.find((item) => item.name === "Left")?.id;
	const rightId = options.find((item) => item.name === "Right")?.id;
	if (!leftId || !rightId) throw new Error("Both tile picks must be offered");
	const byText = pickCaseListSort(LIST_ORDER, rightId, plan, columns, rules);
	const byNumber = pickCaseListSort(byText, leftId, plan, columns, rules);
	expect(
		await loadCasesAction({
			...request,
			sortChoice: byText,
			page: { offset: 1, limit: 1 },
		}),
	).toMatchObject({
		kind: "rows",
		totalCount: 3,
		rows: [{ case_id: "person-2", calculated: { [ordinary]: "10" } }],
	});
	// The latest pick moves 10 behind both twos. Only the earlier pick
	// puts 02 before 2, against case ID order, across the page boundary.
	for (const [offset, id, value] of [
		[0, "person-1", "02"],
		[1, "person-0", "2"],
	] as const)
		expect(
			await loadCasesAction({
				...request,
				sortChoice: byNumber,
				page: { offset, limit: 1 },
			}),
		).toMatchObject({
			kind: "rows",
			totalCount: 3,
			rows: [
				{ case_id: id, calculated: { [status]: value, [ordinary]: value } },
			],
		});
});

it("checks rows beyond the first page when a named Search tile drops the only cache flag", async () => {
	const field = {
		...calculatedColumn(
			status,
			"Status",
			ifExpr(
				eq(prop("person", "case_name"), literal("Zulu")),
				term(input(tileQuery)),
				term(literal("Ready")),
			),
			{ visibleInDetail: false },
		),
		loadBehavior: "cache" as const,
	};
	const { request, records, page } = await pagedPeople(
		namedSearchTile(field),
		"Zulu",
		androidDevice(),
		{ query: "West" },
	);
	// West Park selects a row that never needs the submitted answer.
	expect(
		await loadCasesAction({
			...request,
			searchSubmission: crypto.randomUUID(),
			inputValues: { query: "West Park" },
			page: { offset: 0, limit: 50 },
		}),
	).toMatchObject({
		kind: "rows",
		totalCount: 1,
		rows: [{ case_name: "B01", calculated: { [status]: "Ready" } }],
	});
	// With every record eligible, the last tile stops the first page.
	expect(await page(0)).toMatchObject({
		kind: "data-refused",
		reason: { kind: "search-answers-not-loaded" },
	});
	const step = await pagedSearchJourney(
		"android",
		records,
		"Open a named tile with a cached source field",
	);
	try {
		await step({ kind: "continue" });
		expect(
			await step({ kind: "menu", moduleUuid: request.moduleUuid }),
		).toMatchObject({ screen: "search" });
		expect(
			await step({
				kind: "search",
				answers: [{ name: "query", value: "West" }],
			}),
		).toMatchObject({
			completed: false,
			error: expect.stringContaining("didn’t receive the Search answers"),
		});
	} finally {
		await step({ kind: "finish" });
	}
}, 15_000);

it("primes a named Search tile that lost its own deferral but enabled caching on the list", async () => {
	const name = prop("person", "case_name");
	const left = calculatedColumn(
		status,
		"Status",
		ifExpr(
			eq(name, literal("Zulu")),
			{
				kind: "call",
				fn: "selected-at",
				args: [term(name), term(literal(-1))],
			},
			term(input(tileQuery)),
		),
		{ visibleInDetail: false },
	);
	// The sort uses a different expression from every slot. Its original
	// field survives after the tile, keeping the optimized loader active.
	const byName = calculatedColumn(
		ordinary,
		"Name",
		concat(term(name), term(literal("."))),
		{ sort: columnSort("asc", 0) },
	);
	const doc = namedSearchTile(
		{ ...left, loadBehavior: "cache-and-defer" },
		undefined,
		{ ...byName, loadBehavior: "defer" },
	);
	const { request, page } = await pagedPeople(doc, "Zulu", androidDevice(), {
		query: "West",
	});
	expect(
		await loadCasesAction({
			...request,
			searchSubmission: crypto.randomUUID(),
			inputValues: { query: "West Park" },
			page: { offset: 0, limit: 50 },
		}),
	).toMatchObject({
		kind: "rows",
		rows: [{ case_name: "B01", androidSearchCellErrors: [status] }],
	});
	// The rebuilt Status slot is no longer lazy. Its ordinary XPath
	// errors stay in the cell, but Zulu's invalid index escapes the catch.
	expect(await page(0)).toMatchObject({
		kind: "data-refused",
		reason: { kind: "android-result-calculation" },
	});
});

it("checks a non-sort Android Search column on eligible cases beyond the first page", async () => {
	const { request } = await orderedPeople("android-name-first");
	// Name supplies the implicit order. With the answer instance loaded,
	// the same Search puts Zulu after the 50 B names and Zoe. On Android
	// only Zulu reads the unavailable answer, even on a first-page request.
	expect(
		await loadCasesAction({
			...request,
			device: {
				...webAppsDevice(),
				searchConfiguration: request.device.searchConfiguration,
			},
			search: true,
			inputValues: {},
			page: { offset: 50, limit: 50 },
		}),
	).toMatchObject({
		kind: "rows",
		totalCount: 52,
		rows: [
			{ case_name: "Zoe", calculated: { [status]: "Ready" } },
			{ case_name: "Zulu", calculated: { [status]: "ZZZ" } },
		],
	});
	expect(
		await loadCasesAction({
			...request,
			search: true,
			inputValues: { person_name: "Zoe" },
		}),
	).toMatchObject({
		kind: "rows",
		totalCount: 1,
		rows: [{ case_name: "Zoe", calculated: { [status]: "Ready" } }],
	});
	expect(
		await loadCasesAction({ ...request, search: true, inputValues: {} }),
	).toMatchObject({
		kind: "data-refused",
		reason: { kind: "search-answers-not-loaded" },
	});
});

it.each(["cache-sibling", "defer-sibling", "cache-and-defer"] as const)(
	"checks the Android foreground fields before showing Search results with %s",
	async (loading) => {
		const { request } = await orderedPeople(
			"android-name-first",
			loading,
			"negative-index",
		);
		// Only Zulu evaluates selected-at(name, -1). This array access
		// escapes the XPath catch. A filtered-out Zulu never stops the list.
		const search = { ...request, search: true, inputValues: {} };
		expect(
			await loadCasesAction({ ...search, inputValues: { person_name: "Zoe" } }),
		).toMatchObject({
			kind: "rows",
			rows: [{ case_name: "Zoe", calculated: { [status]: "Ready" } }],
		});
		const stopped = {
			kind: "data-refused",
			reason: { kind: "android-result-calculation" },
		};
		const first = await loadCasesAction(search);
		if (loading === "cache-sibling") {
			// A cache on another field still primes Status for every case.
			expect(first).toMatchObject(stopped);
		} else {
			// Deferral alone primes nothing. A cached but deferred Status
			// also waits until Android needs its own page.
			expect(first).toMatchObject({ kind: "rows", totalCount: 52 });
			expect(
				await loadCasesAction({ ...search, page: { offset: 50, limit: 50 } }),
			).toMatchObject(stopped);
		}
	},
);

it("reports an ordinary Android calculation error separately from missing Search answers", async () => {
	const { request } = await orderedPeople(
		"android-name-first",
		undefined,
		"past-end",
	);
	expect(
		await loadCasesAction({ ...request, search: true, inputValues: {} }),
	).toMatchObject({
		kind: "data-refused",
		reason: { kind: "android-result-calculation" },
	});
});

const missingNamedAnswerCell =
	"<invalid xpath: The problem was located in $calculated_property:\nInstance referenced by instance(search-input:results:inline)/input/field[@name = 'person_name'] has not been loaded>";

it("sorts and displays the Android cached field's error text on the affected row", async () => {
	const { request } = await orderedPeople("android", "cache");
	// By Name or with a blank substituted in ZZZ + answer, Zulu would be
	// on the last page. Its error text sorts before the B names.
	expect(
		await loadCasesAction({
			...request,
			page: { offset: 0, limit: 2 },
			search: true,
			inputValues: {},
		}),
	).toMatchObject({
		kind: "rows",
		totalCount: 52,
		rows: [
			{
				case_name: "Zulu",
				calculated: { [status]: missingInlineAnswer },
				androidSearchCellErrors: [status],
			},
			{ case_name: "B10", calculated: { [status]: "B10" } },
		],
	});
});

it.each([
	{ loading: "defer", spelling: "bare" },
	{ loading: "defer", spelling: "string" },
	{ loading: "defer-sibling", spelling: "bare" },
	{ loading: "cache-sibling", spelling: "bare" },
] as const)(
	"keeps the Android list open for an unavailable $spelling answer with $loading",
	async ({ loading, spelling }) => {
		const { doc, request } = await orderedPeople(
			"android-name-first",
			loading,
			spelling,
		);
		// Android reports the first read of the missing instance. A bare
		// answer checks for any fields before it reads the named one.
		const formulas = inlineAnswerFormulas(doc);
		const named =
			"instance('search-input:results:inline')/input/field[@name = 'person_name']";
		expect(formulas).toContainEqual(
			expect.stringContaining(
				spelling === "bare"
					? `concat('ZZZ', if(count(instance('search-input:results:inline')/input/field) > 0, ${named}, ''))`
					: `concat('ZZZ', string(${named}))`,
			),
		);
		const cell =
			spelling === "bare" ? missingInlineAnswer : missingNamedAnswerCell;
		const search = { ...request, search: true, inputValues: {} };
		expect(
			await loadCasesAction({ ...search, page: { offset: 0, limit: 1 } }),
		).toMatchObject({
			kind: "rows",
			totalCount: 52,
			rows: [{ case_name: "B10", calculated: { [status]: "Ready" } }],
		});
		expect(
			await loadCasesAction({ ...search, page: { offset: 50, limit: 50 } }),
		).toMatchObject({
			kind: "rows",
			totalCount: 52,
			rows: [
				{ case_name: "Zoe", calculated: { [status]: "Ready" } },
				{ case_name: "Zulu", calculated: { [status]: cell } },
			],
		});
	},
);

it("names a table used only by the ordinary formula in an optimized Android Search cell error", async () => {
	const { doc: initial, request } = await orderedPeople(
		"android-name-first",
		"defer-sibling",
		"string",
	);
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${sessionId}, ${sessionId}, ${actorUserId}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	const owner = { projectId, actorId: actorUserId, role: "owner" as const };
	const table = await createLookupTable(owner, {
		name: "Districts",
		tag: "districts",
		columns: [{ wireName: "code", label: "Code", dataType: "text" }],
	});
	const column = request.caseListConfig?.columns.find((c) => c.uuid === status);
	if (column?.kind !== "calculated") throw new Error("Missing Status column.");
	const word = { uuid: testUuid("district-count"), label: "Districts" };
	const verdict = mutationCommitVerdict(
		initial,
		[
			{
				kind: "updateColumn",
				moduleUuid: request.moduleUuid,
				uuid: status,
				column: columnContentSnapshot({
					...column,
					texts: [word],
					expression: concat(
						{ kind: "case-text", textUuid: word.uuid },
						count({ kind: "table-rows", tableId: table.id, where: [] }),
					),
				}),
			},
		],
		{ kind: "available", ...(await getLookupDefinitions(owner, [table.id])) },
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	const doc = verdict.nextDoc;
	const result = await loadCasesAction({
		...request,
		blueprint: toRscSerializableDoc(doc),
		caseListConfig: doc.modules[request.moduleUuid].caseListConfig,
		page: { offset: 50, limit: 50 },
		search: true,
		inputValues: {},
	});
	if (result.kind !== "rows") throw new Error(JSON.stringify(result));
	expect(result.rows[0].calculated[status]).toBe("Ready");
	const error = result.rows[1].calculated[status];
	expect(error).toContain(
		"count(instance('item-list:districts')/districts_list/districts)",
	);
	expect(error).toContain(
		"instance(search-input:results:inline)/input/field[@name = 'person_name'] has not been loaded>",
	);
});

it("orders Android cells with joined roster text and returns the exact field used for sorting", async () => {
	const { request } = await orderedPeople("android-roster");
	const presented = vi.spyOn(caseStore, "presentSearchResultText");
	try {
		const { result, restores, journals } = await countDeviceReads(() =>
			loadCasesAction({
				...request,
				// The requested page no longer exists. Use the same projected
				// values when backing up to the last page.
				page: { offset: 100, limit: 50 },
				search: true,
				inputValues: {},
				deviceJournal: { run: crypto.randomUUID(), last: crypto.randomUUID() },
			}),
		);
		if (result.kind !== "rows") throw new Error(JSON.stringify(result));
		expect({ restores, journals }).toEqual({ restores: 0, journals: 0 });
		expect(result.pageOffset).toBe(50);
		// Ada's literal sorts before Zoe's full string. Every B name is
		// earlier, on the first page.
		expect(result.rows.map((row) => row.case_name)).toEqual(["Ada", "Zoe"]);
		expect(result.rows[0].calculated[status]).toBe("Z plain");
		const cell = String(result.rows[1].calculated[status]);
		// The non-sort field transforms the joined names separately for each
		// row. It still sees the complete roster when we keep just this page.
		expect(result.rows[0].calculated[extra]).toBe("X plain");
		expect(result.rows[1].calculated[extra]).toBe(cell.replaceAll("Z", "X"));
		const [name, countText, roster] = cell.split(" / ");
		expect([name, countText]).toEqual(["Zoe", "52"]);
		expect(roster.split(" | ").sort()).toEqual(
			[
				"Ada",
				"Zoe",
				...Array.from({ length: 50 }, (_, i) => `B${i + 3}`),
			].sort(),
		);
		// The translated roster is checked once for off-page cells and
		// presented in full only for the one visible joined value.
		const translated = roster.replaceAll("Z", "X");
		const scans = presented.mock.calls.filter(([value]) =>
			value.includes(translated),
		);
		expect(scans.length).toBeGreaterThan(0);
		expect(scans.length).toBeLessThanOrEqual(2);
	} finally {
		presented.mockRestore();
	}
});
