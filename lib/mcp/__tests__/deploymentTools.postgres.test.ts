/** Actual deployment projections and refreshes through SDK, Postgres, and HTTP. */
import { gzipSync } from "node:zlib";
import type { Client } from "@modelcontextprotocol/client";
import { sql } from "kysely";
import type { MockAgent } from "undici";
import { beforeEach, expect, it, vi } from "vitest";
import { withHttpPeer } from "@/__tests__/helpers/httpPeer";
import { installationCredential } from "@/__tests__/helpers/installationCredential";
import {
	applicationAnswer,
	ordinaryInstallationBuild,
	retainedBodyText,
	retainedPublishRead,
} from "@/__tests__/helpers/retainedHqReads";
import { testUuid } from "@/__tests__/helpers/uuid";
import { serveWorkingInstallationInventory } from "@/__tests__/helpers/workingInstallationInventory";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { writeHqRoundTripHorizon } from "@/lib/agent/change-set/__tests__/foldHorizonFixture";
import { decrypt } from "@/lib/commcare/encryption";
import { commitGuardedBatchProposal } from "@/lib/db/__tests__/admittedWriterTestHelpers";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import {
	BIRTH_AT,
	birthAdoptedApp,
} from "@/lib/deployment/__tests__/adoptedBirth";
import { readable } from "@/lib/deployment/__tests__/readableRecord";
import { normalizeHqAppSource } from "@/lib/deployment/hqSourceBaseline";
import {
	currentResourceIdentities,
	setupArtifactFor,
	stopPublishing,
} from "@/lib/deployment/service";
import {
	applyDeploymentObservation,
	foldDeploymentAttempt,
	holdTargetFacts,
	readDeployment,
	readDeploymentNovaRevisions,
	readTargetFacts,
	recordCreatedRemoteApp,
	recordRemoteResource,
	recordWorkerLevelConfirmations,
} from "@/lib/deployment/store";
import { keptListFor } from "@/lib/deployment/targetFacts";
import type { AppOwnership } from "@/lib/deployment/types";
import type { OrganizationLevel } from "@/lib/domain";
import { log } from "@/lib/logger";
import { driftDate } from "@/lib/publish/driftReference";
import { keptChangedInHqLine } from "@/lib/publish/hqChangesCopy";
import { KEPT_LABELS, keptListUnreadSentence } from "@/lib/publish/keptValues";
import { endedLine } from "@/lib/publish/stopPublishing";
import {
	registerGetDeployment,
	registerRefreshDeployment,
} from "../tools/deploymentTools";
import { registerStopPublishing } from "../tools/stopPublishing";
import { registerWithdrawDeploymentConfirmation } from "../tools/withdrawDeploymentConfirmation";
import { withMcpClient } from "./client";
import { resultText } from "./resultText";

vi.mock("@/lib/commcare/encryption", () => ({ decrypt: vi.fn() }));
vi.mock("@/lib/deployment/store", async (original) => {
	const store = await original<typeof import("@/lib/deployment/store")>();
	return {
		...store,
		holdTargetFacts: vi.fn(store.holdTargetFacts),
		readDeploymentNovaRevisions: vi.fn(store.readDeploymentNovaRevisions),
	};
});
/* The stop tool's own calls pass through, so a test can make one fault after
 * the ending has committed. */
vi.mock("@/lib/deployment/service", async (original) => {
	const service = await original<typeof import("@/lib/deployment/service")>();
	return {
		...service,
		currentResourceIdentities: vi.fn(service.currentResourceIdentities),
		setupArtifactFor: vi.fn(service.setupArtifactFor),
		stopPublishing: vi.fn(service.stopPublishing),
	};
});
beforeEach(() => {
	vi.mocked(decrypt).mockReset();
	vi.mocked(decrypt).mockResolvedValue("fixture-key");
});
const h = setupAppStateTestDb("mcp_deployment_", { authSchema: "migrated" });
const APP = "published-app",
	PROJECT = "program",
	ACTOR = "editor";
const TARGET = { server: "india" as const, domain: "clinic" };
const SCOPE = {
	appId: APP,
	projectId: PROJECT,
	actorUserId: ACTOR,
	role: "editor",
};
const HOST = "https://india.commcarehq.org";
const VERSION_PATH = "/a/clinic/apps/view/working-app/current_version/";
const BUILD_PATH = "/a/clinic/api/application/v1/working-app/";
const DETAIL_PATH = "/a/clinic/api/application/v1/released-build/?extras=true";
const PROFILE_PATH = "/a/clinic/apps/download/released-build/profile.ccpr";
const WORKING_SUITE_PATH = "/a/clinic/apps/download/working-app/suite.xml";
const RELEASED_ANDROID_PROBE_PATHS = [
	VERSION_PATH,
	BUILD_PATH,
	DETAIL_PATH,
	WORKING_SUITE_PATH,
	// The working suite has no independent build revision. Read the
	// counter again before trusting this form inventory for the release.
	VERSION_PATH,
	PROFILE_PATH,
] as const;
const PROFILE = `<profile><suite><resource id="suite"><location authority="remote">${HOST}/a/clinic/apps/download/released-build/suite.xml</location></resource></suite></profile>`;
const GET = "get_deployment",
	REFRESH = "refresh_deployment",
	WITHDRAW = "withdraw_deployment_confirmation",
	STOP = "stop_publishing";
