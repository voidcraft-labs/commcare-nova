import { NextRequest } from "next/server";
/**
 * `POST /api/commcare/upload` — the route's own contract.
 *
 * The route is a transport and authorization shell over the one publish
 * lifecycle, so what it owns is: reject a malformed request, refuse a
 * viewer, resolve which CommCare deployment the stored key belongs to,
 * and answer in the shape the dialog reads. What a publish MEANS is
 * proved against `publishAppToHq` in
 * `lib/deployment/__tests__/publishLifecycle.test.ts`, which is why this
 * file mocks it rather than re-testing the boundary gate through three
 * layers.
 *
 * The one behavior worth pinning here and nowhere else: a refused publish
 * answers 200 carrying the `incomplete` record, not a 4xx. A 4xx would
 * throw away the record that says which phase to retry from.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { requireSession } from "@/lib/auth-utils";
import { AppAccessError, resolveAppAccess } from "@/lib/db/appAccess";
import { getCommCareSettings } from "@/lib/db/settings";
import {
	APP_DELETED_WRITE,
	appDeletedWhilePublishing,
	DeploymentAppDeletedError,
} from "@/lib/deployment/errors";
import { previewDeploymentAnswerFor } from "@/lib/deployment/previewSpace";
import {
	currentResourceIdentities,
	landedDeploymentKept,
	landedFirstPublish,
	publishAppToHq,
} from "@/lib/deployment/service";
import { NO_DEPLOYMENT_PHASE_OUTCOMES } from "@/lib/deployment/types";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { blueprintDocSchema } from "@/lib/domain";
import { POST } from "../route";

vi.mock("@/lib/auth-utils", () => ({ requireSession: vi.fn() }));
vi.mock("@/lib/db/appAccess", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/db/appAccess")>()),
	resolveAppAccess: vi.fn(),
}));
vi.mock("@/lib/db/settings", () => ({ getCommCareSettings: vi.fn() }));
/* Every service function the route imports. A factory that names only
 * `publishAppToHq` leaves the others `undefined`, and the route throws on
 * the call rather than failing an assertion, so every case in this file
 * reports an opaque 500 instead of what it meant to check. */
vi.mock("@/lib/deployment/service", () => ({
	publishAppToHq: vi.fn(),
	currentResourceIdentities: vi.fn(async () => new Map<string, string>()),
	landedDeploymentKept: vi.fn(async () => null),
	landedFirstPublish: vi.fn(async () => null),
}));
/* The route asks the server what Preview may name; only the server can
 * see whether the app is now live on more than one space. */
vi.mock("@/lib/deployment/previewSpace", () => ({
	previewDeploymentAnswerFor: vi.fn(async () => ({
		projectSpace: "acme",
		targetFacts: null,
	})),
}));

const SESSION = { user: { id: "u1" }, session: { id: "s1" } };
const DOMAIN = "acme";

/**
 * Read the whole response.
 *
 * Every assertion goes through this rather than touching `res.status`
 * alone: `NextResponse.json` holds a body stream, and a test that never
 * consumes one leaves it open, which the async-leak detector fails the
 * suite on.
 */
async function read(res: Response): Promise<{ status: number; body: unknown }> {
	return { status: res.status, body: await res.json() };
}

