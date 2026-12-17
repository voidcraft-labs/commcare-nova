// lib/preview/__tests__/entryPointClaims.postgres.test.ts
//
// An entry point's launch on Web Apps is the claim frame HQ posts
// (`endpoints.py::EndpointsHelper._add_claim_frame`): the launch writes a
// claim row for each chosen case the worker's restore lacks, after its last
// authorization check, and the worker's device holds the case from then on.
// Android keeps only the last command and never reaches the claim, so its
// launch writes none and opens the case blank. Real Postgres: the claim row,
// its `host` index and the restore closure that reads them are SQL. The
// request's authorization is the boundary this test stands in for; the
// store, the device read and the launch's admission are production code.

import { type Kysely, sql } from "kysely";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	listIconVisits,
	visitActionForm,
	visitActionModule,
} from "@/lib/__tests__/listIconVisits";
import { buildCaseTypeMap, type CaseStore } from "@/lib/case-store";
import { PostgresCaseStore } from "@/lib/case-store/postgres/store";
import { HeuristicCaseGenerator } from "@/lib/case-store/sample/heuristic";
import { setupPerTestDatabase } from "@/lib/case-store/sql/__tests__/perTestDatabase";
import type { Database } from "@/lib/case-store/sql/database";
import { mediaIds } from "@/lib/commcare/__tests__/mediaWireFixtures";
import { parseFormExpressionForSlot } from "@/lib/doc/expressionText";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { CASE_CLAIM_CASE_TYPE, type Uuid } from "@/lib/domain";
import { and, eq, literal, not, prop } from "@/lib/domain/expression";
import { endpointWorkerCalendar } from "../engine/__tests__/fixtures/endpointWorkerCalendar";
import {
	androidDevice,
	webAppsDevice,
} from "../engine/__tests__/fixtures/previewDevices";
import type { PreviewDevice } from "../engine/previewDevice";
import { verifyReceiptRunTransition } from "../engine/signedFormOpening";
import { assertAdmittedPreviewDoc } from "./fixtures/admittedDoc";

const { authorize, recheck } = vi.hoisted(() => ({
	authorize: vi.fn(),
	recheck: vi.fn(),
}));
vi.mock("../engine/previewAuthorization", () => ({
	resolveAuthorizedPreviewContext: authorize,
}));
vi.mock("@/lib/db/appAccess", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/db/appAccess")>()),
	resolveAuthorizedAppSnapshot: recheck,
}));
vi.mock("@/lib/lookup/service", () => ({ getLookupFixtureData: vi.fn() }));

import { launchEntryPointAction } from "../entryPointLaunchAction";

it("authorizes the temporary list-icon run to return its submission to the original list", async () => {
	const secret = "synthetic list icon receipt transition secret";
	vi.stubEnv("BETTER_AUTH_SECRET", secret);
	try {
		const doc = listIconVisits(APP_ID, mediaIds.icon);
		const list = doc.modules[visitActionModule];
		const action = list?.caseListConfig?.columns.find(
			(column) => column.kind === "image-map",
		);
		const endpoint = doc.forms[visitActionForm].entryPoint;
		if (!action || !endpoint)
			throw new Error("The list icon needs its visit endpoint");
		const device = webAppsDevice();
		const sessionId = "list-icon-session";
		const listRun = testUuid("list-icon-return-run");
		const store = storeAs(WORKER);
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: "list-icon-visit",
				case_type: "visit",
				case_name: "Visit",
				status: "open",
				properties: { visit_state: "ready" },
			},
		});
		authorize.mockResolvedValue({
			...readyContext(device),
			blueprint: hydratePersistedBlueprint(toPersistableDoc(doc)),
			sessionId,
		});
		const result = await launchEntryPointAction({
			appId: APP_ID,
			entryPointUuid: endpoint.uuid,
			listIcon: { moduleUuid: visitActionModule, columnUuid: action.uuid },
			listIconRun: listRun,
			expectedSeq: 4,
			selections: [
				{ moduleUuid: visitActionModule, caseIds: ["list-icon-visit"] },
			],
			device,
		});
		if (result.kind !== "ready" || !result.launch.receiptRunTransition)
			throw new Error(`No list-icon launch: ${JSON.stringify(result)}`);
		const transition = result.launch.receiptRunTransition;
		const audience = {
			app: APP_ID,
			project: PROJECT,
			actor: WORKER,
			worker: WORKER,
			persona: null,
			session: sessionId,
			device,
			form: visitActionForm,
			revision: 4,
		};
		const entry = testUuid("list-icon-submitted-entry");
		expect(transition.from).not.toBe(listRun);
		expect(
			verifyReceiptRunTransition(
				secret,
				audience,
				transition,
				transition.from,
				entry,
			),
		).toBe(listRun);
		expect(() =>
			verifyReceiptRunTransition(secret, audience, transition, listRun, entry),
		).toThrow();
		expect(() =>
			verifyReceiptRunTransition(
				secret,
				{ ...audience, session: "different-session" },
				transition,
				transition.from,
				entry,
			),
		).toThrow();
	} finally {
		vi.unstubAllEnvs();
	}
});