async function asUser<T>(
	run: (client: Client) => Promise<T>,
	userId = ACTOR,
	scopes = ["nova.read", "nova.hq.read", "nova.hq.write", "nova.hq.import"],
) {
	const ctx = await installationCredential(h.db(), userId, [
		...new Set([...scopes, "nova.read", "nova.write"]),
	]);
	return withMcpClient((server) => {
		registerGetDeployment(server, ctx);
		registerRefreshDeployment(server, ctx);
		registerWithdrawDeploymentConfirmation(server, ctx);
		registerStopPublishing(server, ctx);
	}, run);
}
function call(
	client: Client,
	name = REFRESH,
	args: Record<string, unknown> = { app_id: APP, ...TARGET },
) {
	return client.callTool({ name, arguments: args });
}
function errorBody(result: Awaited<ReturnType<typeof call>>) {
	expect(result.isError).toBe(true);
	expect(result.content).toEqual([{ type: "text", text: expect.any(String) }]);
	const part = result.content[0];
	if (part.type !== "text") throw new Error("Expected text error");
	return JSON.parse(part.text);
}
async function refresh(client: Client, args?: Record<string, unknown>) {
	const result = await call(client, REFRESH, args);
	expect(result.isError, JSON.stringify(result)).not.toBe(true);
	return JSON.parse(resultText(result));
}
function reply(peer: MockAgent, path: string, data: unknown, status = 200) {
	return peer
		.get(HOST)
		.intercept({
			path,
			method: "GET",
			headers: { authorization: "ApiKey account:fixture-key" },
		})
		.reply(status, typeof data === "string" ? data : JSON.stringify(data));
}
function ready(
	peer: MockAgent,
	profile = PROFILE,
	profileStatus = 200,
	android = true,
) {
	reply(peer, VERSION_PATH, {
		currentVersion: 3,
		latestBuild: 3,
		latestReleasedBuild: 3,
	});
	reply(
		peer,
		BUILD_PATH,
		applicationAnswer("working-app", [
			{ id: "wrong-unreleased", version: 3, is_released: false },
			{ id: "released-build", version: 3, is_released: true },
		]).body,
	);
	if (android) {
		reply(
			peer,
			DETAIL_PATH,
			ordinaryInstallationBuild("working-app", "released-build", "clinic", 3),
		);
		serveWorkingInstallationInventory(peer, HOST, "working-app", 3);
	}
	reply(peer, PROFILE_PATH, profile, profileStatus);
}
function urls(peer: MockAgent) {
	return (
		peer
			.getCallHistory()
			?.calls()
			.map(({ method, fullUrl }) => ({ method, fullUrl })) ?? []
	);
}
async function snapshot() {
	return {
		deployments: await h
			.db()
			.selectFrom("app_deployments")
			.selectAll()
			.orderBy("id")
			.execute(),
		resources: await h
			.db()
			.selectFrom("app_deployment_resources")
			.selectAll()
			.orderBy("id")
			.execute(),
	};
}
async function record(
	remoteId = "working-app",
	target = TARGET,
	pushedRevision = 0,
) {
	await foldDeploymentAttempt(
		SCOPE,
		target,
		"preflight",
		{ status: "succeeded", at: "2026-09-01T00:00:00.000Z" },
		{ ensure: true, expectedEndings: 0 },
	);
	return recordRemoteResource(SCOPE, target, {
		expectedEndings: 0,
		kind: "app",
		novaResourceId: APP,
		remoteId,
		ownership: "nova-created",
		pushedRevision,
		remoteRevision: 1,
		uploadedAt: "2026-09-01T00:00:00.000Z",
		baseline: {
			origin: "unread",
			remoteAppId: remoteId,
			sourceGzip: null,
			sourceBytes: null,
			sourceDigest: null,
			ownership: null,
			observedAt: "2026-09-01T00:00:00.000Z",
			discard: null,
			novaRevision: null,
			mediaFiles: { kind: "set", files: null },
			firstPublish: { kind: "set", list: null },
		},
	}).then(readable);
}
async function seed(
	published = true,
	runsOnlyOn?: "android" | "web-apps",
	levels: readonly OrganizationLevel[] = [],
) {
	const built = buildDoc({
		appName: "Visits",
		modules: [
			{
				name: "Visits",
				forms: [
					{
						name: "Visit",
						type: "survey",
						fields: [{ id: "note", kind: "text" }],
					},
				],
			},
		],
	});
	const doc = editDoc(built, (doc) => {
		if (runsOnlyOn !== undefined)
			doc.appSettings = { ...doc.appSettings, runsOnlyOn };
		if (levels.length > 0) {
			doc.organizationLevels = Object.fromEntries(
				levels.map((level) => [level.uuid, level]),
			);
			doc.organizationLevelOrder = levels.map((level) => level.uuid);
		}
	});
	await h.seedAppWithBlueprint(doc, {
		id: APP,
		owner: "creator",
		projectId: PROJECT,
	});
	await h.seedProjectMember(ACTOR, PROJECT, "editor");
	await h.seedProjectMember("viewer", PROJECT, "viewer");
	await h
		.db()
		.insertInto("user_settings")
		.values({
			user_id: ACTOR,
			commcare_username: "account",
			commcare_api_key: "ciphertext",
			commcare_server: "india",
			approved_domains: JSON.stringify([
				{ name: "clinic", displayName: "Clinic" },
			]),
			updated_at: new Date(),
		})
		.execute();
	if (published) await record();
}

it("reports every stored target to a viewer with its current resource identity and target-specific setup links, without HQ access", async () => {
	await seed();
	await record("previous-app");
	await record("working-app");
	await record("previous-app");
	await record("working-app");
	await record("training-app", { server: "india", domain: "training" });
	const before = await snapshot();
	await withHttpPeer(async (peer) => {
		await asUser(
			async (client) => {
				const body = JSON.parse(
					resultText(await call(client, GET, { app_id: ` ${APP} ` })),
				);
				expect(body.app_id).toBe(APP);
				expect(body.deployments).toHaveLength(2);
				const clinic = body.deployments.find(
					(entry: { domain: string }) => entry.domain === "clinic",
				);
				expect(clinic).toEqual({
					server: "india",
					domain: "clinic",
					state: "uploaded",
					retry_from: null,
					retry_from_state: null,
					hq_app_id: "working-app",
					hq_app_gone: false,
					hq_app_empty: false,
					ownership: "nova-created",
					pushed_revision: 0,
					/* The read-back failed: Nova holds no read of the app it can say
					 * a revision matches. */
					nova_revision: null,
					remote_revision: 1,
					last_checked_at: null,
					phases: {
						preflight: { status: "succeeded", detail: null },
						resources: null,
						upload: { status: "succeeded", detail: null },
						build: null,
						release: null,
						probe: null,
					},
					left_behind: [{ kind: "app", hq_id: "previous-app", hq_name: null }],
					confirmations: [],
					/* The publish's read-back failed and recorded an unread
					 * baseline, so Nova holds no read of the kept settings. */
					kept: null,
					brought_in: null,
					ending: null,
					setup_artifact: expect.any(Object),
				});
				for (const deployment of body.deployments) {
					expect(deployment.setup_artifact).toMatchObject({
						server: "india",
						domain: deployment.domain,
						hqAppId: deployment.hq_app_id,
					});
					expect(
						deployment.setup_artifact.sections.map(
							(section: { id: string; url: string }) => ({
								id: section.id,
								url: section.url,
							}),
						),
					).toEqual([
						{
							id: "build-and-release",
							url: `${HOST}/a/${deployment.domain}/apps/view/${deployment.hq_app_id}/releases/`,
						},
						{
							id: "web-apps",
							url: `${HOST}/a/${deployment.domain}/cloudcare/apps/v2/`,
						},
					]);
				}
			},
			"viewer",
			["nova.read", "nova.hq.read"],
		);
		expect(urls(peer)).toEqual([]);
		expect(decrypt).not.toHaveBeenCalled();
	});
	expect(await snapshot()).toEqual(before);
});

it("records readiness from the exact released profile, survives an unavailable check, and moves backward when the release is withdrawn", async () => {
	await seed();
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			ready(peer);
			const readyResult = await refresh(client, {
				app_id: ` ${APP} `,
				server: "india",
				domain: " clinic ",
			});
			expect(readyResult).toMatchObject({
				app_id: APP,
				state: "runnable",
				hq_app_id: "working-app",
				pushed_revision: 0,
				remote_revision: 3,
				retry_from: null,
				last_checked_at: expect.any(String),
			});
			expect(readyResult.phases).toEqual({
				preflight: { status: "succeeded", detail: null },
				resources: null,
				upload: { status: "succeeded", detail: null },
				build: { status: "succeeded", detail: null },
				release: { status: "succeeded", detail: null },
				probe: { status: "succeeded", detail: null },
			});
			const before = await snapshot();
			expect(before.deployments[0].state).toBe("runnable");
			expect(before.resources[0].remote_revision).toBe("3");
			reply(peer, VERSION_PATH, "unavailable", 503);
			expect(errorBody(await call(client))).toMatchObject({
				error_type: "invalid_input",
				message: expect.stringContaining("couldn't reach CommCare HQ"),
			});
			expect(await snapshot()).toEqual(before);
			reply(peer, VERSION_PATH, {
				currentVersion: 3,
				latestBuild: 3,
				latestReleasedBuild: "3",
			});
			expect(errorBody(await call(client)).error_type).toBe("invalid_input");
			expect(await snapshot()).toEqual(before);
			reply(peer, VERSION_PATH, {
				currentVersion: 3,
				latestBuild: 3,
				latestReleasedBuild: null,
			});
			const withdrawn = await refresh(client);
			expect(withdrawn.state).toBe("built");
			expect(withdrawn.phases.release).toEqual({
				status: "pending",
				detail:
					"No build of this app is released yet. Star the build on CommCare HQ's Releases screen to release it.",
			});
			expect(withdrawn.phases.probe).toBeNull();
			expect((await snapshot()).deployments[0].state).toBe("built");
		});
		expect(urls(peer)).toEqual(
			[
				...RELEASED_ANDROID_PROBE_PATHS,
				VERSION_PATH,
				VERSION_PATH,
				VERSION_PATH,
			].map((path) => ({ method: "GET", fullUrl: HOST + path })),
		);
	});
});

