/** Actual app/credential admission and HTTP decoding for the semantic compatibility tool. */

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { Client } from "@modelcontextprotocol/client";
import type { MockAgent } from "undici";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withHttpPeer } from "@/__tests__/helpers/httpPeer";
import { installationCredential } from "@/__tests__/helpers/installationCredential";
import {
	retainedBodyJson,
	retainedPublishRead,
} from "@/__tests__/helpers/retainedHqReads";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { connectWireFixtures } from "@/lib/commcare/__tests__/connectWireFixtures";
import { decrypt } from "@/lib/commcare/encryption";
import { expandDoc } from "@/lib/commcare/expander";
import { parseHqAppSource } from "@/lib/commcare/hq/appSource";
import { locationOwnerFixture } from "@/lib/commcare/locations/__tests__/locationOwnerFixture";
import { lookupSessionApp } from "@/lib/commcare/reader/caseList/__tests__/lookupSessionApp";
import { targetWireIdentity } from "@/lib/commcare/wireIdentity";
import { commitGuardedBatchProposal } from "@/lib/db/__tests__/admittedWriterTestHelpers";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import {
	heldPlacementApp,
	holdOperation,
} from "@/lib/db/__tests__/heldPlacementApp";
import { claimHqAppInTransaction } from "@/lib/db/hqAppClaims";
import { withAppTx } from "@/lib/db/pg";
import {
	birthAdoptedApp,
	OWNERSHIP,
} from "@/lib/deployment/__tests__/adoptedBirth";
import { stopHere } from "@/lib/deployment/__tests__/stopHere";
import { adoptedAppBaselineWrite } from "@/lib/deployment/adoption";
import { narrowingTo } from "@/lib/deployment/platformNarrowing";
import {
	createInputFor,
	fixtureKey,
	reviewOf,
	seedFixtureConnection,
	serveFixtureApp,
} from "@/lib/deployment/reading/__tests__/adoptionFixture";
import { adoptionExportBoundary } from "@/lib/deployment/reading/adoptionBoundary";
import { createFromReview } from "@/lib/deployment/reading/create";
import {
	authorizeBringIn,
	readHqAppForReview,
} from "@/lib/deployment/reading/read";
import {
	foldDeploymentAttempt,
	recordAdoptedDeploymentInTransaction,
	recordRemoteResource,
} from "@/lib/deployment/store";
import { EMPTY_TARGET_IDENTITY } from "@/lib/deployment/targetIdentity";
import { plainColumn } from "@/lib/domain";
import {
	FIRST_PUBLISH_TOUCHES_WORKERS,
	type FirstPublishChangeId,
} from "@/lib/publish/firstPublishChangeIds";
import { firstPublishLines } from "@/lib/publish/firstPublishCopy";
import {
	COMMTRACK_OFF,
	CONNECT_FORWARDER,
	FLAT_LOCATION_FIXTURE,
	PLAN_FEATURES,
	webAppsWhereMissing,
} from "@/lib/publish/planFeatures";
import { PUBLISH_PLAN_CREATES_BESIDE } from "@/lib/publish/stopPublishing";
import { loadAppBlueprint } from "../loadApp";
import { registerCheckProjectSpaceCompatibility } from "../tools/checkProjectSpaceCompatibility";
import { registerUploadAppToHq } from "../tools/uploadAppToHq";
import { withMcpClient } from "./client";
import { resultContentText, resultText } from "./resultText";

// KMS is the remaining external service boundary. The production settings
// reader must select this ciphertext; the actual HTTP request must use its
// returned plaintext. Neither settings nor the HQ client is replaced.
vi.mock("@/lib/commcare/encryption", () => ({ decrypt: vi.fn() }));
beforeEach(() => {
	vi.mocked(decrypt).mockReset();
	vi.mocked(decrypt).mockResolvedValue("fixture-key");
});
const h = setupAppStateTestDb("mcp_compatibility_", { authSchema: "migrated" });
const ACTOR = "viewer",
	PROJECT = "program",
	APP = "compatibility-app";