/** `readJsonBody` caps the body before parsing, so it reads real bytes. */
function req(body: unknown) {
	return new NextRequest("http://localhost/api/test", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

function deploymentView(state: string, resumePhase: string | null = null) {
	return {
		deployment: {
			id: "dep-1",
			appId: "app-1",
			projectId: "proj-1",
			server: "production",
			domain: DOMAIN,
			state,
			resumePhase,
			phases: NO_DEPLOYMENT_PHASE_OUTCOMES,
			createdBy: "u1",
			createdAt: "2026-08-06T00:00:00.000Z",
			updatedAt: "2026-08-06T00:00:00.000Z",
			lastObservedAt: null,
			offeredLogoContentHash: null,
			targetEmptyCaseListText: null,
		},
		active: [],
		superseded: [],
		confirmations: [],
	};
}

beforeEach(() => {
	vi.mocked(requireSession).mockResolvedValue(SESSION as never);
	vi.mocked(resolveAppAccess).mockResolvedValue({
		app: { blueprint: uploadBlueprint(), mutation_seq: 7 },
		projectId: "proj-1",
		role: "owner",
		actorUserId: "u1",
	} as never);
	vi.mocked(getCommCareSettings).mockResolvedValue({
		configured: true,
		username: "u",
		server: "production",
		availableDomains: [{ name: DOMAIN, displayName: "Acme" }],
	} as never);
	vi.mocked(publishAppToHq).mockResolvedValue({
		landed: true,
		hqAppAction: "created",
		appPreviewNote: null,
		deployment: deploymentView("uploaded"),
		checks: [],
		artifact: {
			server: "production",
			domain: DOMAIN,
			hqAppId: null,
			sections: [],
		},
		warnings: [],
		projectSpaceCompatibility: null,
		hqAppUrl: `https://www.commcarehq.org/a/${DOMAIN}/apps/view/hq-abc/`,
	} as never);
});

describe("POST /api/commcare/upload — request shape", () => {
	it.each([
		[undefined, undefined],
		[true, undefined],
		["a".repeat(64), "a".repeat(64)],
	] as const)(
		"passes the exact case lookup notice to the publisher (received %j)",
		async (lookupSessionNotice, notice) => {
			await read(
				await POST(
					req({
						domain: DOMAIN,
						appName: "App",
						appId: "app-1",
						lookupSessionNotice,
					}),
				),
			);
			expect(vi.mocked(publishAppToHq).mock.calls[0][0]).toMatchObject({
				lookupSessionNotice: notice,
			});
		},
	);

	it("rejects a missing project space", async () => {
		const { status, body } = await read(
			await POST(req({ appName: "App", appId: "app-1" })),
		);
		expect(status).toBe(400);
		expect(body).toMatchObject({ error: expect.stringMatching(/project/i) });
		expect(publishAppToHq).not.toHaveBeenCalled();
	});

	it("rejects a project space that could smuggle a path segment", async () => {
		const { status } = await read(
			await POST(
				req({ domain: "acme/../evil", appName: "App", appId: "app-1" }),
			),
		);
		expect(status).toBe(400);
		expect(publishAppToHq).not.toHaveBeenCalled();
	});

	it("rejects a missing app name", async () => {
		const { status } = await read(
			await POST(req({ domain: DOMAIN, appId: "app-1" })),
		);
		expect(status).toBe(400);
		expect(publishAppToHq).not.toHaveBeenCalled();
	});
});

describe("POST /api/commcare/upload — target resolution", () => {
	it("refuses before publishing when CommCare HQ is not connected", async () => {
		vi.mocked(getCommCareSettings).mockResolvedValue({
			configured: false,
		} as never);

		const { status, body } = await read(
			await POST(req({ domain: DOMAIN, appName: "App", appId: "app-1" })),
		);

		expect(status).toBe(400);
		expect(body).toMatchObject({ error: expect.stringMatching(/Settings/) });
		expect(publishAppToHq).not.toHaveBeenCalled();
	});

	it("publishes to the server the stored key belongs to", async () => {
		vi.mocked(getCommCareSettings).mockResolvedValue({
			configured: true,
			username: "u",
			server: "india",
			availableDomains: [{ name: DOMAIN, displayName: "Acme" }],
		} as never);

		await read(
			await POST(req({ domain: DOMAIN, appName: "App", appId: "app-1" })),
		);

		expect(vi.mocked(publishAppToHq).mock.calls[0]?.[0]).toMatchObject({
			server: "india",
			domain: DOMAIN,
			// The Project data the publish sends is read under this session.
			dataGrant: { kind: "session", sessionId: "s1" },
		});
	});

	it("requires edit, not view: publishing pushes the app out of the Project", async () => {
		await read(
			await POST(req({ domain: DOMAIN, appName: "App", appId: "app-1" })),
		);
		expect(resolveAppAccess).toHaveBeenCalledWith("app-1", "u1", "edit");
		expect(
			vi.mocked(publishAppToHq).mock.calls[0][0].scope
				.requireInstallationManagement,
		).toEqual(expect.any(Function));
	});
});

describe("POST /api/commcare/upload — the reader's day", () => {
	it("hands the reader's locale and time zone to the publish as the day its sentences name", async () => {
		const { status } = await read(
			await POST(
				req({
					domain: DOMAIN,
					appName: "App",
					appId: "app-1",
					viewer: { locale: "en-NZ", timeZone: "Pacific/Auckland" },
				}),
			),
		);
		expect(status).toBe(201);
		expect(vi.mocked(publishAppToHq).mock.calls[0]?.[0].driftDate).toEqual({
			locale: "en-NZ",
			timeZone: "Pacific/Auckland",
		});
	});

	it.each([
		["a string", "Pacific/Auckland"],
		["an array", ["en-NZ", "Pacific/Auckland"]],
		["an object missing its zone", { locale: "en-NZ" }],
		["an object whose zone is no string", { locale: "en-NZ", timeZone: 13 }],
		["null", null],
	])(
		"publishes with no viewer, refusing nothing, when the viewer is %s",
		async (_, viewer) => {
			const { status } = await read(
				await POST(
					req({ domain: DOMAIN, appName: "App", appId: "app-1", viewer }),
				),
			);
			expect(status).toBe(201);
			const input = vi.mocked(publishAppToHq).mock.calls[0]?.[0];
			expect(input).toBeDefined();
			expect(input).not.toHaveProperty("driftDate");
		},
	);
});

describe("POST /api/commcare/upload — answering with the record", () => {
	it("answers 201 with the deployment and its setup artifact", async () => {
		const res = await POST(
			req({ domain: DOMAIN, appName: "App", appId: "app-1" }),
		);
		const body = (await res.json()) as {
			success: boolean;
			deployment: { deployment: { state: string } };
			setup_artifact: { domain: string };
			project_space_compatibility: unknown;
			url: string;
		};

		expect(res.status).toBe(201);
		expect(body.success).toBe(true);
		expect(body.deployment.deployment.state).toBe("uploaded");
		expect(body.setup_artifact.domain).toBe(DOMAIN);
		expect(body.project_space_compatibility).toBeNull();
		expect(body.url).toContain("/a/acme/apps/view/");
		/* A publish writes the declaration, so it answers with no read of it. */
		expect(Object.hasOwn(body, "web_apps_enabled")).toBe(false);
	});

	it("answers with the kept list of the record the publish left", async () => {
		const kept = {
			labels: ["fuzzy-search"] as const,
			valuesDigest: "a".repeat(64),
			observedAt: "2026-11-01T09:00:00.000Z",
		};
		vi.mocked(landedDeploymentKept).mockResolvedValueOnce(kept);

		const body = (await (
			await POST(req({ domain: DOMAIN, appName: "App", appId: "app-1" }))
		).json()) as { kept: unknown };

		expect(body.kept).toEqual(kept);
		expect(landedDeploymentKept).toHaveBeenCalledWith(
			expect.objectContaining({ appId: "app-1", projectId: "proj-1" }),
			deploymentView("uploaded"),
			"publish",
		);
	});

	it("returns the first-publish list for the saved blueprint it published", async () => {
		const firstPublish = {
			ids: ["forms-and-settings-rewritten"] as const,
			touchesWorkers: false,
			of: "first-publish" as const,
		};
		vi.mocked(landedFirstPublish).mockResolvedValueOnce(firstPublish);

		const body = (await (
			await POST(req({ domain: DOMAIN, appName: "App", appId: "app-1" }))
		).json()) as { first_publish: unknown };

		expect(body.first_publish).toEqual(firstPublish);
		const [[{ doc }]] = vi.mocked(publishAppToHq).mock.calls;
		expect(landedFirstPublish).toHaveBeenCalledWith(
			expect.objectContaining({ appId: "app-1", projectId: "proj-1" }),
			deploymentView("uploaded"),
			doc,
			"publish",
		);
	});

	it("answers a landed publish as landed when the reads after it fault, leaving out what it could not read", async () => {
		/* The import went through. A store fault reading the kept list, the
		 * first-publish list or what Preview may name must not turn that
		 * into "Upload failed", which would send the person to publish
		 * again. */
		vi.mocked(landedDeploymentKept).mockResolvedValueOnce("unread");
		vi.mocked(landedFirstPublish).mockResolvedValueOnce("unread");
		vi.mocked(previewDeploymentAnswerFor).mockResolvedValueOnce(null);

		const res = await POST(
			req({ domain: DOMAIN, appName: "App", appId: "app-1" }),
		);
		const body = (await res.json()) as Record<string, unknown>;

		expect(res.status).toBe(201);
		expect(body.success).toBe(true);
		expect(Object.hasOwn(body, "kept")).toBe(false);
		expect(Object.hasOwn(body, "first_publish")).toBe(false);
		expect(Object.hasOwn(body, "preview_project_space")).toBe(false);
		expect(Object.hasOwn(body, "preview_target_facts")).toBe(false);
	});

	it("names a lookup table an earlier publish left behind", async () => {
		/* The client cannot work this out for itself: a table deleted on
		 * CommCare HQ and recreated by the next push also supersedes its
		 * mapping while leaving nothing there, so only the server, which can
		 * read what each table is called NOW, can tell the two apart. */
		vi.mocked(publishAppToHq).mockResolvedValue({
			landed: true,
			hqAppAction: "updated",
			deployment: {
				...deploymentView("uploaded"),
				superseded: [
					{
						deploymentId: "dep-1",
						kind: "lookup-table",
						novaResourceId: "table-1",
						remoteId: "hq-old",
						ownership: "nova-created",
						pushedIdentity: "districts",
						adoptedAt: null,
						adoptedBy: null,
						pushedRevision: 3,
						pushedAt: "2026-08-06T00:00:00.000Z",
						remoteRevision: null,
						remoteObservedAt: null,
						supersededAt: "2026-08-07T00:00:00.000Z",
						remoteMissingAt: null,
					},
				],
			},
			checks: [],
			artifact: {
				server: "production",
				domain: DOMAIN,
				hqAppId: null,
				sections: [],
			},
			warnings: [],
			projectSpaceCompatibility: null,
			hqAppUrl: `https://www.commcarehq.org/a/${DOMAIN}/apps/view/hq-abc/`,
		} as never);
		/* The table now carries a different tag, which is what makes the old
		 * one genuinely abandoned rather than merely replaced. */
		vi.mocked(currentResourceIdentities).mockResolvedValue(
			new Map([["table-1", "areas"]]),
		);

		const body = (await (
			await POST(req({ domain: DOMAIN, appName: "App", appId: "app-1" }))
		).json()) as {
			left_behind: readonly { kind: string; pushedIdentity: string }[];
		};

		expect(body.left_behind).toHaveLength(1);
		expect(body.left_behind[0]).toMatchObject({
			kind: "lookup-table",
			pushedIdentity: "districts",
		});
	});

	it("says nothing is left behind when Nova could not read the names", async () => {
		/* `null` is "could not tell", not "every table was deleted". Reporting
		 * the superseded rows anyway would send somebody to CommCare HQ to
		 * tidy up tables that are perfectly fine. */
		vi.mocked(currentResourceIdentities).mockResolvedValue(null);

		const body = (await (
			await POST(req({ domain: DOMAIN, appName: "App", appId: "app-1" }))
		).json()) as { left_behind: readonly unknown[] };

		expect(body.left_behind).toEqual([]);
	});

	it("leaves out the HQ app a deployment stands ended at, and names an earlier unused one, when Nova could not read the names", async () => {
		/* The ended app is named by the card's ended line. The earlier one,
		 * replaced when CommCare HQ reported it gone, is still unused there. */
		const appMapping = (
			remoteId: string,
			supersededAt: string,
			endedReason: "stopped" | null,
		) => ({
			deploymentId: "dep-1",
			kind: "app",
			novaResourceId: "app-1",
			remoteId,
			ownership: "nova-created",
			pushedIdentity: null,
			adoptedAt: null,
			adoptedBy: null,
			pushedRevision: 3,
			pushedAt: "2026-08-06T00:00:00.000Z",
			pushToken: `token-${remoteId}`,
			remoteRevision: null,
			remoteObservedAt: null,
			supersededAt,
			remoteMissingAt: null,
			adoptedByName: null,
			releasedAt: null,
			endedReason,
			endedByName: endedReason === null ? null : "An admin",
			heldByAnotherApp: false,
		});
		vi.mocked(publishAppToHq).mockResolvedValue({
			landed: false,
			deployment: {
				...deploymentView("ended"),
				superseded: [
					appMapping("hq-earlier", "2026-08-07T00:00:00.000Z", null),
					appMapping("hq-ended", "2026-08-09T00:00:00.000Z", "stopped"),
				],
			},
			refusal: null,
			checks: [],
			artifact: {
				server: "production",
				domain: DOMAIN,
				hqAppId: null,
				sections: [],
			},
			warnings: [],
			projectSpaceCompatibility: null,
		} as never);
		vi.mocked(currentResourceIdentities).mockResolvedValue(null);

		const body = (await (
			await POST(req({ domain: DOMAIN, appName: "App", appId: "app-1" }))
		).json()) as { left_behind: readonly { remoteId: string }[] };

		expect(body.left_behind.map((resource) => resource.remoteId)).toEqual([
			"hq-earlier",
		]);
	});

	it("answers 200 for an in-place update, saying which happened", async () => {
		/* An update created no resource, so 201 would lie; the body's
		 * `hq_app_action` is what tells the dialog which hero to show. */
		vi.mocked(publishAppToHq).mockResolvedValue({
			landed: true,
			hqAppAction: "updated",
			deployment: deploymentView("uploaded"),
			checks: [],
			artifact: {
				server: "production",
				domain: DOMAIN,
				hqAppId: null,
				sections: [],
			},
			warnings: [],
			projectSpaceCompatibility: null,
			hqAppUrl: `https://www.commcarehq.org/a/${DOMAIN}/apps/view/hq-abc/`,
		} as never);

		const res = await POST(
			req({ domain: DOMAIN, appName: "App", appId: "app-1" }),
		);
		const body = (await res.json()) as {
			success: boolean;
			hq_app_action: string;
		};

		expect(res.status).toBe(200);
		expect(body.success).toBe(true);
		expect(body.hq_app_action).toBe("updated");
	});

	it("answers with what Preview may name, resolved server-side", async () => {
		// The browser cannot see whether this app is now live on a second
		// project space, which is when `commcare_project` has two real
		// answers and Nova must name neither.
		const facts = { fuzzyListSearch: true, markRequiredQuestions: false };
		vi.mocked(previewDeploymentAnswerFor).mockResolvedValue({
			projectSpace: null,
			targetFacts: facts,
		});

		const res = await POST(
			req({ domain: DOMAIN, appName: "App", appId: "app-1" }),
		);
		const body = (await res.json()) as {
			preview_project_space: unknown;
			preview_target_facts: unknown;
		};

		expect(body.preview_project_space).toBeNull();
		expect(body.preview_target_facts).toEqual(facts);
	});

	it("reads success from the attempt, not from what the target holds", async () => {
		/* A blocked preflight against an app that is already released
		 * leaves the record released, because it still is. Judging success
		 * from that state would report a publish that never happened as a
		 * success. */
		vi.mocked(publishAppToHq).mockResolvedValue({
			landed: false,
			deployment: deploymentView("runnable"),
			checks: [
				{
					id: "hq-connection",
					title: "CommCare HQ connection",
					status: "blocked",
					detail: "CommCare HQ isn't connected yet.",
					items: [],
				},
			],
			artifact: {
				server: "production",
				domain: DOMAIN,
				hqAppId: null,
				sections: [],
			},
			warnings: [],
			projectSpaceCompatibility: null,
			hqAppUrl: null,
		} as never);

		const res = await POST(
			req({ domain: DOMAIN, appName: "App", appId: "app-1" }),
		);
		const body = (await res.json()) as {
			success: boolean;
			deployment: { deployment: { state: string } };
		};

		expect(res.status).toBe(200);
		expect(body.success).toBe(false);
		// The target really is still runnable, and says so.
		expect(body.deployment.deployment.state).toBe("runnable");
	});

	it("answers 200 with the incomplete record rather than throwing it away", async () => {
		vi.mocked(publishAppToHq).mockResolvedValue({
			landed: false,
			deployment: deploymentView("incomplete", "preflight"),
			checks: [
				{
					id: "app-readiness",
					title: "App readiness",
					status: "blocked",
					detail: "This app isn't ready to publish yet.",
					items: ["Give the module a case list column."],
				},
			],
			artifact: {
				server: "production",
				domain: DOMAIN,
				hqAppId: null,
				sections: [],
			},
			warnings: [],
			projectSpaceCompatibility: null,
			hqAppUrl: null,
		} as never);

		const res = await POST(
			req({ domain: DOMAIN, appName: "App", appId: "app-1" }),
		);
		const body = (await res.json()) as {
			success: boolean;
			deployment: { deployment: { state: string; resumePhase: string } };
			preflight: { status: string; detail: string }[];
		};

		expect(res.status).toBe(200);
		expect(body.success).toBe(false);
		expect(body.deployment.deployment.state).toBe("incomplete");
		expect(body.deployment.deployment.resumePhase).toBe("preflight");
		expect(body.preflight[0]?.status).toBe("blocked");
	});
});

function uploadBlueprint() {
	const doc = buildDoc({
		appName: "Upload",
		modules: [
			{
				name: "Survey",
				forms: [
					{
						name: "Survey",
						type: "survey",
						fields: [f({ id: "name", kind: "text" })],
					},
				],
			},
		],
	});
	const wire = toPersistableDoc(doc);
	blueprintDocSchema.parse(wire);
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	return wire;
}
it.each([{ domain: 42 }, { domain: {} }, { appName: 42 }, { appName: [] }])(
	"refuses nonstring publish names at the HTTP boundary: %j",
	async (changes) => {
		const response = await POST(
			req({ domain: DOMAIN, appName: "App", appId: "app-1", ...changes }),
		);
		expect(response.status).toBe(400);
		await response.json();
		expect(publishAppToHq).not.toHaveBeenCalled();
	},
);
it.each([{}, [3], "table-1"])(
	"refuses malformed adoption list %j before publish",
	async (adopt_resources) => {
		const response = await POST(
			req({ domain: DOMAIN, appName: "App", appId: "app-1", adopt_resources }),
		);
		expect(response.status).toBe(400);
		await response.json();
		expect(publishAppToHq).not.toHaveBeenCalled();
	},
);

it.each([
	{},
	"app",
	[{ kind: "app", novaResourceId: "app-1" }],
	[{ kind: "module", novaResourceId: "m-1", observedDigest: "d" }],
	[{ kind: "app", novaResourceId: 1, observedDigest: "d" }],
	[null],
])(
	"refuses a malformed list of changes to publish over %j before publish",
	async (discard_remote_changes) => {
		const response = await POST(
			req({
				domain: DOMAIN,
				appName: "App",
				appId: "app-1",
				discard_remote_changes,
			}),
		);
		expect(response.status).toBe(400);
		await response.json();
		expect(publishAppToHq).not.toHaveBeenCalled();
	},
);

it("hands each change to publish over to the lifecycle as it was named, and nothing when none is", async () => {
	await read(
		await POST(
			req({
				domain: DOMAIN,
				appName: "App",
				appId: "app-1",
				discard_remote_changes: [
					{
						kind: "lookup-table",
						novaResourceId: "table-1",
						observedDigest: "digest-shown",
						name: "Clinics",
					},
				],
			}),
		),
	);
	expect(
		vi.mocked(publishAppToHq).mock.calls[0]?.[0].discardRemoteChanges,
	).toEqual([
		{
			kind: "lookup-table",
			novaResourceId: "table-1",
			observedDigest: "digest-shown",
		},
	]);

	await read(
		await POST(req({ domain: DOMAIN, appName: "App", appId: "app-1" })),
	);
	expect(
		vi.mocked(publishAppToHq).mock.calls[1]?.[0].discardRemoteChanges,
	).toEqual([]);
});

it.each([
	{},
	"plan-feature",
	[{ kind: "plan-feature" }],
	[{ kind: "plan-feature", subject: "user_case" }],
	[{ kind: "settings" }],
	[{ kind: "connect-forwarder", subject: "connect-forwarder" }],
	[null],
])(
	"refuses a malformed list of confirmations %j before publish",
	async (confirm) => {
		const response = await POST(
			req({ domain: DOMAIN, appName: "App", appId: "app-1", confirm }),
		);
		const { status, body } = await read(response);
		expect(status).toBe(400);
		expect(body).toMatchObject({
			error:
				"The confirmations sent with this publish have to be a list of what Nova asked about, each with its kind, and a plan feature's id for a plan feature.",
		});
		expect(publishAppToHq).not.toHaveBeenCalled();
	},
);

it("hands each confirmation to the lifecycle as it was named, and none when none is", async () => {
	await read(
		await POST(
			req({
				domain: DOMAIN,
				appName: "App",
				appId: "app-1",
				confirm: [
					{ kind: "plan-feature", subject: "lookup-tables" },
					{ kind: "flat-location-fixture" },
					{ kind: "connect-forwarder" },
				],
			}),
		),
	);
	expect(vi.mocked(publishAppToHq).mock.calls[0]?.[0].confirm).toEqual([
		{ kind: "plan-feature", subject: "lookup-tables" },
		{ kind: "flat-location-fixture" },
		{ kind: "connect-forwarder" },
	]);
	for (const confirm of [undefined, null]) {
		await read(
			await POST(
				req({ domain: DOMAIN, appName: "App", appId: "app-1", confirm }),
			),
		);
	}
	expect(vi.mocked(publishAppToHq).mock.calls[1]?.[0].confirm).toEqual([]);
	expect(vi.mocked(publishAppToHq).mock.calls[2]?.[0].confirm).toEqual([]);
});

it("reads confirmWebApps as true, false or absent, refuses anything else with 400, and hands it to the publish", async () => {
	for (const confirmWebApps of [true, false]) {
		await read(
			await POST(
				req({ domain: DOMAIN, appName: "App", appId: "app-1", confirmWebApps }),
			),
		);
	}
	for (const confirmWebApps of [undefined, null]) {
		await read(
			await POST(
				req({ domain: DOMAIN, appName: "App", appId: "app-1", confirmWebApps }),
			),
		);
	}
	const sent = vi
		.mocked(publishAppToHq)
		.mock.calls.map((call) => call[0].confirmWebApps);
	expect(sent).toEqual([true, false, undefined, undefined]);
	for (const confirmWebApps of ["true", 1, {}, []]) {
		const { status, body } = await read(
			await POST(
				req({ domain: DOMAIN, appName: "App", appId: "app-1", confirmWebApps }),
			),
		);
		expect(status).toBe(400);
		expect(body).toMatchObject({
			error:
				"Whether to change the app's Web App setting has to be true or false.",
		});
	}
	expect(publishAppToHq).toHaveBeenCalledTimes(4);
});

it("answers with the App Preview line a landed publish carries", async () => {
	vi.mocked(publishAppToHq).mockResolvedValueOnce({
		landed: true,
		hqAppAction: "updated",
		appPreviewNote: "CommCare HQ keeps each form's last check.",
		deployment: deploymentView("uploaded"),
		checks: [],
		artifact: {
			server: "production",
			domain: DOMAIN,
			hqAppId: null,
			sections: [],
		},
		warnings: [],
		projectSpaceCompatibility: null,
		hqAppUrl: `https://www.commcarehq.org/a/${DOMAIN}/apps/view/hq-abc/`,
	} as never);
	const { body } = await read(
		await POST(req({ domain: DOMAIN, appName: "App", appId: "app-1" })),
	);
	expect(body).toMatchObject({
		app_preview_note: "CommCare HQ keeps each form's last check.",
	});
});

it("refuses inaccessible apps before credentials or publishing", async () => {
	vi.mocked(resolveAppAccess).mockRejectedValueOnce(
		new AppAccessError("not_found"),
	);
	const response = await POST(
		req({ domain: DOMAIN, appName: "App", appId: "a1" }),
	);
	expect(await read(response)).toMatchObject({
		status: 404,
		body: { error: "App not found" },
	});
	expect(getCommCareSettings).not.toHaveBeenCalled();
	expect(publishAppToHq).not.toHaveBeenCalled();
});

it("tells a publisher whose app was deleted while it published that it was, and that much of the publish", async () => {
	const message = appDeletedWhilePublishing(DOMAIN, true);
	vi.mocked(publishAppToHq).mockRejectedValueOnce(
		new DeploymentAppDeletedError(APP_DELETED_WRITE).restated(message),
	);
	const response = await POST(
		req({ domain: DOMAIN, appName: "App", appId: "app-1" }),
	);
	expect(await read(response)).toEqual({
		status: 404,
		body: { error: message },
	});
});

it("reads acceptPlacementMoves as a reason and digest or absent, refuses anything else with 400, and hands it to the publish", async () => {
	const accepted = { reason: "save-to-case", digest: "ab".repeat(32) };
	for (const acceptPlacementMoves of [accepted, undefined, null]) {
		await read(
			await POST(
				req({
					domain: DOMAIN,
					appName: "App",
					appId: "app-1",
					acceptPlacementMoves,
				}),
			),
		);
	}
	expect(
		vi
			.mocked(publishAppToHq)
			.mock.calls.map((call) => call[0].acceptPlacementMoves),
	).toEqual([accepted, undefined, undefined]);
	for (const acceptPlacementMoves of [
		"save-to-case",
		{ reason: "save-to-case" },
		{ reason: "save-to-case", digest: "AB".repeat(32) },
		{ reason: "elsewhere", digest: "ab".repeat(32) },
		{ ...accepted, moves: [] },
	]) {
		const { status, body } = await read(
			await POST(
				req({
					domain: DOMAIN,
					appName: "App",
					appId: "app-1",
					acceptPlacementMoves,
				}),
			),
		);
		expect(status).toBe(400);
		expect(body).toMatchObject({
			error:
				"The move to accept has to name the reason and digest the publish offered.",
		});
	}
	expect(publishAppToHq).toHaveBeenCalledTimes(3);
});

it("rechecks edit access and returns the first-publish list for the reloaded head with the attempt's placements", async () => {
	vi.mocked(publishAppToHq).mockImplementationOnce(async (input) => {
		vi.mocked(resolveAppAccess).mockResolvedValueOnce({
			app: {
				blueprint: { ...uploadBlueprint(), appName: "Updated" },
				mutation_seq: 9,
			},
			projectId: "proj-1",
			role: "owner",
			actorUserId: "u1",
		} as never);
		const head = await input.reloadHead();
		expect(head.seq).toBe(9);
		expect(head.doc.appName).toBe("Updated");
		return {
			landed: false,
			refusal: {
				phase: "preflight",
				failure: {
					code: "app_changed_while_publishing",
					message: "kept changing",
					details: [],
				},
				resourceConflicts: [],
				remoteChanges: [],
				confirmationsNeeded: [],
				webAppsChange: null,
				placementMoves: null,
			},
			deployment: deploymentView("uploaded"),
			checks: [],
			artifact: {
				server: "production",
				domain: DOMAIN,
				hqAppId: null,
				sections: [],
			},
			warnings: [],
			projectSpaceCompatibility: null,
			hqAppUrl: null,
			placements: { recorded: 0, moved: 0 },
		} as never;
	});
	const { status, body } = await read(
		await POST(req({ domain: DOMAIN, appName: "App", appId: "app-1" })),
	);
	expect(status).toBe(200);
	expect(body).toMatchObject({
		success: false,
		placements: { recorded: 0, moved: 0 },
	});
	expect(vi.mocked(landedFirstPublish).mock.calls[0][2].appName).toBe(
		"Updated",
	);
	expect(vi.mocked(resolveAppAccess).mock.calls).toEqual([
		["app-1", "u1", "edit"],
		["app-1", "u1", "edit"],
	]);
});