it.each(["", "<html>Sign in</html>"])(
	"keeps a released build unconfirmed when its successful HTTP response is not an install profile: %j",
	async (body) => {
		await seed();
		await withHttpPeer(async (peer) => {
			ready(peer, body);
			await asUser(async (client) => {
				const result = await refresh(client);
				expect(result.state).toBe("released");
				expect(result.phases.probe).toEqual({
					status: "pending",
					detail:
						"Nova can't confirm the released build installs on a device, because CommCare HQ didn't answer that request. Everything above is confirmed. Check again in a moment.",
				});
			});
			expect((await snapshot()).deployments[0].state).toBe("released");
			expect(urls(peer)).toEqual(
				RELEASED_ANDROID_PROBE_PATHS.map((path) => ({
					method: "GET",
					fullUrl: HOST + path,
				})),
			);
		});
	},
);

it("names a missing remote app as an upload refusal and heals it when HQ later reports the app restored", async () => {
	await seed();
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			reply(peer, VERSION_PATH, "", 404);
			const gone = await refresh(client);
			expect(gone).toMatchObject({
				state: "incomplete",
				retry_from: "upload",
				retry_from_state: "resources",
				hq_app_id: "working-app",
				hq_app_gone: true,
			});
			expect((await snapshot()).resources[0].remote_missing_at).not.toBeNull();
			expect(gone.phases.upload).toEqual({
				status: "failed",
				detail:
					"The app this one publishes to on “clinic” isn't there any more. It may have been deleted on CommCare HQ. Publishing again creates a new one.",
			});
			reply(peer, VERSION_PATH, {
				currentVersion: 4,
				latestBuild: null,
				latestReleasedBuild: null,
			});
			const restored = await refresh(client);
			expect(restored).toMatchObject({
				state: "uploaded",
				retry_from: null,
				remote_revision: 4,
				hq_app_gone: false,
			});
			expect((await snapshot()).resources[0].remote_missing_at).toBeNull();
			expect(restored.phases.upload).toEqual({
				status: "succeeded",
				detail: null,
			});
			expect(restored.phases.build.status).toBe("pending");
		});
		expect((await snapshot()).deployments[0].state).toBe("uploaded");
		expect(urls(peer)).toHaveLength(2);
	});
});

it("says what Nova knows of each target's HQ app: there, empty, gone or none", async () => {
	await seed(false);
	const at = "2026-09-01T00:00:00.000Z";
	const target = (domain: string) => ({ server: "india" as const, domain });
	await record("working-app");
	await foldDeploymentAttempt(
		SCOPE,
		target("shell"),
		"preflight",
		{ status: "succeeded", at },
		{ ensure: true, expectedEndings: 0 },
	);
	await recordCreatedRemoteApp(SCOPE, target("shell"), {
		expectedEndings: 0,
		remoteId: "shell-app",
		baseline: {
			origin: "unread",
			remoteAppId: "shell-app",
			sourceGzip: null,
			sourceBytes: null,
			sourceDigest: null,
			ownership: null,
			observedAt: at,
			discard: null,
			novaRevision: null,
			mediaFiles: { kind: "set", files: null },
			firstPublish: { kind: "set", list: null },
		},
	});
	const published = await record("gone-app", target("gone"));
	const mapped = published.active[0];
	await applyDeploymentObservation(SCOPE, target("gone"), {
		observedRemoteId: mapped.remoteId,
		observedPushToken: mapped.pushToken,
		outcomes: [
			[
				"upload",
				{
					status: "failed",
					at,
					failure: {
						code: "remote_app_missing",
						message: "The app Nova published isn't there any more.",
						details: [],
					},
				},
			],
		],
		remoteRevision: null,
	});
	await foldDeploymentAttempt(
		SCOPE,
		target("none"),
		"preflight",
		{ status: "succeeded", at },
		{ ensure: true, expectedEndings: 0 },
	);
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			const body = JSON.parse(
				resultText(await call(client, GET, { app_id: APP })),
			);
			const flags = Object.fromEntries(
				body.deployments.map(
					(entry: {
						domain: string;
						hq_app_id: string | null;
						hq_app_gone: boolean;
						hq_app_empty: boolean;
					}) => [
						entry.domain,
						[entry.hq_app_id, entry.hq_app_gone, entry.hq_app_empty],
					],
				),
			);
			expect(flags).toEqual({
				clinic: ["working-app", false, false],
				shell: ["shell-app", false, true],
				gone: ["gone-app", true, false],
				none: [null, false, false],
			});
		});
		expect(urls(peer)).toEqual([]);
	});
});

it("tells a refresh of a first publish that stopped with its empty app mapped that there is nothing to check, and asks HQ nothing", async () => {
	await seed(false);
	const at = "2026-09-01T00:00:00.000Z";
	await foldDeploymentAttempt(
		SCOPE,
		TARGET,
		"preflight",
		{ status: "succeeded", at },
		{ ensure: true, expectedEndings: 0 },
	);
	await recordCreatedRemoteApp(SCOPE, TARGET, {
		expectedEndings: 0,
		remoteId: "working-app",
		baseline: {
			origin: "unread",
			remoteAppId: "working-app",
			sourceGzip: null,
			sourceBytes: null,
			sourceDigest: null,
			ownership: null,
			observedAt: at,
			discard: null,
			novaRevision: null,
			mediaFiles: { kind: "set", files: null },
			firstPublish: { kind: "set", list: null },
		},
	});
	await foldDeploymentAttempt(
		SCOPE,
		TARGET,
		"resources",
		{
			status: "failed",
			at,
			failure: {
				code: "hq_rejected_resource_push",
				message: "CommCare HQ would not take this app's lookup tables.",
				details: [],
			},
		},
		{ expectedEndings: 0 },
	);
	expect((await readDeployment(SCOPE, TARGET))?.active).toHaveLength(1);
	const before = await snapshot();
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			expect(errorBody(await call(client))).toMatchObject({
				error_type: "invalid_input",
				message:
					"This publish stopped before the app's content reached CommCare HQ, so checking there would say nothing about it. Fix what stopped it and publish again.",
			});
		});
		expect(urls(peer)).toEqual([]);
	});
	expect(await snapshot()).toEqual(before);
});