const HOST = "https://india.commcarehq.org";
const CURRENT = "check_project_space_compatibility";
const visible = {
	meta: { total_count: 1 },
	objects: [{ domain_name: "clinic", project_name: "Clinic" }],
};
const empty = { meta: { total_count: 0 }, objects: [] };
function asUser<T>(
	run: (client: Client) => Promise<T>,
	userId = ACTOR,
	scopes = ["nova.read", "nova.write", "nova.hq.read"],
) {
	return withMcpClient((server) => {
		const ctx = { userId, scopes, authKind: "oauth" as const };
		registerCheckProjectSpaceCompatibility(server, ctx);
	}, run);
}
function seededDoc(mode: "entry" | "search" | "plain" = "entry") {
	const doc = buildDoc({
		appName: "Clinic intake",
		...(mode === "search" && {
			caseTypes: [{ name: "patient", properties: [] }],
		}),
		modules: [
			{
				name: "Intake",
				...(mode === "search" && {
					caseType: "patient",
					caseSearchConfig: {},
					caseListConfig: {
						columns: [plainColumn(testUuid("column"), "case_name", "Name")],
						searchInputs: [],
					},
				}),
				forms: [
					{
						name: "Visit",
						type: mode === "search" ? "followup" : "survey",
						fields: [{ id: "note", kind: "text" }],
					},
				],
			},
		],
	});
	if (mode !== "entry") return doc;
	return editDoc(doc, (doc) => {
		Object.values(doc.forms)[0].entryPoint = {
			uuid: testUuid("entry"),
			id: "visit",
		};
	});
}
async function seed(mode: "entry" | "search" | "plain" = "entry") {
	const doc = seededDoc(mode);
	await h.seedAppWithBlueprint(doc, {
		id: APP,
		owner: "creator",
		projectId: PROJECT,
	});
	await h.seedProjectMember(ACTOR, PROJECT, "viewer");
	await loadAppBlueprint(APP, ACTOR);
}
async function settings() {
	await h
		.db()
		.insertInto("user_settings")
		.values({
			user_id: ACTOR,
			commcare_username: "account@dimagi.com",
			commcare_api_key: "stored-ciphertext",
			commcare_server: "india",
			approved_domains: JSON.stringify([
				{ name: "clinic", displayName: "Clinic" },
				{ name: "training", displayName: "Training" },
			]),
			updated_at: new Date(),
		})
		.execute();
}
function reply(
	peer: MockAgent,
	path: string,
	body: unknown,
	status = 200,
	contentType = "application/json",
) {
	peer
		.get(HOST)
		.intercept({
			method: "GET",
			path,
			headers: { authorization: "ApiKey account@dimagi.com:fixture-key" },
		})
		.reply(status, typeof body === "string" ? body : JSON.stringify(body), {
			headers: { "content-type": contentType },
		});
}
function calls(peer: MockAgent) {
	return (
		peer
			.getCallHistory()
			?.calls()
			.map(({ method, fullUrl }) => ({ method, fullUrl })) ?? []
	);
}
async function payload(
	client: Client,
	name = CURRENT,
	args: Record<string, unknown> = { app_id: APP, domain: "clinic" },
) {
	const result = await client.callTool({ name, arguments: args });
	expect(result.isError, JSON.stringify(result)).not.toBe(true);
	return JSON.parse(resultText(result));
}
const deepLinkCapability = {
	id: "deep-links",
	label: "Deep links",
	description:
		"Lets an authenticated link open a named destination in the app.",
	reasons: ["The app has named entry points for authenticated links."],
};
/**
 * What the seeded app asks to confirm: it runs in Web Apps and on Android,
 * so the Web-Based Apps plan feature, with what a person can do where the
 * plan lacks it, and no project-space setting.
 */
function webAppsToConfirm() {
	return {
		plan_features: [
			{
				id: "web-apps",
				label: PLAN_FEATURES["web-apps"].label,
				plans: PLAN_FEATURES["web-apps"].plans,
				consequence: PLAN_FEATURES["web-apps"].consequence,
				reasons: ["This app runs in Web Apps."],
				where_missing: webAppsWhereMissing(narrowingTo(seededDoc(), "android")),
				state: "needs_confirmation",
			},
		],
		flat_location_fixture: null,
		connect_forwarder: null,
		form_entry_sync_off: null,
		commtrack_off: null,
		placement_moves: null,
	};
}
function report(state: "available" | "missing" | "unverified" | "not_checked") {
	const requirement = { ...deepLinkCapability, state };
	const checked = state !== "not_checked";
	return {
		status:
			state === "not_checked"
				? "not_checked"
				: state === "available"
					? "ready"
					: "blocked",
		...(checked && { target_domain: "clinic" }),
		required_capabilities: [requirement],
		blockers:
			state === "missing" || state === "unverified" ? [requirement] : [],
		advisories: [],
		support_email: "support@dimagi.com",
		docs_url: "https://docs.commcare.app/project-space-compatibility",
		message:
			state === "available"
				? "This project space supports everything this app uses."
				: state === "not_checked"
					? "Choose a project space that supports everything this app uses."
					: state === "missing"
						? "This project space isn't ready for this app. It doesn't support Deep links. Ask a project-space administrator or Dimagi Support to enable that support, then check again."
						: "This project space isn't ready for this app. Nova couldn't confirm Deep links. Nothing has been sent. Check your CommCare HQ connection, then try again.",
	};
}