const APP_ID = "app-entry-point-claims";
const PROJECT = "project-entry-point-claims";
const WORKER = "worker-launching";
const OTHER_WORKER = "worker-other";
const MINE = "60000000-0000-0000-0000-000000000001";
const THEIRS = "60000000-0000-0000-0000-000000000002";

const M = testUuid("claims-module");
const F = testUuid("claims-form");
const E = testUuid("claims-entry");

const dbHandle = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "entry_point_claims_",
});

function storeAs(ownerId: string): CaseStore {
	return new PostgresCaseStore({
		projectId: PROJECT,
		actorUserId: WORKER,
		ownerId,
		db: dbHandle.db as unknown as Kysely<Database>,
		sampleGenerator: new HeuristicCaseGenerator(),
		authorizeMutation: async () => ({ appMutationSeq: 4 }),
	});
}

function entryPointDoc() {
	const built = buildDoc({
		appId: APP_ID,
		appName: "Visits",
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				uuid: M,
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: F,
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "notes" })],
					},
				],
			},
		],
	});
	const doc = editDoc(built, (doc) => {
		doc.forms[F].entryPoint = { uuid: E, id: "visit" };
	});
	return assertAdmittedPreviewDoc(doc);
}

/** The ready context `resolveAuthorizedPreviewContext` answers for the
 *  launching worker on `device`, bound to the real store. */
function readyContext(device: PreviewDevice) {
	return {
		kind: "ready",
		identity: {
			actorUserId: WORKER,
			ownerId: WORKER,
			session: {
				context: { userid: WORKER },
				user: {},
				userPropertySlugs: {},
			},
		},
		store: storeAs(WORKER),
		scope: { projectId: PROJECT, actorId: WORKER, role: "viewer" },
		blueprint: hydratePersistedBlueprint(toPersistableDoc(entryPointDoc())),
		baseSeq: 4,
		restoreScope: { ownerIds: [WORKER] },
		device,
	};
}

function launchTheirs(device: PreviewDevice) {
	authorize.mockResolvedValue(readyContext(device));
	return launchEntryPointAction({
		appId: APP_ID,
		entryPointUuid: E,
		expectedSeq: 4,
		selections: [{ moduleUuid: M as Uuid, caseIds: [THEIRS] }],
		device,
	});
}

/** What the launching worker's device holds, through the production restore. */
async function deviceRows() {
	const device = await storeAs(WORKER).readDeviceCaseDatabase({
		appId: APP_ID,
		restoreScope: { ownerIds: [WORKER] },
	});
	return device.rows.map((row) => ({ id: row.case_id, type: row.case_type }));
}