it("returns the fresh mapping when a publish lands during the HQ check", async () => {
	await seed();
	await withHttpPeer(async (peer) => {
		peer
			.get(HOST)
			.intercept({ path: VERSION_PATH, method: "GET" })
			.reply(async () => {
				await record("replacement-app");
				return { statusCode: 404, data: "" };
			});
		await asUser(async (client) => {
			const result = await refresh(client);
			expect(result).toMatchObject({
				state: "uploaded",
				hq_app_id: "replacement-app",
				remote_revision: 1,
				last_checked_at: null,
			});
			expect(result.phases.upload).toEqual({
				status: "succeeded",
				detail: null,
			});
		});
		expect((await snapshot()).deployments[0].state).toBe("uploaded");
		expect(urls(peer)).toHaveLength(1);
	});
});

it("rolls back observation and resource revision together on a late database failure", async () => {
	await seed();
	const before = await snapshot();
	await sql`
		CREATE FUNCTION reject_remote_revision() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF NEW.remote_revision = 3 AND EXISTS (
				SELECT 1 FROM app_deployments
				WHERE id = NEW.deployment_id AND state = 'runnable'
			) THEN
				RAISE EXCEPTION 'private revision write failure';
			END IF;
			RETURN NEW;
		END $$
	`.execute(h.db());
	await sql`CREATE TRIGGER reject_remote_revision BEFORE UPDATE OF remote_revision ON app_deployment_resources FOR EACH ROW EXECUTE FUNCTION reject_remote_revision()`.execute(
		h.db(),
	);
	await withHttpPeer(async (peer) => {
		ready(peer);
		await asUser(async (client) =>
			expect(errorBody(await call(client))).toEqual({
				app_id: APP,
				error_type: "internal",
				message: "Something went wrong during generation.",
			}),
		);
		expect(await snapshot()).toEqual(before);
		expect(urls(peer)).toEqual(
			RELEASED_ANDROID_PROBE_PATHS.map((path) => ({
				method: "GET",
				fullUrl: HOST + path,
			})),
		);
	});
});

it("refuses scope, app access, absent publication, and invalid SDK input before any HQ request", async () => {
	await seed(false);
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			expect(
				JSON.parse(resultText(await call(client, GET, { app_id: APP }))),
			).toEqual({ app_id: APP, deployments: [] });
			expect(errorBody(await call(client))).toMatchObject({
				error_type: "invalid_input",
				message: expect.stringContaining("has no deployment"),
			});
			await foldDeploymentAttempt(
				SCOPE,
				TARGET,
				"preflight",
				{ status: "succeeded", at: "2026-09-01T00:00:00.000Z" },
				{ ensure: true, expectedEndings: 0 },
			);
			expect(errorBody(await call(client)).message).toContain("hasn't reached");
			for (const args of [
				{ app_id: APP, ...TARGET, domain: " " },
				{ app_id: APP, ...TARGET, domain: "x".repeat(256) },
				{ app_id: APP, ...TARGET, server: "unknown" },
			]) {
				const result = await call(client, REFRESH, args);
				expect(result.isError).toBe(true);
				expect(JSON.stringify(result)).toContain("Input validation error");
			}
		});
		const before = await snapshot();
		for (const [name, scope] of [
			[GET, "nova.hq.read"],
			[REFRESH, "nova.hq.write"],
		]) {
			await asUser(
				async (client) =>
					expect(
						errorBody(
							await call(
								client,
								name,
								name === GET ? { app_id: APP } : { app_id: APP, ...TARGET },
							),
						),
					).toMatchObject({
						error_type: "scope_missing",
						required_scope: scope,
					}),
				ACTOR,
				["nova.read", "nova.write"],
			);
		}
		await asUser(
			async (client) =>
				expect(errorBody(await call(client))).toEqual({
					app_id: APP,
					error_type: "not_found",
					message: "App not found.",
				}),
			"viewer",
		);
		await asUser(
			async (client) =>
				expect(errorBody(await call(client, GET, { app_id: APP }))).toEqual({
					app_id: APP,
					error_type: "not_found",
					message: "App not found.",
				}),
			"outsider",
		);
		expect(await snapshot()).toEqual(before);
		expect(urls(peer)).toEqual([]);
		expect(decrypt).not.toHaveBeenCalled();
	});
});

it("keeps connection failures local to the caller and preserves the shared deployment", async () => {
	await seed();
	const before = await snapshot();
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			await h
				.db()
				.updateTable("user_settings")
				.set({ commcare_username: "" })
				.where("user_id", "=", ACTOR)
				.execute();
			expect(errorBody(await call(client)).error_type).toBe(
				"hq_not_configured",
			);
			await h
				.db()
				.updateTable("user_settings")
				.set({
					commcare_username: "account",
					approved_domains: JSON.stringify([
						{ name: "elsewhere", displayName: "Elsewhere" },
					]),
				})
				.where("user_id", "=", ACTOR)
				.execute();
			expect(errorBody(await call(client)).error_type).toBe(
				"domain_not_authorized",
			);
			await h
				.db()
				.updateTable("user_settings")
				.set({
					commcare_server: "eu",
					approved_domains: JSON.stringify([
						{ name: "clinic", displayName: "Clinic" },
					]),
				})
				.where("user_id", "=", ACTOR)
				.execute();
			expect(errorBody(await call(client))).toMatchObject({
				error_type: "invalid_input",
				message: expect.stringContaining("separate installations"),
			});
		});
		expect(await snapshot()).toEqual(before);
		expect(urls(peer)).toEqual([]);
	});
});

it("names the Web Apps section from the declaration, without asking CommCare HQ", async () => {
	await seed();
	const sections = await withHttpPeer(async (peer) => {
		const listed = await asUser(
			async (client) =>
				JSON.parse(resultText(await call(client, GET, { app_id: APP }))),
			"viewer",
			["nova.read", "nova.hq.read"],
		);
		expect(urls(peer)).toEqual([]);
		return listed.deployments[0].setup_artifact.sections as {
			id: string;
		}[];
	});
	expect(sections.find((section) => section.id === "web-apps")).toMatchObject({
		title: "Web Apps",
		summary:
			"Workers on “clinic” open this app in Web Apps once Web Apps serves a version of it, usually the latest one you released.",
	});
});

it("names no Web Apps section for an Android-only app", async () => {
	await seed(true, "android");
	const sections = await withHttpPeer(async (peer) => {
		const listed = await asUser(
			async (client) =>
				JSON.parse(resultText(await call(client, GET, { app_id: APP }))),
			"viewer",
			["nova.read", "nova.hq.read"],
		);
		expect(urls(peer)).toEqual([]);
		return listed.deployments[0].setup_artifact.sections as { id: string }[];
	});
	expect(sections.map((section) => section.id)).not.toContain("web-apps");
});

it("names a worker level as provisioning asked, by the app's level name with CommCare HQ's code beside it, and a code no level holds as a level no longer in the organization", async () => {
	const district: OrganizationLevel = {
		uuid: testUuid("level-district"),
		code: "District_Level",
		name: "District",
		caseFlow: {
			workers: "assigned",
			ownsCases: true,
			descendantCases: { kind: "none" },
		},
		addressBook: { reach: "own-branch" },
	};
	await seed(true, undefined, [district]);
	await recordWorkerLevelConfirmations(
		SCOPE,
		TARGET,
		["District_Level", "Block"],
		{ expectedEndings: 0 },
	);
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			const listed = JSON.parse(
				resultText(await call(client, GET, { app_id: APP })),
			);
			expect(
				(
					listed.deployments[0].confirmations as {
						kind: string;
						subject: string;
						label: string;
					}[]
				)
					.filter((confirmation) => confirmation.kind === "worker-level")
					.map(({ subject, label }) => ({ subject, label }))
					.sort((a, b) => a.subject.localeCompare(b.subject)),
			).toEqual([
				{
					subject: "Block",
					label:
						"Places at the level with code “Block” take workers (the level is no longer in the organization)",
				},
				{
					subject: "District_Level",
					label:
						"Places at the level “District” (code “District_Level”) take workers",
				},
			]);
		});
		expect(urls(peer)).toEqual([]);
	});
});