it("checks the selected deployment over HTTP and returns semantic compatibility", async () => {
	await seed();
	await settings();
	const before = await h.readAppRow(APP);
	await withHttpPeer(async (peer) => {
		for (let i = 0; i < 1; i++) {
			reply(peer, "/api/user_domains/v1/?limit=100", visible);
			reply(
				peer,
				"/api/user_domains/v1/?limit=100&feature_flag=session_endpoints",
				visible,
			);
		}
		await asUser(async (client) => {
			const current = await payload(client, CURRENT, {
				app_id: APP,
				domain: "  clinic  ",
			});
			expect(current).toEqual({
				app_id: APP,
				app_name: "Clinic intake",
				project_space_compatibility: report("available"),
				...webAppsToConfirm(),
				/* The app has not reached the project space. */
				first_publish: null,
				new_app_beside: null,
			});
		});
		expect(calls(peer)).toEqual(
			Array.from({ length: 1 }, () =>
				[
					"/api/user_domains/v1/?limit=100",
					"/api/user_domains/v1/?limit=100&feature_flag=session_endpoints",
				].map((path) => ({ method: "GET", fullUrl: HOST + path })),
			).flat(),
		);
	});
	expect(vi.mocked(decrypt).mock.calls).toEqual([["stored-ciphertext"]]);
	expect(await h.readAppRow(APP)).toEqual(before);
	expect(await h.db().selectFrom("app_changes").selectAll().execute()).toEqual(
		[],
	);
});

it.each([
	{ label: "disabled", status: 200, body: empty, state: "missing" as const },
	{
		label: "unknown upstream setting",
		status: 400,
		body: "private upstream diagnostic",
		state: "unverified" as const,
	},
	{
		label: "malformed response",
		status: 200,
		body: { objects: [] },
		state: "unverified" as const,
	},
	{
		label: "pagination that drops the private capability filter",
		status: 200,
		body: {
			...visible,
			meta: {
				total_count: 2,
				next: "/api/user_domains/v1/?limit=100&offset=100",
			},
		},
		state: "unverified" as const,
	},
])(
	"distinguishes $label from confirmed availability without leaking upstream diagnostics",
	async ({ status, body, state }) => {
		await seed();
		await settings();
		await withHttpPeer(async (peer) => {
			reply(peer, "/api/user_domains/v1/?limit=100", visible);
			reply(
				peer,
				"/api/user_domains/v1/?limit=100&feature_flag=session_endpoints",
				body,
				status,
			);
			await asUser(async (client) =>
				expect(await payload(client)).toEqual({
					app_id: APP,
					app_name: "Clinic intake",
					project_space_compatibility: report(state),
					...webAppsToConfirm(),
					first_publish: null,
					new_app_beside: null,
				}),
			);
			expect(calls(peer)).toHaveLength(2);
		});
	},
);

it("reads revoked live HQ membership as not-a-member and performs no private setting probes", async () => {
	await seed();
	await settings();
	await withHttpPeer(async (peer) => {
		reply(peer, "/api/user_domains/v1/?limit=100", empty);
		await asUser(async (client) => {
			const requirement = {
				...deepLinkCapability,
				state: "unverified",
				issue: "not-a-member",
			};
			expect((await payload(client)).project_space_compatibility).toEqual({
				...report("unverified"),
				issue: "not-a-member",
				required_capabilities: [requirement],
				blockers: [requirement],
				message:
					"Nova couldn't check “clinic” because the connected CommCare HQ account is no longer a member of it. Once that account joins the project space again, or you connect a different account in Settings, publishing can continue.",
			});
		});
		expect(calls(peer)).toEqual([
			{ method: "GET", fullUrl: `${HOST}/api/user_domains/v1/?limit=100` },
		]);
	});
});

it("refuses missing scope, foreign apps and unreachable targets before KMS or HTTP", async () => {
	await seed();
	await h.seedApp({
		id: "foreign",
		owner: "other",
		project_id: "foreign-project",
	});
	await withHttpPeer(async (peer) => {
		for (const name of [CURRENT]) {
			await asUser(
				async (client) => {
					const result = await client.callTool({
						name,
						arguments: { app_id: APP, domain: "clinic" },
					});
					expect(result.isError).toBe(true);
					expect(JSON.stringify(result)).toContain("scope_missing");
				},
				ACTOR,
				["nova.read", "nova.write"],
			);
			await asUser(async (client) => {
				for (const app_id of ["foreign", "missing"])
					expect(
						await client.callTool({
							name,
							arguments: { app_id, domain: "clinic" },
						}),
					).toEqual({
						isError: true,
						content: [
							{
								type: "text",
								text: JSON.stringify({
									error_type: "not_found",
									message: "App not found.",
									app_id,
								}),
							},
						],
					});
				expect(
					await client.callTool({
						name,
						arguments: { app_id: APP, domain: "clinic" },
					}),
				).toEqual({
					isError: true,
					content: [
						{
							type: "text",
							text: JSON.stringify({
								error_type: "hq_not_configured",
								message:
									"CommCare HQ is not configured. Add your HQ credentials in Settings before checking a project space.",
								app_id: APP,
							}),
						},
					],
				});
			});
		}
		await settings();
		await asUser(async (client) => {
			for (const name of [CURRENT]) {
				const result = await client.callTool({
					name,
					arguments: { app_id: APP, domain: "outside" },
				});
				expect(result.isError).toBe(true);
				expect(JSON.stringify(result)).toContain("domain_not_authorized");
				for (const domain of ["", "   ", 42]) {
					const invalid = await client.callTool({
						name,
						arguments: { app_id: APP, domain },
					});
					expect(invalid.isError).toBe(true);
					expect(JSON.stringify(invalid)).toContain("Input validation error");
				}
			}
		});
		expect(calls(peer)).toEqual([]);
		expect(decrypt).not.toHaveBeenCalled();
	});
});

