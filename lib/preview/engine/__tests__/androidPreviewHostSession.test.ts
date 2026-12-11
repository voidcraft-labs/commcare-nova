// The Android Preview host holds only its signed app-bound cookie: no Nova
// session. Each worker action the running app reaches on that device is
// called here with that cookie alone, through the real cookie verification
// and its session lookup, so an action that reads only the member's session
// answers as signed out.
import {
	type DatabaseConnection,
	type Driver,
	Kysely,
	PostgresAdapter,
	PostgresIntrospector,
	PostgresQueryCompiler,
} from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { androidPreviewSessionCookie } from "@/lib/auth/androidPreviewSession";
import { __setAuthDbForTests, type AuthDatabase } from "@/lib/auth/db";
import type { CaseStore } from "@/lib/case-store";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { NEW_APP_SETTINGS } from "@/lib/domain";
import { HOSTNAMES } from "@/lib/hostnames";
import { assertAdmittedPreviewDoc } from "../../__tests__/fixtures/admittedDoc";
import { androidDevice } from "./fixtures/previewDevices";

const {
	device,
	memberSession,
	appScope,
	appSnapshot,
	projectStore,
	restoreSettings,
	restoreScope,
} = vi.hoisted(() => ({
	device: { cookie: undefined as string | undefined },
	memberSession: vi.fn(),
	appScope: vi.fn(),
	appSnapshot: vi.fn(),
	projectStore: vi.fn(),
	restoreSettings: vi.fn(),
	restoreScope: vi.fn(),
}));

vi.mock("@/lib/auth-utils", () => ({ getSession: memberSession }));
vi.mock("next/headers", async () => {
	const { ANDROID_PREVIEW_COOKIE, HOSTNAMES } =
		await vi.importActual<typeof import("@/lib/hostnames")>("@/lib/hostnames");
	return {
		headers: async () => new Headers({ host: HOSTNAMES.main }),
		cookies: async () => ({
			get: (name: string) =>
				name === ANDROID_PREVIEW_COOKIE && device.cookie !== undefined
					? { name, value: device.cookie }
					: undefined,
		}),
	};
});
vi.mock("@/lib/db/appAccess", async (original) => ({
	...(await original<typeof import("@/lib/db/appAccess")>()),
	resolveAppScope: appScope,
	resolveAuthorizedAppSnapshot: appSnapshot,
}));
vi.mock("@/lib/case-store", async (original) => ({
	...(await original<typeof import("@/lib/case-store")>()),
	withProjectContext: projectStore,
}));
vi.mock("@/lib/deployment/previewSpace", async (original) => ({
	...(await original<typeof import("@/lib/deployment/previewSpace")>()),
	previewRestoreSettingsFor: restoreSettings,
}));
vi.mock("../restoreScope", async (original) => ({
	...(await original<typeof import("../restoreScope")>()),
	resolveRestoreScope: restoreScope,
}));
vi.mock("../caseDataBindingTelemetry", () => ({
	reportUnexpectedActionError: vi.fn(),
}));

const APP = testUuid("android-host-app");
const PROJECT = "android-host-project";
const MEMBER = "android-host-member";
const GRANTING_SESSION = "android-host-granting-session";
const MENU = testUuid("android-host-menu");

/** The auth session table as the host's cookie finds it: the session that
 * granted the device is live and belongs to the member. */
function authSessionTable(): Kysely<AuthDatabase> {
	const connection: DatabaseConnection = {
		executeQuery: async <R>() => ({
			rows: [
				{ id: MEMBER, email: "member@dimagi.com", name: "Member" },
			] as unknown as R[],
		}),
		streamQuery: async function* () {},
	};
	const driver: Driver = {
		init: async () => {},
		acquireConnection: async () => connection,
		beginTransaction: async () => {},
		commitTransaction: async () => {},
		rollbackTransaction: async () => {},
		releaseConnection: async () => {},
		destroy: async () => {},
	};
	return new Kysely<AuthDatabase>({
		dialect: {
			createAdapter: () => new PostgresAdapter(),
			createDriver: () => driver,
			createIntrospector: (db) => new PostgresIntrospector(db),
			createQueryCompiler: () => new PostgresQueryCompiler(),
		},
	});
}

/** Open the host for `project`, as `/api/android-preview/host` does. */
function hostOpenedFor(project: string) {
	const header = androidPreviewSessionCookie(
		HOSTNAMES.main,
		APP,
		project,
		GRANTING_SESSION,
	);
	if (header === undefined) throw new Error("The host cookie was not issued.");
	device.cookie = header.split(";")[0].split("=").slice(1).join("=");
}