it("lists the confirmations in force by name, and withdraws one so the next upload asks again", async () => {
	await seed();
	await foldDeploymentAttempt(
		SCOPE,
		TARGET,
		"preflight",
		{ status: "succeeded", at: "2026-09-02T00:00:00.000Z" },
		{
			confirmations: [
				{ kind: "plan-feature", subject: "lookup-tables" },
				{ kind: "connect-forwarder" },
				{ kind: "form-entry-sync-off" },
				{ kind: "commtrack-off" },
			],
			expectedEndings: 0,
		},
	);
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			const listed = JSON.parse(
				resultText(await call(client, GET, { app_id: APP })),
			);
			expect(listed.deployments[0].confirmations).toEqual([
				{
					kind: "plan-feature",
					subject: "lookup-tables",
					label: "Lookup Tables",
					confirmed_by: ACTOR,
					confirmed_at: expect.any(String),
				},
				{
					kind: "connect-forwarder",
					subject: "connect-forwarder",
					label: "A Connect forwarder",
					confirmed_by: ACTOR,
					confirmed_at: expect.any(String),
				},
				{
					kind: "form-entry-sync-off",
					subject: "form-entry-sync-off",
					label: "Sync Cases On Form Entry turned off",
					confirmed_by: ACTOR,
					confirmed_at: expect.any(String),
				},
				{
					kind: "commtrack-off",
					subject: "commtrack-off",
					label: "CommCare Supply turned off",
					confirmed_by: ACTOR,
					confirmed_at: expect.any(String),
				},
			]);

			const withdrawn = JSON.parse(
				resultText(
					await call(client, WITHDRAW, {
						app_id: APP,
						domain: "clinic",
						kind: "plan-feature",
						subject: "lookup-tables",
					}),
				),
			);
			expect(
				withdrawn.confirmations.map((item: { kind: string }) => item.kind),
			).toEqual(["connect-forwarder", "form-entry-sync-off", "commtrack-off"]);
			const withdrawnSync = JSON.parse(
				resultText(
					await call(client, WITHDRAW, {
						app_id: APP,
						domain: "clinic",
						kind: "form-entry-sync-off",
					}),
				),
			);
			expect(
				withdrawnSync.confirmations.map((item: { kind: string }) => item.kind),
			).toEqual(["connect-forwarder", "commtrack-off"]);
			const withdrawnSupply = JSON.parse(
				resultText(
					await call(client, WITHDRAW, {
						app_id: APP,
						domain: "clinic",
						kind: "commtrack-off",
					}),
				),
			);
			expect(
				withdrawnSupply.confirmations.map(
					(item: { kind: string }) => item.kind,
				),
			).toEqual(["connect-forwarder"]);
			expect(
				errorBody(
					await call(client, WITHDRAW, {
						app_id: APP,
						kind: "plan-feature",
						subject: "user_case",
					}),
				).error_type,
			).toBe("invalid_input");
		});
		expect(urls(peer)).toEqual([]);
	});
	expect(
		(await readDeployment(SCOPE, TARGET))?.confirmations.map(
			(item) => item.subject,
		),
	).toEqual(["connect-forwarder"]);
});

it("answers a withdrawal whose reads after it fault as withdrawn, leaving out what it could not read", async () => {
	await seed();
	await foldDeploymentAttempt(
		SCOPE,
		TARGET,
		"preflight",
		{ status: "succeeded", at: "2026-09-02T00:00:00.000Z" },
		{
			confirmations: [
				{ kind: "connect-forwarder" },
				{ kind: "form-entry-sync-off" },
			],
			expectedEndings: 0,
		},
	);
	const words = "Mother's Visit Checklist";
	const fault = () =>
		Object.assign(new Error(`could not read “${words}”`), { code: "57P01" });
	vi.mocked(currentResourceIdentities).mockRejectedValueOnce(fault());
	vi.mocked(holdTargetFacts).mockRejectedValueOnce(fault());
	vi.mocked(readDeploymentNovaRevisions).mockRejectedValueOnce(fault());
	vi.mocked(setupArtifactFor).mockRejectedValueOnce(fault());
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			const result = await call(client, WITHDRAW, {
				app_id: APP,
				domain: "clinic",
				kind: "connect-forwarder",
			});
			expect(result.isError, JSON.stringify(result)).not.toBe(true);
			const withdrawn = JSON.parse(resultText(result));
			expect(withdrawn).toMatchObject({
				app_id: APP,
				domain: "clinic",
				setup_artifact: null,
			});
			expect(
				withdrawn.confirmations.map((item: { kind: string }) => item.kind),
			).toEqual(["form-entry-sync-off"]);
			expect(withdrawn).not.toHaveProperty("kept");
			expect(withdrawn).not.toHaveProperty("nova_revision");
		});
		expect(urls(peer)).toEqual([]);
	});
	expect(
		(await readDeployment(SCOPE, TARGET))?.confirmations.map(
			(item) => item.kind,
		),
	).toEqual(["form-entry-sync-off"]);
	for (const line of [
		"[deployment] resource names unavailable after a write landed",
		"[deployment] kept list unavailable after a write landed",
		"[deployment] matched revisions unavailable after a write landed",
		"[deployment] setup artifact unavailable after a write landed",
	])
		expect(log.error).toHaveBeenCalledWith(line, undefined, {
			appId: APP,
			domain: "clinic",
			after: "withdraw",
			errorName: "Error",
			errorCode: "57P01",
		});
	expect(JSON.stringify(vi.mocked(log.error).mock.calls)).not.toContain(words);
});

it("refuses a withdrawal without the HQ write scope before any read", async () => {
	await seed();
	await asUser(
		async (client) => {
			expect(
				errorBody(
					await call(client, WITHDRAW, {
						app_id: APP,
						kind: "connect-forwarder",
					}),
				).error_type,
			).toBe("scope_missing");
		},
		ACTOR,
		["nova.read", "nova.hq.read"],
	);
});

/* The kept settings: what `get_deployment` reports of them and what
 * `refresh_deployment` with `kept_values` answers. The source reads are HQ's
 * own, retained by the proof lane (`proof/hq-reads/publish/source-live`), or
 * that read with fuzzy search turned on in CommCare HQ. */