it("needs no decryption or HTTP when the app has no target-specific capability requirements", async () => {
	await seed("plain");
	await settings();
	await withHttpPeer(async (peer) => {
		await asUser(async (client) => {
			expect((await payload(client)).project_space_compatibility).toEqual({
				status: "not_needed",
				target_domain: "clinic",
				required_capabilities: [],
				blockers: [],
				advisories: [],
				support_email: "support@dimagi.com",
				docs_url: "https://docs.commcare.app/project-space-compatibility",
				message:
					"This app can run without any additional project-space support.",
			});
		});
		expect(calls(peer)).toEqual([]);
		expect(decrypt).not.toHaveBeenCalled();
	});
});

it.each([200, 403])(
	"keeps a missing search optimization advisory separate from runtime access (%s)",
	async (status) => {
		await seed("search");
		await settings();
		await withHttpPeer(async (peer) => {
			const paths = [
				"/api/user_domains/v1/?limit=100",
				"/api/user_domains/v1/?limit=100&feature_flag=search_claim",
				"/api/user_domains/v1/?limit=100&feature_flag=custom_properties",
				"/a/clinic/phone/search/?case_type=__nova_compatibility_probe__",
			];
			reply(peer, paths[0], visible);
			reply(peer, paths[1], visible);
			reply(peer, paths[2], empty);
			reply(
				peer,
				paths[3],
				status === 200 ? "<fixture/>" : "Forbidden",
				status,
				status === 200 ? "text/xml; charset=utf-8" : "text/plain",
			);
			await asUser(async (client) => {
				const result = (await payload(client)).project_space_compatibility;
				const requirement = {
					id: "case-search",
					label: "Case search",
					description:
						"Lets workers search across cases that are not already available in the app.",
					reasons: [
						"The app searches for cases that may not already be available.",
					],
					state: status === 200 ? "available" : "unverified",
					...(status === 403 && { issue: "connected-account-permission" }),
				};
				expect(result).toEqual({
					status: status === 200 ? "ready" : "blocked",
					target_domain: "clinic",
					required_capabilities: [requirement],
					blockers: status === 200 ? [] : [requirement],
					advisories: [
						{
							id: "large-search-performance",
							title: "Large searches may open more slowly",
							description:
								"Large Search results may take longer to open when the faster path is unavailable.",
							reasons: requirement.reasons,
							state: "missing",
							message:
								"This project space doesn't support the faster path for large Search results. Large results may take longer to open.",
						},
					],
					support_email: "support@dimagi.com",
					docs_url: "https://docs.commcare.app/project-space-compatibility",
					message:
						status === 200
							? "This project space supports everything this app uses."
							: "This project space isn't ready for this app. Nova couldn't confirm Case search because the connected CommCare HQ account does not have Mobile App Access. Nothing has been sent. Ask a project-space administrator to add that permission to the connected account, then check again.",
				});
			});
			expect(
				calls(peer).sort((a, b) => a.fullUrl.localeCompare(b.fullUrl)),
			).toEqual(
				paths
					.map((path) => ({ method: "GET", fullUrl: HOST + path }))
					.sort((a, b) => a.fullUrl.localeCompare(b.fullUrl)),
			);
		});
	},
);