beforeEach(async () => {
	vi.resetAllMocks();
	recheck.mockResolvedValue({ baseSeq: 4, projectId: PROJECT });
	await sql`
		INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES (${APP_ID}, ${WORKER}, ${PROJECT}, 'Visits', 'visits')
	`.execute(dbHandle.db);
	const doc = entryPointDoc();
	const mine = storeAs(WORKER);
	for (const caseType of ["patient", CASE_CLAIM_CASE_TYPE])
		await mine.applySchemaChange({
			appId: APP_ID,
			caseType,
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
	const patient = (caseId: string, caseName: string) => ({
		appId: APP_ID,
		row: {
			case_id: caseId,
			case_type: "patient",
			case_name: caseName,
			status: "open",
			properties: {},
		},
	});
	await mine.insert(patient(MINE, "Mine"));
	await storeAs(OTHER_WORKER).insert(patient(THEIRS, "Theirs"));
});

describe("an entry point's launch and the worker's claims", () => {
	it("writes a claim for a case the worker lacks on Web Apps, and the device then holds it", async () => {
		expect(await deviceRows()).toEqual([{ id: MINE, type: "patient" }]);
		const result = await launchTheirs(webAppsDevice());
		expect(result).toMatchObject({
			kind: "ready",
			claimCaseIds: [THEIRS],
			blankCaseIds: [],
		});
		expect(await storeAs(WORKER).countClaims({ appId: APP_ID })).toBe(1);
		const held = await deviceRows();
		expect(held).toEqual(
			expect.arrayContaining([
				{ id: MINE, type: "patient" },
				{ id: THEIRS, type: "patient" },
				expect.objectContaining({ type: CASE_CLAIM_CASE_TYPE }),
			]),
		);
		expect(held).toHaveLength(3);
		// A second launch of the same case claims it once.
		expect(await launchTheirs(webAppsDevice())).toMatchObject({
			kind: "ready",
		});
		expect(await storeAs(WORKER).countClaims({ appId: APP_ID })).toBe(1);
	});

	it.each([
		{ rule: "case", matched: true },
		{ rule: "case", matched: false },
		{ rule: "worker day", matched: true },
		{ rule: "worker day", matched: false },
	])(
		"evaluates form visibility after the Web Apps claim ($rule, visible $matched)",
		async ({ rule, matched }) => {
			const device = webAppsDevice();
			const built = entryPointDoc();
			const worker =
				rule === "worker day" ? endpointWorkerCalendar() : undefined;
			const wanted = worker || matched ? THEIRS : "outside-the-app";
			const condition = parseFormExpressionForSlot(
				built,
				{ entity: "form", uuid: F, slot: "form_display_condition" },
				`count(instance('casedb')/casedb/case[@case_type='patient' and @case_id='${wanted}']) > 0`,
				"unavailable",
			);
			if (!condition.ok || condition.expression === undefined)
				throw new Error(JSON.stringify(condition));
			const expression = condition.expression;
			const doc = editDoc(built, (doc) => {
				doc.forms[F].displayCondition = worker
					? and(
							expression,
							matched ? worker.onWorkerDay() : not(worker.onWorkerDay()),
						)
					: expression;
			});
			authorize.mockResolvedValue({
				...readyContext(device),
				blueprint: hydratePersistedBlueprint(
					toPersistableDoc(assertAdmittedPreviewDoc(doc)),
				),
			});
			const result = await launchEntryPointAction({
				appId: APP_ID,
				entryPointUuid: E,
				expectedSeq: 4,
				selections: [{ moduleUuid: M, caseIds: [THEIRS] }],
				viewerTimeZone: worker?.viewerTimeZone,
				device,
			});
			expect(result).toMatchObject(
				matched
					? {
							kind: "ready",
							claimCaseIds: [THEIRS],
							launch: { location: { kind: "form", formUuid: F } },
						}
					: {
							kind: "refused",
							claimCaseIds: [THEIRS],
							message: expect.stringContaining("hidden"),
						},
			);
			expect(await storeAs(WORKER).countClaims({ appId: APP_ID })).toBe(1);
			expect(await deviceRows()).toContainEqual({
				id: THEIRS,
				type: "patient",
			});
			const rows = await storeAs(WORKER).query({
				appId: APP_ID,
				caseType: "patient",
				reading: { filter: "casedb", columns: "casedb" },
			});
			expect(
				rows.map((row) => ({ id: row.case_id, status: row.status })),
			).toEqual(
				expect.arrayContaining([
					{ id: MINE, status: "open" },
					{ id: THEIRS, status: "open" },
				]),
			);
		},
	);

	it.each([false, true])(
		"keeps the claim and opens the browse list when its filter excludes the selected case (ignore visibility: %s)",
		async (ignoreDisplayConditions) => {
			const device = webAppsDevice();
			const doc = editDoc(entryPointDoc(), (doc) => {
				const list = doc.modules[M].caseListConfig;
				const entryPoint = doc.forms[F].entryPoint;
				if (!list || !entryPoint)
					throw new Error("The fixture needs an endpoint and a case list.");
				list.filter = eq(prop("patient", "case_name"), literal("Mine"));
				doc.forms[F].entryPoint = {
					...entryPoint,
					...(ignoreDisplayConditions && {
						ignoreDisplayConditions: true as const,
					}),
				};
			});
			authorize.mockResolvedValue({
				...readyContext(device),
				blueprint: hydratePersistedBlueprint(
					toPersistableDoc(assertAdmittedPreviewDoc(doc)),
				),
			});
			const result = await launchEntryPointAction({
				appId: APP_ID,
				entryPointUuid: E,
				expectedSeq: 4,
				selections: [{ moduleUuid: M, caseIds: [THEIRS] }],
				device,
			});
			expect(result).toMatchObject({
				kind: "ready",
				claimCaseIds: [THEIRS],
				launch: {
					location: { kind: "cases", moduleUuid: M },
					menuSelections: {},
				},
			});
			expect(await storeAs(WORKER).countClaims({ appId: APP_ID })).toBe(1);
			expect(await deviceRows()).toContainEqual({
				id: THEIRS,
				type: "patient",
			});
		},
	);

	it("writes no claim on Android and opens the case blank", async () => {
		const result = await launchTheirs(androidDevice());
		expect(result).toMatchObject({
			kind: "ready",
			claimCaseIds: [],
			blankCaseIds: [THEIRS],
		});
		expect(await storeAs(WORKER).countClaims({ appId: APP_ID })).toBe(0);
		expect(await deviceRows()).toEqual([{ id: MINE, type: "patient" }]);
	});

	it("writes no claim for a launch its last authorization check refuses", async () => {
		recheck.mockResolvedValue({ baseSeq: 5, projectId: PROJECT });
		expect(await launchTheirs(webAppsDevice())).toMatchObject({
			kind: "refused",
		});
		expect(await storeAs(WORKER).countClaims({ appId: APP_ID })).toBe(0);
	});
});