const SOURCE_PATH = "/a/clinic/apps/source/working-app/";
const READ_AT = "2026-11-01T09:00:00.000Z";
/** What Nova's upload owned in the read: its two app settings. */
const OWNERSHIP: AppOwnership = {
	addOns: [],
	profileProperties: ["cc-show-saved", "cc-show-incomplete"],
	profileCustomProperties: [],
	autoGpsCapture: false,
};
function liveSource(): Record<string, unknown> {
	return JSON.parse(retainedBodyText(retainedPublishRead("source-live")));
}
function fuzzyOnSource(): Record<string, unknown> {
	const source = liveSource();
	const profile = source.profile as { properties: Record<string, string> };
	profile.properties["cc-fuzzy-search-enabled"] = "yes";
	return source;
}
/** Record a landed publish whose read-back of `source`, dated `observedAt`, is the baseline. */
async function publishedWithRead(
	source: Record<string, unknown>,
	observedAt = READ_AT,
) {
	const read = normalizeHqAppSource(source);
	if ("malformed" in read) throw new Error(read.malformed);
	await foldDeploymentAttempt(
		SCOPE,
		TARGET,
		"preflight",
		{ status: "succeeded", at: READ_AT },
		{ ensure: true, expectedEndings: 0 },
	);
	await recordRemoteResource(SCOPE, TARGET, {
		expectedEndings: 0,
		kind: "app",
		novaResourceId: APP,
		remoteId: "working-app",
		ownership: "nova-created",
		pushedRevision: 0,
		remoteRevision: 1,
		uploadedAt: READ_AT,
		baseline: {
			origin: "push",
			remoteAppId: "working-app",
			sourceGzip: gzipSync(Buffer.from(read.text, "utf8")),
			sourceBytes: read.bytes,
			sourceDigest: read.digest,
			ownership: OWNERSHIP,
			observedAt,
			discard: null,
			novaRevision: null,
			mediaFiles: { kind: "set", files: null },
			firstPublish: { kind: "set", list: null },
		},
	});
}
function sourceRequest(peer: MockAgent) {
	return peer.get(HOST).intercept({
		path: SOURCE_PATH,
		method: "GET",
		headers: { authorization: "ApiKey account:fixture-key" },
	});
}
function serveSource(peer: MockAgent, source: Record<string, unknown>) {
	sourceRequest(peer).reply(200, JSON.stringify(source), {
		headers: { "content-type": "application/json" },
	});
}
/** The one deployment's app baseline row, whole. */
async function baselines() {
	return h.db().selectFrom("app_deployment_baselines").selectAll().execute();
}
const KEPT_ARGS = { app_id: APP, ...TARGET, kept_values: true };

it("reports the kept settings to a viewer worded as the card words them, in the card's order, with the instant Nova read them", async () => {
	await seed(false);
	await publishedWithRead(fuzzyOnSource());
	const facts = await readTargetFacts(SCOPE, TARGET);
	if (facts === null) throw new Error("Expected the stored read's facts");
	const words = keptListFor(facts).map((label) => KEPT_LABELS[label]);
	expect(words).toContain("Fuzzy search in case lists");
	await withHttpPeer(async (peer) => {
		const body = await asUser(
			async (client) =>
				JSON.parse(resultText(await call(client, GET, { app_id: APP }))),
			"viewer",
			["nova.read", "nova.hq.read"],
		);
		expect(body.deployments[0].kept).toEqual({
			labels: words,
			observed_at: READ_AT,
		});
		expect(urls(peer)).toEqual([]);
	});
});

it("reads the kept settings again with kept_values, answers with the card's sentence and the deployment, and asks about no build", async () => {
	await seed(false);
	await publishedWithRead(liveSource());
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			serveSource(peer, fuzzyOnSource());
			const changed = await refresh(client, KEPT_ARGS);
			const stored = await readTargetFacts(SCOPE, TARGET);
			expect(stored?.observedAt).not.toBe(READ_AT);
			expect(changed).toMatchObject({
				app_id: APP,
				kept_refresh: "refreshed",
				message: "Updated. This is what CommCare HQ holds now.",
				domain: "clinic",
				state: "uploaded",
				hq_app_id: "working-app",
				kept: {
					labels: expect.arrayContaining(["Fuzzy search in case lists"]),
					observed_at: stored?.observedAt,
				},
				setup_artifact: { domain: "clinic", hqAppId: "working-app" },
			});

			serveSource(peer, fuzzyOnSource());
			const same = await refresh(client, KEPT_ARGS);
			expect(same).toMatchObject({
				kept_refresh: "refreshed",
				message: "Nothing has changed. This is still what CommCare HQ holds.",
				kept: { labels: changed.kept.labels },
			});
		});
		expect(urls(peer)).toEqual(
			[SOURCE_PATH, SOURCE_PATH].map((path) => ({
				method: "GET",
				fullUrl: HOST + path,
			})),
		);
	});
});

it("says the kept settings were updated when a value moved under a label listed before and after", async () => {
	/* A sign-in held at 12 hours, then set to one hour in CommCare HQ: the
	 * label "How long a sign-in lasts" is listed on both sides, and the
	 * value under it is what changed. */
	const signInFor = (seconds: string) => {
		const source = liveSource();
		const profile = source.profile as { properties: Record<string, string> };
		profile.properties["cc-login-duration-seconds"] = seconds;
		return source;
	};
	await seed(false);
	await publishedWithRead(signInFor("43200"));
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			serveSource(peer, signInFor("3600"));
			const moved = await refresh(client, KEPT_ARGS);
			expect(moved).toMatchObject({
				kept_refresh: "refreshed",
				message: "Updated. This is what CommCare HQ holds now.",
			});
			expect(moved.kept.labels).toContain("How long a sign-in lasts");
		});
	});
	const facts = await readTargetFacts(SCOPE, TARGET);
	expect(facts?.profileProperties["cc-login-duration-seconds"]).toBe("3600");
});

it("answers a read that could not be used with its sentence dated by the UTC day of the read the list stands on, and writes nothing", async () => {
	await seed(false);
	await publishedWithRead(liveSource());
	const before = await baselines();
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			sourceRequest(peer).reply(401, "");
			expect(await refresh(client, KEPT_ARGS)).toEqual({
				app_id: APP,
				kept_refresh: "key-not-accepted",
				message:
					"CommCare HQ didn't accept your saved API key, so these stay as of 1 November 2026. You can save a new key in Settings, then refresh again.",
			});
			sourceRequest(peer).reply(403, "");
			expect(await refresh(client, KEPT_ARGS)).toEqual({
				app_id: APP,
				kept_refresh: "no-permission",
				message:
					"CommCare HQ didn't let your account read this app, so these stay as of 1 November 2026. Reading it needs permission to edit apps in clinic. You can check the connected account, then refresh again.",
			});
		});
		expect(urls(peer)).toHaveLength(2);
	});
	expect(await baselines()).toEqual(before);
});

it("answers a change made in CommCare HQ with the card's sentence, points at read_hq_changes, and writes nothing", async () => {
	await seed(false);
	await publishedWithRead(liveSource());
	const before = await baselines();
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			serveSource(peer, { ...liveSource(), name: "Renamed in CommCare HQ" });
			expect(await refresh(client, KEPT_ARGS)).toEqual({
				app_id: APP,
				kept_refresh: "changed-in-hq",
				message: `${keptChangedInHqLine("1 November 2026")} \`read_hq_changes\` lists what changed.`,
			});
		});
		expect(urls(peer)).toHaveLength(1);
	});
	expect(await baselines()).toEqual(before);
});

it("answers superseded with the deployment as the publish that landed during the read left it", async () => {
	await seed(false);
	await publishedWithRead(liveSource());
	const publishedAgainAt = new Date(Date.now() + 60_000).toISOString();
	await withHttpPeer(async (peer) => {
		sourceRequest(peer).reply(async () => {
			await publishedWithRead(fuzzyOnSource(), publishedAgainAt);
			return { statusCode: 200, data: JSON.stringify(liveSource()) };
		});
		await asUser(async (client) => {
			expect(await refresh(client, KEPT_ARGS)).toMatchObject({
				kept_refresh: "superseded",
				message:
					"A publish or another read of CommCare HQ landed here while Nova was reading, so this is the latest Nova has.",
				hq_app_id: "working-app",
				kept: {
					labels: expect.arrayContaining(["Fuzzy search in case lists"]),
					observed_at: publishedAgainAt,
				},
			});
		});
	});
});