it("returns what an upload there asks to confirm, each with its state from the deployment's ledger", async () => {
	const connect = connectWireFixtures().find(
		(fixture) => fixture.name === "deliver-default",
	)?.doc;
	if (connect === undefined) throw new Error("No Connect fixture");
	await h.seedAppWithBlueprint(connect, {
		id: APP,
		owner: "creator",
		projectId: PROJECT,
	});
	await h.seedProjectMember(ACTOR, PROJECT, "viewer");
	await h.seedProjectMember("confirmer", PROJECT, "editor");
	await settings();
	await foldDeploymentAttempt(
		{
			appId: APP,
			projectId: PROJECT,
			role: "editor",
			actorUserId: "confirmer",
		},
		{ server: "india", domain: "clinic" },
		"preflight",
		{ status: "succeeded", at: "2026-10-16T00:00:00.000Z" },
		{
			ensure: true,
			confirmations: [{ kind: "plan-feature", subject: "data-forwarding" }],
			expectedEndings: 0,
		},
	);
	await withHttpPeer(async () => {
		await asUser(async (client) => {
			const checked = await payload(client);
			expect(checked.plan_features).toEqual([
				{
					id: "worker-records",
					label: PLAN_FEATURES["worker-records"].label,
					plans: PLAN_FEATURES["worker-records"].plans,
					consequence: PLAN_FEATURES["worker-records"].consequence,
					reasons: ["Activity reads worker information."],
					where_missing: null,
					state: "needs_confirmation",
				},
				{
					id: "data-forwarding",
					label: PLAN_FEATURES["data-forwarding"].label,
					plans: PLAN_FEATURES["data-forwarding"].plans,
					consequence: PLAN_FEATURES["data-forwarding"].consequence,
					reasons: [
						"Activity sends a deliver unit to CommCare Connect.",
						"Record & review sends a task to CommCare Connect.",
					],
					where_missing: null,
					state: "confirmed",
					confirmed_by: "confirmer",
					confirmed_at: expect.any(String),
				},
			]);
			expect(checked.connect_forwarder).toEqual({
				label: CONNECT_FORWARDER.label,
				consequence: CONNECT_FORWARDER.consequence,
				reasons: [
					"Activity sends a deliver unit to CommCare Connect.",
					"Record & review sends a task to CommCare Connect.",
				],
				where_missing: CONNECT_FORWARDER.whereMissing,
				state: "needs_confirmation",
			});
			expect(checked.flat_location_fixture).toBeNull();
		});
	});
});

it("asks about the flat location list for an app whose form sets an owner from a place", async () => {
	await h.seedAppWithBlueprint(locationOwnerFixture("direct"), {
		id: APP,
		owner: "creator",
		projectId: PROJECT,
	});
	await h.seedProjectMember(ACTOR, PROJECT, "viewer");
	await settings();
	await withHttpPeer(async () => {
		await asUser(async (client) => {
			expect((await payload(client)).flat_location_fixture).toEqual({
				label: FLAT_LOCATION_FIXTURE.label,
				consequence: FLAT_LOCATION_FIXTURE.consequence,
				reasons: [
					"Transfer sets a case's owner from a place in your organization.",
				],
				where_missing: FLAT_LOCATION_FIXTURE.whereMissing,
				state: "needs_confirmation",
			});
		});
	});
});

it("asks about CommCare Supply for an advanced menu whose case list is its own menu item, and reads a confirmation on record as confirmed", async () => {
	await h.seedAppWithBlueprint(
		buildDoc(
			{
				appName: "Supplies",
				caseTypes: [
					{
						name: "household",
						properties: [{ name: "case_name", label: "Name" }],
					},
				],
				modules: [
					{
						uuid: "supply-households",
						name: "Households",
						caseType: "household",
						caseListMenuItem: {},
						caseListConfig: {
							columns: [
								plainColumn(testUuid("supply-column"), "case_name", "Name"),
							],
							searchInputs: [],
						},
						forms: [
							{
								name: "Household visit",
								type: "followup",
								fields: [{ id: "visit_note", kind: "text" }],
							},
						],
					},
				],
			},
			(doc) => {
				const households = testUuid("supply-households");
				doc.modules[households] = {
					...doc.modules[households],
					heldKind: "advanced",
				};
			},
		),
		{ id: APP, owner: "creator", projectId: PROJECT },
	);
	await h.seedProjectMember(ACTOR, PROJECT, "viewer");
	await h.seedProjectMember("confirmer", PROJECT, "editor");
	await settings();
	const asked = {
		label: COMMTRACK_OFF.label,
		consequence: COMMTRACK_OFF.consequence,
		reasons: [
			"Households shows its case list as its own menu item, in a menu CommCare HQ builds as advanced.",
		],
		where_missing: COMMTRACK_OFF.whereMissing,
	};
	await withHttpPeer(async () => {
		await asUser(async (client) => {
			expect((await payload(client)).commtrack_off).toEqual({
				...asked,
				state: "needs_confirmation",
			});
		});
	});
	await foldDeploymentAttempt(
		{
			appId: APP,
			projectId: PROJECT,
			role: "editor",
			actorUserId: "confirmer",
		},
		{ server: "india", domain: "clinic" },
		"preflight",
		{ status: "succeeded", at: "2026-11-01T00:00:00.000Z" },
		{
			ensure: true,
			confirmations: [{ kind: "commtrack-off" }],
			expectedEndings: 0,
		},
	);
	await withHttpPeer(async () => {
		await asUser(async (client) => {
			expect((await payload(client)).commtrack_off).toEqual({
				...asked,
				state: "confirmed",
				confirmed_by: "confirmer",
				confirmed_at: expect.any(String),
			});
		});
	});
});