function clientsDoc() {
	const doc = buildDoc({
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
		caseTypes: [{ name: "client", properties: [] }],
		modules: [
			{
				uuid: MENU,
				name: "Clients",
				caseType: "client",
				caseSearchConfig: {},
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
				],
			},
		],
	});
	return assertAdmittedPreviewDoc(doc);
}

function workerStore(overrides: Partial<CaseStore>): CaseStore {
	return {
		readDeviceCaseDatabase: vi.fn(async () => ({ rows: [], indices: [] })),
		...overrides,
	} as unknown as CaseStore;
}

beforeEach(() => {
	vi.resetAllMocks();
	// The device holds no Nova session, only the cookie.
	memberSession.mockResolvedValue(null);
	// The member previews as themself, with no worker profile records.
	restoreSettings.mockResolvedValue({
		projectSpace: null,
		workerRecords: false,
	});
	restoreScope.mockImplementation(
		async (args: { identity: { ownerId: string } }) => ({
			ownerIds: [args.identity.ownerId],
			groups: [],
		}),
	);
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic android host secret");
	__setAuthDbForTests(authSessionTable());
	appScope.mockResolvedValue({
		projectId: PROJECT,
		role: "viewer",
		actorUserId: MEMBER,
	});
	const doc = clientsDoc();
	appSnapshot.mockResolvedValue({
		app: { blueprint: toPersistableDoc(doc), mutation_seq: 4 },
		projectId: PROJECT,
		role: "viewer",
		actorUserId: MEMBER,
		canEdit: false,
		baseSeq: 4,
	});
	hostOpenedFor(PROJECT);
});

afterEach(() => {
	__setAuthDbForTests(null);
	device.cookie = undefined;
	vi.unstubAllEnvs();
});

it("counts the running list's cases for the host's worker", async () => {
	const count = vi.fn<CaseStore["count"]>(async () => 4);
	projectStore.mockResolvedValue(workerStore({ count }));
	const { loadCaseCountAction } = await import("../caseDataBinding");
	await expect(
		loadCaseCountAction({ appId: APP, caseType: "client" }),
	).resolves.toEqual({ kind: "count", count: 4 });
	expect(projectStore).toHaveBeenCalledWith(PROJECT, MEMBER, MEMBER);
	expect(appScope).toHaveBeenCalledWith(APP, MEMBER, "view");
});

it("keeps the host's count to the Project it was opened for", async () => {
	hostOpenedFor("another-project");
	const { loadCaseCountAction } = await import("../caseDataBinding");
	await expect(
		loadCaseCountAction({ appId: APP, caseType: "client" }),
	).resolves.toEqual({ kind: "error", message: "App not found." });
	expect(projectStore).not.toHaveBeenCalled();
});

it("leaves the builder's count of held cases to the member's own session", async () => {
	const { loadCaseCountAction } = await import("../caseDataBinding");
	await expect(
		loadCaseCountAction({ appId: APP, caseType: "client", includeHeld: true }),
	).resolves.toEqual({ kind: "unauthenticated" });
	expect(projectStore).not.toHaveBeenCalled();
});

it("answers a device without the host cookie as signed out", async () => {
	device.cookie = undefined;
	const { loadCaseCountAction } = await import("../caseDataBinding");
	await expect(
		loadCaseCountAction({ appId: APP, caseType: "client" }),
	).resolves.toEqual({ kind: "unauthenticated" });
});

it("claims the case the host's worker chose from a Search", async () => {
	const claimCases = vi
		.fn<CaseStore["claimCases"]>()
		.mockResolvedValueOnce({ created: ["c-1"], alreadyClaimed: [] });
	projectStore.mockResolvedValue(workerStore({ claimCases }));
	const { claimSearchedCasesAction } = await import("../caseDataBinding");
	await expect(
		claimSearchedCasesAction({
			appId: APP,
			caseIds: ["c-1"],
			sources: [{ moduleUuid: MENU, caseIds: ["c-1"], answers: [] }],
			prior: [],
			device: androidDevice(),
		}),
	).resolves.toEqual({ kind: "claimed", created: ["c-1"], alreadyClaimed: [] });
	expect(claimCases).toHaveBeenCalledOnce();
});

it("reads the Search frames of the host's form opening and submission", async () => {
	projectStore.mockResolvedValue(workerStore({}));
	const doc = clientsDoc();
	const { readSubmissionSearchFrames } = await import(
		"../submissionSearchFrames"
	);
	await expect(
		readSubmissionSearchFrames({
			doc,
			appId: APP,
			formUuid: doc.formOrder[MENU][0],
			moduleUuid: MENU,
			device: androidDevice(),
			references: [],
		}),
	).resolves.toEqual([]);
	expect(appSnapshot).toHaveBeenCalledWith(APP, MEMBER, "view");
});