it("gives the tool's error with its sentence when the caller's connection cannot read the kept settings, and asks nothing", async () => {
	await seed(false);
	await publishedWithRead(liveSource());
	const before = await baselines();
	await h
		.db()
		.updateTable("user_settings")
		.set({ commcare_username: "" })
		.where("user_id", "=", ACTOR)
		.execute();
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			expect(errorBody(await call(client, REFRESH, KEPT_ARGS))).toMatchObject({
				error_type: "hq_not_configured",
				message:
					"CommCare HQ isn't connected on your account, so Nova can't read these again. You can add your API key in Settings, then refresh.",
			});
		});
		expect(urls(peer)).toEqual([]);
	});
	expect(await baselines()).toEqual(before);
});

it("answers a kept refresh whose write landed as landed when its list cannot be read after it, leaving `kept` out and saying so", async () => {
	await seed(false);
	await publishedWithRead(liveSource());
	const words = "Mother's Visit Checklist";
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			serveSource(peer, fuzzyOnSource());
			/* The list before the refresh reads in a snapshot of its own; the
			 * one after it faults. */
			vi.mocked(holdTargetFacts).mockRejectedValueOnce(
				Object.assign(new Error(`could not read “${words}”`), {
					code: "57P01",
				}),
			);
			const answer = await refresh(client, KEPT_ARGS);
			expect(answer).toMatchObject({
				app_id: APP,
				kept_refresh: "refreshed",
				message: keptListUnreadSentence("1 November 2026"),
				domain: "clinic",
				state: "uploaded",
			});
			expect(answer).not.toHaveProperty("kept");
		});
	});
	const stored = await readTargetFacts(SCOPE, TARGET);
	expect(stored?.profileProperties["cc-fuzzy-search-enabled"]).toBe("yes");
	expect(log.error).toHaveBeenCalledWith(
		"[deployment] kept list unavailable after a write landed",
		undefined,
		{
			appId: APP,
			domain: "clinic",
			after: "kept-refresh",
			errorName: "Error",
			errorCode: "57P01",
		},
	);
	expect(JSON.stringify(vi.mocked(log.error).mock.calls)).not.toContain(words);
});

/* A check and a kept refresh write before the answer reads the revisions
 * CommCare HQ's copy matches. A fault reading them then answers the write
 * that landed, with `nova_revision` left out rather than read as none. */
it("answers a check and a kept refresh whose write landed as landed when the revisions read after it faults, leaving nova_revision out", async () => {
	await seed(false);
	await publishedWithRead(liveSource());
	const fault = () =>
		Object.assign(new Error("could not read “Visits”"), { code: "57P01" });
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			ready(peer);
			vi.mocked(readDeploymentNovaRevisions).mockRejectedValueOnce(fault());
			const checked = await refresh(client);
			expect(checked).toMatchObject({
				app_id: APP,
				state: "runnable",
				hq_app_id: "working-app",
			});
			expect(checked).not.toHaveProperty("nova_revision");

			serveSource(peer, fuzzyOnSource());
			vi.mocked(readDeploymentNovaRevisions).mockRejectedValueOnce(fault());
			const kept = await refresh(client, KEPT_ARGS);
			expect(kept).toMatchObject({
				kept_refresh: "refreshed",
				message: "Updated. This is what CommCare HQ holds now.",
				kept: {
					labels: expect.arrayContaining(["Fuzzy search in case lists"]),
				},
			});
			expect(kept).not.toHaveProperty("nova_revision");

			/* The deployment reads back whole. */
			const [after] = JSON.parse(
				resultText(await call(client, GET, { app_id: APP })),
			).deployments;
			expect(after).toMatchObject({ state: "runnable", nova_revision: null });
		});
	});
	for (const after of ["check-status", "kept-refresh"])
		expect(log.error).toHaveBeenCalledWith(
			"[deployment] matched revisions unavailable after a write landed",
			undefined,
			{
				appId: APP,
				domain: "clinic",
				after,
				errorName: "Error",
				errorCode: "57P01",
			},
		);
	expect(JSON.stringify(vi.mocked(log.error).mock.calls)).not.toContain(
		"Visits",
	);
});

it("requires both HQ grants to stop a managed physical mapping and accepts its unchanged ending receipt", async () => {
	const owner = "stop-owner";
	const appId = testUuid("stop-profile");
	await h.seedProjectMember(owner, PROJECT, "owner");
	const remote = "7".repeat(32);
	const birth = await birthAdoptedApp(h, {
		appId,
		projectId: PROJECT,
		actorUserId: owner,
		target: TARGET,
		remoteAppId: remote,
	});
	await sql`INSERT INTO app_deployment_installation_profiles(deployment_id,nova_profile_uuid,profile_key) VALUES (${birth.deployment.deployment.id},${testUuid("profile-for-stop")},'training')`.execute(
		h.db(),
	);
	const args = { app_id: appId, ...TARGET, hq_app_id: remote };
	const stop = async (scopes: string[]) => {
		const ctx = await installationCredential(h.db(), owner, scopes);
		return withMcpClient(
			(server) => registerStopPublishing(server, ctx),
			(client) => call(client, STOP, args),
		);
	};
	const write = ["nova.read", "nova.write", "nova.hq.write"];
	expect(errorBody(await stop(write))).toMatchObject({
		error_type: "scope_missing",
		required_scope: "nova.hq.import",
	});
	expect((await readDeployment(birth.scope, TARGET))?.deployment.endings).toBe(
		0,
	);
	expect(
		JSON.parse(resultText(await stop([...write, "nova.hq.import"]))).state,
	).toBe("ended");
	expect(JSON.parse(resultText(await stop(write))).state).toBe("ended");
});