it("serves the Save to Case move offer in the words upload_app_to_hq accepts, while Save to Case needs confirming", async () => {
	const app = heldPlacementApp((a) => {
		holdOperation(a, a.own.uuid, a.ownSaveToCase);
		holdOperation(a, a.kid.uuid, a.kidSaveToCase);
	});
	await h.seedAppWithBlueprint(app.doc, {
		id: APP,
		owner: "creator",
		projectId: PROJECT,
	});
	await h.seedProjectMember(ACTOR, PROJECT, "viewer");
	await settings();
	await withHttpPeer(async () => {
		await asUser(async (client) => {
			const checked = await payload(client);
			expect(checked.plan_features).toContainEqual(
				expect.objectContaining({
					id: "advanced-case-actions",
					state: "needs_confirmation",
				}),
			);
			expect(checked.placement_moves).toEqual({
				reason: "save-to-case",
				digest: expect.stringMatching(/^[0-9a-f]{64}$/),
				moves: [
					{
						form: "Visit",
						change: "saves to this form's patient case",
						sentence:
							"In Visit, the change that saves to this form's patient case moves from a Save to Case block to Case Management.",
					},
					{
						form: "Visit",
						change: "makes a new kid case",
						sentence:
							"In Visit, the change that makes a new kid case moves from a Save to Case block to Case Management.",
					},
				],
			});
		});
	});
});

describe("first_publish", () => {
	const TARGET = { server: "india" as const, domain: "clinic" };
	const HQ_APP = "e".repeat(32);
	const BRINGER = "bringer";

	/** The lines the publish dialog shows for these ids, with their keys in snake case. */
	function expectedLines(ids: readonly FirstPublishChangeId[]) {
		const lines = firstPublishLines(
			{
				ids,
				touchesWorkers: ids.some((id) => FIRST_PUBLISH_TOUCHES_WORKERS[id]),
				of: "first-publish",
			},
			"publish",
		);
		return {
			heading: lines.heading,
			lead: lines.lead,
			workers: { label: lines.workers.label, lines: lines.workers.lines },
			hq_only: { label: lines.hqOnly.label, lines: lines.hqOnly.lines },
			reassurance: lines.reassurance,
			note: lines.note,
		};
	}

	/** Set where the saved app runs, as its settings row holds it. */
	async function runsOnlyOn(appId: string, platform: "android" | null) {
		const row = await h
			.db()
			.selectFrom("apps")
			.select("app_settings")
			.where("id", "=", appId)
			.executeTakeFirstOrThrow();
		const settings = { ...(row.app_settings as Record<string, unknown>) };
		if (platform === null) delete settings.runsOnlyOn;
		else settings.runsOnlyOn = platform;
		await h
			.db()
			.updateTable("apps")
			.set({ app_settings: JSON.stringify(settings) })
			.where("id", "=", appId)
			.execute();
	}

	async function broughtIn() {
		await h.seedProjectMember(BRINGER, PROJECT, "owner");
		await h.seedProjectMember(ACTOR, PROJECT, "viewer");
		await settings();
		const birth = await birthAdoptedApp(h, {
			appId: APP,
			projectId: PROJECT,
			actorUserId: BRINGER,
			target: TARGET,
			remoteAppId: HQ_APP,
		});
		/* The birth keeps `forms-and-settings-rewritten` over an HQ app whose
		 * Web Apps setting was on, and the app was created to run on Android
		 * only. */
		await runsOnlyOn(APP, "android");
		return birth;
	}

	/** The reviewed HQ list sends a worker name and lacks the hidden column.
	 * Leave Web Apps unconfirmed so an acknowledged upload still has to ask. */
	async function broughtInLookup() {
		await h.seedAppWithBlueprint(
			{
				...lookupSessionApp(),
				caseTypes: [{ name: "patient", properties: [] }],
			},
			{ id: APP, owner: BRINGER, projectId: PROJECT },
		);
		await h.seedProjectMember(ACTOR, PROJECT, "editor");
		await settings();
		const { doc, app } = await loadAppBlueprint(APP, ACTOR);
		const uuid = doc.moduleOrder[0];
		const read = parseHqAppSource({
			...retainedBodyJson(retainedPublishRead("source-live")),
			...expandDoc(doc, { lookupSessionLists: new Set() }),
		});
		if (read.kind !== "source") throw new Error(read.key);
		const at = new Date();
		const baseline = adoptedAppBaselineWrite({
			remoteAppId: HQ_APP,
			source: read.source,
			prepared: adoptionExportBoundary(doc, [], [], {
				origin: HOST,
				domain: TARGET.domain,
			}),
			target: TARGET,
			identity: targetWireIdentity([]),
			novaRevision: app.mutation_seq,
			mediaFiles: {},
			observedAt: at.toISOString(),
			firstPublish: {
				of: "first-publish",
				ids: ["forms-and-settings-rewritten", "lookup-session-column-added"],
				lookupSessionMenus: [uuid],
				touchesWorkers: true,
			},
		});
		await withAppTx(async (tx) => {
			await claimHqAppInTransaction(tx, { ...TARGET, remoteAppId: HQ_APP });
			await recordAdoptedDeploymentInTransaction(tx, {
				appId: APP,
				projectId: PROJECT,
				actorUserId: BRINGER,
				target: TARGET,
				remoteAppId: HQ_APP,
				remoteRevision: 1,
				pushedRevision: app.mutation_seq,
				baseline,
				targetIdentity: EMPTY_TARGET_IDENTITY,
				confirmations: [],
				at,
			});
		});
		return uuid;
	}

	it("gives upload a notice only while the reviewed lookup changes what workers share", async () => {
		const uuid = await broughtInLookup();
		const ctx = await installationCredential(h.db(), ACTOR, [
			"nova.read",
			"nova.write",
			"nova.hq.read",
			"nova.hq.write",
		]);
		await withHttpPeer(async (peer) => {
			const domains = "/api/user_domains/v1/?limit=100";
			reply(peer, domains, visible);
			reply(peer, `${domains}&feature_flag=case_list_lookup`, visible);
			reply(peer, `${domains}&feature_flag=biometric_integration`, visible);
			await withMcpClient(
				(server) => {
					registerCheckProjectSpaceCompatibility(server, ctx);
					registerUploadAppToHq(server, ctx);
				},
				async (client) => {
					const checked = await payload(client);
					expect(checked.first_publish.workers.lines).toEqual([
						{
							id: "lookup-session-column-added",
							sentence: expect.stringContaining("worker’s username or ID"),
						},
					]);
					expect(checked.lookup_session_notice).toMatch(/^[0-9a-f]{64}$/);
					const probes = calls(peer);
					const refusal = async (notice?: string) => {
						const result = await client.callTool({
							name: "upload_app_to_hq",
							arguments: {
								app_id: APP,
								domain: TARGET.domain,
								...(notice && { lookup_session_notice: notice }),
							},
						});
						expect(result.isError).toBe(true);
						return JSON.parse(resultContentText(result));
					};
					expect(await refusal()).toMatchObject({
						error_type: "app_changed_while_publishing",
						message: expect.stringContaining(
							"check_project_space_compatibility",
						),
					});
					const planQuestion = {
						error_type: "hq_confirmation_needed",
						confirmations_needed: expect.arrayContaining([
							expect.objectContaining({ subject: "web-apps" }),
						]),
					};
					expect(await refusal(checked.lookup_session_notice)).toMatchObject(
						planQuestion,
					);

					await commitGuardedBatchProposal({
						appId: APP,
						expectedProjectId: PROJECT,
						actorUserId: ACTOR,
						batchId: crypto.randomUUID(),
						kind: "autosave",
						mutations: [
							{ kind: "setCaseListMeta", uuid, patch: { deviceLookup: null } },
						],
					});
					const edited = await payload(client);
					expect(edited.first_publish).toEqual(
						expectedLines(["forms-and-settings-rewritten"]),
					);
					expect(edited).not.toHaveProperty("lookup_session_notice");
					expect(await refusal()).toMatchObject(planQuestion);
					expect(calls(peer)).toEqual(probes);
				},
			);
		});
	});

	it("tells the list a brought-in app's next upload makes, for the declaration it was created with, with its Web Apps lines from the document", async () => {
		await broughtIn();
		await withHttpPeer(async () => {
			await asUser(async (client) => {
				expect((await payload(client)).first_publish).toEqual(
					expectedLines([
						"forms-and-settings-rewritten",
						"web-apps-turned-off",
					]),
				);
				await runsOnlyOn(APP, null);
				expect((await payload(client)).first_publish).toEqual(
					expectedLines(["forms-and-settings-rewritten"]),
				);
			});
		});
	});

	it("tells the list of the declaration the person chose, not the one the review proposed", async () => {
		await h.seedProjectMember(BRINGER, PROJECT, "owner");
		await h.seedProjectMember(ACTOR, PROJECT, "viewer");
		await settings();
		await seedFixtureConnection(BRINGER);
		const actor = await authorizeBringIn(BRINGER, PROJECT);
		if (actor === null) throw new Error("The owner holds no edit.");
		const key = fixtureKey(PROJECT);
		const { appId, chosen, proposed } = await withHttpPeer(async (peer) => {
			serveFixtureApp(peer, { app: "navigation", times: 2 });
			const review = reviewOf(
				await readHqAppForReview(actor, key, { onEvent: () => {} }),
			);
			const proposed = review.review.runsOn.find((one) => one.preselected);
			const chosen = review.review.runsOn.find((one) => !one.preselected);
			if (proposed === undefined || chosen === undefined)
				throw new Error("The review offers one declaration only.");
			const answer = await createFromReview(
				actor,
				createInputFor(key, review, {
					runsOnlyOn: chosen.runsOnlyOn,
					splitDatetime: chosen.splitDatetime,
				}),
				{ onEvent: () => {} },
			);
			if (answer.kind !== "created") throw new Error(JSON.stringify(answer));
			return { appId: answer.receipt.appId, chosen, proposed };
		});
		/* The review told each row's list; they differ, so relaying the proposed
		 * row's would tell the person something their choice does not do. */
		expect(chosen.firstPublish.ids).not.toEqual(proposed.firstPublish.ids);
		await withHttpPeer(async () => {
			await asUser(async (client) => {
				expect(
					(await payload(client, CURRENT, { app_id: appId, domain: "clinic" }))
						.first_publish,
				).toEqual(expectedLines(chosen.firstPublish.ids));
			});
		});
	});

	it("is null once the brought-in app's first upload replaced the list", async () => {
		const birth = await broughtIn();
		const text = JSON.stringify({ name: "Clinic visits", modules: [] });
		await recordRemoteResource(birth.scope, TARGET, {
			expectedEndings: 0,
			kind: "app",
			novaResourceId: APP,
			remoteId: HQ_APP,
			ownership: "adopted",
			adoptedBy: BRINGER,
			pushedRevision: 2,
			remoteRevision: 42,
			uploadedAt: "2026-11-11T09:00:00.000Z",
			baseline: {
				origin: "push",
				remoteAppId: HQ_APP,
				sourceGzip: gzipSync(Buffer.from(text, "utf8")),
				sourceBytes: Buffer.byteLength(text, "utf8"),
				sourceDigest: createHash("sha256").update(text).digest("hex"),
				ownership: OWNERSHIP,
				observedAt: "2026-11-11T09:00:00.000Z",
				discard: null,
				novaRevision: 2,
				mediaFiles: { kind: "keep" },
				firstPublish: { kind: "set", list: null },
			},
		});
		await withHttpPeer(async () => {
			await asUser(async (client) => {
				expect((await payload(client)).first_publish).toBeNull();
			});
		});
	});

	it("is null for an app Nova made, published there or not", async () => {
		await seed("plain");
		await settings();
		await withHttpPeer(async () => {
			await asUser(async (client) => {
				expect((await payload(client)).first_publish).toBeNull();
			});
		});
		await h.seedProjectMember("publisher", PROJECT, "editor");
		const publisher = {
			appId: APP,
			projectId: PROJECT,
			role: "editor",
			actorUserId: "publisher",
		};
		await foldDeploymentAttempt(
			publisher,
			TARGET,
			"preflight",
			{ status: "succeeded", at: "2026-10-16T00:00:00.000Z" },
			{ ensure: true, expectedEndings: 0 },
		);
		await recordRemoteResource(publisher, TARGET, {
			expectedEndings: 0,
			kind: "app",
			novaResourceId: APP,
			remoteId: HQ_APP,
			ownership: "nova-created",
			pushedRevision: 0,
			remoteRevision: 1,
			uploadedAt: "2026-10-16T00:00:00.000Z",
			baseline: {
				origin: "unread",
				remoteAppId: HQ_APP,
				sourceGzip: null,
				sourceBytes: null,
				sourceDigest: null,
				ownership: null,
				observedAt: "2026-10-16T00:00:00.000Z",
				discard: null,
				novaRevision: null,
				mediaFiles: { kind: "set", files: null },
				firstPublish: { kind: "set", list: null },
			},
		});
		await withHttpPeer(async () => {
			await asUser(async (client) => {
				expect((await payload(client)).first_publish).toBeNull();
			});
		});
	});

	it("says an upload where publishing stopped makes a new app beside the one that stays, in the publish dialog's words", async () => {
		await seed("plain");
		await settings();
		await h.seedProjectMember("publisher", PROJECT, "owner");
		const publisher = {
			appId: APP,
			projectId: PROJECT,
			role: "owner",
			actorUserId: "publisher",
		};
		await foldDeploymentAttempt(
			publisher,
			TARGET,
			"preflight",
			{ status: "succeeded", at: "2026-10-16T00:00:00.000Z" },
			{ ensure: true, expectedEndings: 0 },
		);
		await recordRemoteResource(publisher, TARGET, {
			expectedEndings: 0,
			kind: "app",
			novaResourceId: APP,
			remoteId: HQ_APP,
			ownership: "nova-created",
			pushedRevision: 0,
			remoteRevision: 1,
			uploadedAt: "2026-10-16T00:00:00.000Z",
			baseline: {
				origin: "unread",
				remoteAppId: HQ_APP,
				sourceGzip: null,
				sourceBytes: null,
				sourceDigest: null,
				ownership: null,
				observedAt: "2026-10-16T00:00:00.000Z",
				discard: null,
				novaRevision: null,
				mediaFiles: { kind: "set", files: null },
				firstPublish: { kind: "set", list: null },
			},
		});
		await withHttpPeer(async () => {
			await asUser(async (client) => {
				/* Publishing there goes on: the next upload updates that app. */
				expect((await payload(client)).new_app_beside).toBeNull();
				await stopHere(publisher, TARGET);
				const stopped = await payload(client);
				expect(stopped.new_app_beside).toBe(PUBLISH_PLAN_CREATES_BESIDE);
				expect(stopped.first_publish).toBeNull();
			});
		});
	});
});