it("says where an app came from and where Nova stopped publishing, and lets only an admin or owner stop", async () => {
	const BROUGHT_IN_APP = testUuid("brought-in-app");
	const HQ_APP = "c".repeat(32);
	await h.seedProjectMember("owner-person", PROJECT, "owner");
	await h.seedProjectMember(ACTOR, PROJECT, "editor");
	await birthAdoptedApp(h, {
		appId: BROUGHT_IN_APP,
		projectId: PROJECT,
		actorUserId: "owner-person",
		target: TARGET,
		remoteAppId: HQ_APP,
	});
	const args = { app_id: BROUGHT_IN_APP, ...TARGET, hq_app_id: HQ_APP };
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			const before = JSON.parse(
				resultText(await call(client, GET, { app_id: BROUGHT_IN_APP })),
			);
			expect(before.deployments).toHaveLength(1);
			expect(before.deployments[0]).toMatchObject({
				domain: "clinic",
				hq_app_id: HQ_APP,
				ownership: "adopted",
				brought_in: { at: BIRTH_AT.toISOString(), by: "owner-person" },
				ending: null,
			});

			/* An editor sees the deployment and may publish to it, so the
			 * answer names who can stop rather than finding nothing. */
			expect(errorBody(await call(client, STOP, args))).toEqual({
				error_type: "permission_denied",
				message:
					"Only an admin or owner of this Project can stop publishing here. You can ask one of them to.",
				app_id: BROUGHT_IN_APP,
			});
		});
		/* A viewer cannot edit the app, so it finds nothing to stop, as the
		 * description says. */
		await h.seedProjectMember("viewer-person", PROJECT, "viewer");
		await asUser(async (client) => {
			expect(errorBody(await call(client, STOP, args))).toMatchObject({
				error_type: "not_found",
			});
		}, "viewer-person");
		const unchanged = await readDeployment(
			{ ...SCOPE, appId: BROUGHT_IN_APP },
			TARGET,
		);
		expect(unchanged?.deployment.state).not.toBe("ended");

		await asUser(async (client) => {
			const stopped = JSON.parse(resultText(await call(client, STOP, args)));
			expect(stopped).toMatchObject({
				app_id: BROUGHT_IN_APP,
				server: "india",
				domain: "clinic",
				state: "ended",
				hq_app_id: null,
				brought_in: null,
				ending: {
					by: "owner-person",
					reason: "stopped",
					held_by_another_app: false,
					hq_app_id: HQ_APP,
				},
				setup_artifact: expect.any(Object),
			});
			expect(stopped.ending.message).toBe(
				endedLine(
					{
						byName: "owner-person",
						reason: "stopped",
						heldByAnotherApp: false,
					},
					driftDate(stopped.ending.at),
				),
			);
			const after = JSON.parse(
				resultText(await call(client, GET, { app_id: BROUGHT_IN_APP })),
			);
			expect(after.deployments[0].ending).toEqual(stopped.ending);
		}, "owner-person");

		/* Another Nova app brings that HQ app in. The ending says so and
		 * names the HQ app nowhere, so no client offers a way back to an app
		 * that is no longer this one's. */
		await birthAdoptedApp(h, {
			appId: testUuid("taker-app"),
			projectId: PROJECT,
			actorUserId: "owner-person",
			target: TARGET,
			remoteAppId: HQ_APP,
		});
		await asUser(async (client) => {
			const taken = JSON.parse(
				resultText(await call(client, GET, { app_id: BROUGHT_IN_APP })),
			);
			const { ending } = taken.deployments[0];
			expect(ending).toMatchObject({
				by: "owner-person",
				reason: "stopped",
				held_by_another_app: true,
			});
			expect(ending).not.toHaveProperty("hq_app_id");
			expect(ending.message).toBe(
				endedLine(
					{
						byName: "owner-person",
						reason: "stopped",
						heldByAnotherApp: true,
					},
					driftDate(ending.at),
				),
			);
			expect(JSON.stringify(taken)).not.toContain(HQ_APP);
		}, "owner-person");
		/* Stopping asks CommCare HQ nothing. */
		expect(urls(peer)).toEqual([]);
	});
});

/* The ending commits before anything the answer shows is read. A fault
 * reading it then must not answer an error: the agent would stop again and
 * be told there is nothing to stop. Each read the tool makes after the
 * ending catches its own store faults today, so the fault is made at the
 * tool's own calls: the names it reads, and the setup notes the stop reads. */
it("answers a stop whose reads after the ending fault as stopped, with a null setup artifact", async () => {
	const BROUGHT_IN_APP = testUuid("faulting-stop-app");
	const HQ_APP = "d".repeat(32);
	await h.seedProjectMember("owner-person", PROJECT, "owner");
	await birthAdoptedApp(h, {
		appId: BROUGHT_IN_APP,
		projectId: PROJECT,
		actorUserId: "owner-person",
		target: TARGET,
		remoteAppId: HQ_APP,
	});
	const args = { app_id: BROUGHT_IN_APP, ...TARGET, hq_app_id: HQ_APP };
	const words = "Mother's Visit Checklist";
	const service = await vi.importActual<
		typeof import("@/lib/deployment/service")
	>("@/lib/deployment/service");
	vi.mocked(currentResourceIdentities).mockRejectedValueOnce(
		Object.assign(new Error(`could not read “${words}”`), { code: "57P01" }),
	);
	vi.mocked(stopPublishing).mockImplementationOnce(async (...stop) => ({
		...(await service.stopPublishing(...stop)),
		artifact: null,
	}));
	await asUser(async (client) => {
		const result = await call(client, STOP, args);
		expect(result.isError, JSON.stringify(result)).not.toBe(true);
		const stopped = JSON.parse(resultText(result));
		expect(stopped).toMatchObject({
			app_id: BROUGHT_IN_APP,
			domain: "clinic",
			state: "ended",
			left_behind: [],
			ending: { by: "owner-person", reason: "stopped", hq_app_id: HQ_APP },
			setup_artifact: null,
		});
		expect(log.error).toHaveBeenCalledWith(
			"[deployment] resource names unavailable after a write landed",
			undefined,
			{
				appId: BROUGHT_IN_APP,
				domain: "clinic",
				after: "stop",
				errorName: "Error",
				errorCode: "57P01",
			},
		);
		expect(JSON.stringify(vi.mocked(log.error).mock.calls)).not.toContain(
			words,
		);

		/* The stop landed: a second one, as a retry sends it, answers the
		 * same stop, and the deployment reads back with its setup notes. */
		const again = JSON.parse(resultText(await call(client, STOP, args)));
		expect(again).toMatchObject({ state: "ended", ending: stopped.ending });
		/* A stop of an HQ app this deployment does not publish to stops
		 * nothing, and its tag says to read the deployment again. */
		expect(
			errorBody(
				await call(client, STOP, { ...args, hq_app_id: "e".repeat(32) }),
			),
		).toMatchObject({ error_type: "deployment_changed" });
		const after = JSON.parse(
			resultText(await call(client, GET, { app_id: BROUGHT_IN_APP })),
		);
		expect(after.deployments[0]).toMatchObject({
			state: "ended",
			ending: stopped.ending,
		});
	}, "owner-person");
});

it.each([
	["android", "web-apps"],
	["web-apps", "android"],
] as const)(
	"keeps Check status and the read-only setup guide on the published %s app after the draft changes to %s",
	async (published, draft) => {
		await seed(false, published);
		const horizon = await writeHqRoundTripHorizon(h.db(), APP, "Visits");
		await record("working-app", TARGET, horizon);
		await commitGuardedBatchProposal({
			appId: APP,
			expectedProjectId: PROJECT,
			batchId: crypto.randomUUID(),
			kind: "autosave",
			actorUserId: ACTOR,
			mutations: [{ kind: "setAppSettings", settings: { runsOnlyOn: draft } }],
		});
		await withHttpPeer(async (peer) => {
			ready(peer, PROFILE, 200, published === "android");
			await asUser(async (client) => {
				const deployments = JSON.parse(
					resultText(await call(client, GET, { app_id: APP })),
				).deployments;
				const checked = await refresh(client);
				expect(checked.state).toBe("runnable");
				for (const result of [deployments[0], checked]) {
					const sections = result.setup_artifact.sections as {
						id: string;
						caveats: string[];
					}[];
					expect(sections.some((s) => s.id === "web-apps")).toBe(
						published === "web-apps",
					);
					const release = sections.find((s) => s.id === "build-and-release");
					expect(release?.caveats.join(" ")).toContain(
						published === "android"
							? "offline Android installation"
							: "This app runs in Web Apps only",
					);
				}
			});
			expect(
				urls(peer).some((request) => request.fullUrl.endsWith(DETAIL_PATH)),
			).toBe(published === "android");
		});
	},
);
