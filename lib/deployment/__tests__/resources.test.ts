/**
 * Which HQ app a deployment's record names, and what the next publish
 * does with it.
 *
 * A live `app` mapping no longer means "the app is there": a first publish
 * maps the empty shell it creates before it fills it, and a mapping HQ
 * reported gone stays live until the next publish supersedes it. Each
 * reader of the mapping takes one of these selectors, so every record
 * shape is held here against every selector. An ended deployment is read
 * from its superseded mappings and never from its state, since a publish
 * that passes preflight moves the state on before it makes the new app.
 */

import { describe, expect, it } from "vitest";
import { editDoc } from "@/lib/__tests__/docHelpers";
import {
	lookupSessionApp,
	workerName,
} from "@/lib/commcare/reader/caseList/__tests__/lookupSessionApp";
import { type BlueprintDoc, calculatedColumn } from "@/lib/domain";
import { firstPublishApp } from "../firstPublishApp";
import {
	deploymentEnding,
	firstPublishOf,
	nextPublishAction,
	plannedInPlaceUpdate,
	publishedRemoteApp,
	remoteAppHoldsContent,
	remoteAppReportedGone,
} from "../resources";
import type {
	DeploymentPhaseOutcomes,
	DeploymentResource,
	DeploymentState,
	DeploymentWithResources,
} from "../types";
import { NO_DEPLOYMENT_PHASE_OUTCOMES } from "../types";

const APP = "app-1";
const AT = "2026-10-01T00:00:00.000Z";

function appMapping(over: Partial<DeploymentResource>): DeploymentResource {
	return {
		deploymentId: "dep-1",
		kind: "app",
		novaResourceId: APP,
		remoteId: "hq-app",
		ownership: "nova-created",
		pushedIdentity: null,
		adoptedAt: null,
		adoptedBy: null,
		pushedRevision: 4,
		pushedAt: AT,
		pushToken: "01992000-0000-7000-8000-000000000001",
		remoteRevision: 2,
		remoteObservedAt: AT,
		supersededAt: null,
		remoteMissingAt: null,
		adoptedByName: null,
		releasedAt: null,
		endedReason: null,
		endedByName: null,
		heldByAnotherApp: false,
		...over,
	};
}

function record(
	active: readonly DeploymentResource[],
	superseded: readonly DeploymentResource[] = [],
	phases: DeploymentPhaseOutcomes = NO_DEPLOYMENT_PHASE_OUTCOMES,
	state: DeploymentState = "uploaded",
): DeploymentWithResources {
	return {
		deployment: {
			id: "dep-1",
			appId: APP,
			projectId: "proj-1",
			server: "production",
			domain: "acme",
			state,
			resumePhase: state === "incomplete" ? "resources" : null,
			phases,
			createdBy: "u1",
			createdAt: AT,
			updatedAt: AT,
			lastObservedAt: null,
			offeredLogoContentHash: null,
			targetEmptyCaseListText: null,
			endings: 0,
		},
		active,
		superseded,
		confirmations: [],
	};
}

const withContent = appMapping({});
const shell = appMapping({
	pushedRevision: null,
	pushedAt: null,
	remoteRevision: null,
	remoteObservedAt: null,
});
const goneWithContent = appMapping({ remoteMissingAt: AT });
const goneShell = appMapping({ ...shell, remoteMissingAt: AT });
const released = appMapping({ releasedAt: AT });

const SHAPES = [
	{
		shape: "no mapping",
		view: record([]),
		planned: null,
		published: null,
		next: "creates",
		gone: false,
	},
	{
		shape: "live with content",
		view: record([withContent]),
		planned: withContent,
		published: withContent,
		next: "updates",
		gone: false,
	},
	{
		shape: "live shell",
		view: record([shell]),
		planned: shell,
		published: null,
		next: "fills-shell",
		gone: false,
	},
	{
		shape: "gone with content",
		view: record([goneWithContent]),
		planned: null,
		published: null,
		next: "creates",
		gone: true,
	},
	{
		shape: "gone shell",
		view: record([goneShell]),
		planned: null,
		published: null,
		next: "creates",
		gone: true,
	},
	{
		shape: "released",
		view: record([released]),
		planned: null,
		published: null,
		next: "creates",
		gone: false,
	},
	{
		shape: "superseded only",
		view: record([], [appMapping({ supersededAt: AT })]),
		planned: null,
		published: null,
		next: "creates",
		gone: false,
	},
] as const;

describe("the app mapping's selectors", () => {
	it.each(SHAPES)(
		"read a record with $shape",
		({ view, planned, published, next, gone }) => {
			expect(plannedInPlaceUpdate(view)).toEqual(planned);
			expect(publishedRemoteApp(view)).toEqual(published);
			expect(nextPublishAction(view)).toBe(next);
			expect(remoteAppReportedGone(view)).toBe(gone);
		},
	);

	it("hold content only once a publish filled the app", () => {
		expect(remoteAppHoldsContent(withContent)).toBe(true);
		expect(remoteAppHoldsContent(shell)).toBe(false);
	});

	it("creates on a target with no deployment", () => {
		expect(nextPublishAction(null)).toBe("creates");
	});

	it("reads gone from the mapping, after a later failed create overwrote the code", () => {
		const view = record([goneWithContent], [], {
			...NO_DEPLOYMENT_PHASE_OUTCOMES,
			upload: {
				status: "failed",
				at: AT,
				failure: {
					code: "hq_rejected_upload",
					message: "CommCare HQ refused the app (HTTP 400).",
					details: [],
				},
			},
		});
		expect(remoteAppReportedGone(view)).toBe(true);
		expect(nextPublishAction(view)).toBe("creates");
	});

	it("reads a live mapping beside an upload failure as there, since only the mapping says gone", () => {
		const view = record([withContent], [], {
			...NO_DEPLOYMENT_PHASE_OUTCOMES,
			upload: {
				status: "failed",
				at: AT,
				failure: {
					code: "hq_rejected_upload",
					message: "CommCare HQ refused the app (HTTP 400).",
					details: [],
				},
			},
		});
		expect(plannedInPlaceUpdate(view)).toEqual(withContent);
	});
});

describe("an ended deployment", () => {
	const STOPPED_AT = "2026-11-10T09:00:00.000Z";
	const EARLIER = "2026-10-20T09:00:00.000Z";
	const ended = appMapping({
		remoteId: "hq-ended",
		supersededAt: STOPPED_AT,
		endedReason: "stopped",
		endedByName: "Ada",
	});
	const ENDING = {
		at: STOPPED_AT,
		byName: "Ada",
		reason: "stopped",
		hqAppId: "hq-ended",
		heldByAnotherApp: false,
	} as const;
	/* A mapping a recreate replaced long before the ending. */
	const replaced = appMapping({ remoteId: "hq-old", supersededAt: EARLIER });

	it("reads the latest ending at state ended", () => {
		const view = record([], [replaced, ended], undefined, "ended");
		expect(deploymentEnding(view)).toEqual(ENDING);
		expect(nextPublishAction(view)).toBe("creates-beside");
	});

	/* After a stop, a teammate brings the HQ app in as another Nova app: the
	 * ledger read marks the stopped mapping, and the ending carries it so the
	 * card names no way back to an app that is another's now. */
	it("says another Nova app holds the HQ app it stopped at", () => {
		const view = record(
			[],
			[replaced, { ...ended, heldByAnotherApp: true }],
			undefined,
			"ended",
		);
		expect(deploymentEnding(view)).toEqual({
			...ENDING,
			heldByAnotherApp: true,
		});
		expect(nextPublishAction(view)).toBe("creates-beside");
	});

	it("still reads it after a publish passed preflight or stopped before it made the new app", () => {
		for (const state of ["preflight", "incomplete"] as const) {
			const view = record([], [ended, replaced], undefined, state);
			expect(deploymentEnding(view)).toEqual(ENDING);
			expect(nextPublishAction(view)).toBe("creates-beside");
		}
	});

	it("reads a claimed-elsewhere ending as its own reason", () => {
		const view = record(
			[],
			[
				appMapping({
					supersededAt: STOPPED_AT,
					endedReason: "claimed-elsewhere",
					endedByName: "Grace",
				}),
			],
			undefined,
			"ended",
		);
		expect(deploymentEnding(view)).toMatchObject({
			reason: "claimed-elsewhere",
			byName: "Grace",
		});
	});

	it("is no ending once a publish records a live app mapping", () => {
		const view = record([withContent], [ended], undefined, "uploaded");
		expect(deploymentEnding(view)).toBeNull();
		expect(nextPublishAction(view)).toBe("updates");
	});

	it("is no ending where the latest superseded app mapping carries no reason", () => {
		/* Ended, then made again by a publish whose app HQ later reported
		 * gone and the next publish replaced: the latest mapping is a plain
		 * supersession. */
		const later = appMapping({
			remoteId: "hq-later",
			supersededAt: "2026-11-12T09:00:00.000Z",
		});
		const view = record([], [ended, later], undefined, "preflight");
		expect(deploymentEnding(view)).toBeNull();
		expect(nextPublishAction(view)).toBe("creates");
	});

	it("answers creates-beside in exactly the shapes deploymentEnding is not null", () => {
		const views = [
			...SHAPES.map(({ view }) => view),
			record([], [replaced, ended], undefined, "ended"),
			record([], [ended], undefined, "incomplete"),
			record([withContent], [ended]),
			record([], [replaced]),
		];
		for (const view of views) {
			expect(nextPublishAction(view) === "creates-beside").toBe(
				deploymentEnding(view) !== null,
			);
		}
	});
});

describe("a released mapping", () => {
	it("plans no update in place, whatever it holds", () => {
		expect(plannedInPlaceUpdate(record([released]))).toBeNull();
		expect(
			plannedInPlaceUpdate(record([appMapping({ ...shell, releasedAt: AT })])),
		).toBeNull();
	});
});

/** A list stored for the HQ app the mappings above name. */
const storedList = {
	remoteAppId: "hq-app",
	stored: {
		reviewed: 1,
		ids: ["forms-and-settings-rewritten", "unused-media-entries-removed"],
		webAppsOnInHq: true,
		of: "first-publish",
	},
} as const;

// Contract: the stored first-publish list is shown exactly while the next
// publish updates the HQ app it was stored for. The failure it catches: a
// Publish dialog that leads with what a first publish changes in an HQ app
// CommCare HQ reported gone, where the publish makes a new app instead.
describe("the stored first-publish list", () => {
	const app = {
		connectRoles: [],
		appSettings: { runsOnlyOn: undefined, showIncompleteForms: false },
		lookupSessionColumns(): never {
			throw new Error("An unrelated card asked for a suite build.");
		},
	};

	it("is shown while the live mapping names the app it was stored for", () => {
		expect(firstPublishOf(record([appMapping({})]), storedList, app)).toEqual({
			ids: ["forms-and-settings-rewritten", "unused-media-entries-removed"],
			touchesWorkers: false,
			of: "first-publish",
		});
	});

	it("is not shown for another HQ app, an ended deployment, or an app CommCare HQ reported gone", () => {
		for (const view of [
			record([appMapping({ remoteId: "other" })]),
			record([]),
			record([appMapping({ remoteMissingAt: AT })]),
		])
			expect(firstPublishOf(view, storedList, app)).toBeNull();
	});

	it("is shown for a released mapping, which the publish takes back and updates in place", () => {
		expect(
			firstPublishOf(record([appMapping({ releasedAt: AT })]), storedList, app)
				?.ids,
		).toEqual(["forms-and-settings-rewritten", "unused-media-entries-removed"]);
	});

	it("requires review when the saved lookup notice has no reviewed menus", () => {
		const stored = {
			...storedList.stored,
			reviewedInputs: 1,
			ids: ["lookup-session-column-added"],
		} as const;
		expect(
			firstPublishOf(record([appMapping({})]), { ...storedList, stored }, app),
		).toEqual({
			of: "first-publish",
			ids: [],
			touchesWorkers: false,
			needsReview: true,
		});
	});

	it.each(["first-publish", "next-publish"] as const)(
		"follows the reviewed lookup through removal and restoration (%s)",
		(of) => {
			const doc = lookupSessionApp(undefined, { secondList: true });
			const [reviewed, other] = doc.moduleOrder;
			const id = "lookup-session-column-added";
			const state = {
				remoteAppId: "hq-app",
				stored: {
					reviewed: 1,
					reviewedInputs: 1,
					ids: ["forms-and-settings-rewritten", id],
					lookupSessionMenus: [reviewed],
					webAppsOnInHq: true,
					of,
				},
			} as const;
			const deployment = record([appMapping({})]);
			const show = (current: BlueprintDoc) =>
				firstPublishOf(deployment, state, firstPublishApp(current));
			const shown = {
				of,
				ids: ["forms-and-settings-rewritten", id],
				touchesWorkers: true,
			};
			const hidden = {
				of,
				ids: ["forms-and-settings-rewritten"],
				touchesWorkers: false,
			};
			expect(show(doc)).toEqual(shown);
			const removed = editDoc(doc, (draft) => {
				draft.moduleOrder.reverse();
				delete draft.modules[reviewed].caseListConfig?.deviceLookup;
			});
			// Another menu still emits the column it already had on HQ.
			expect(firstPublishApp(removed).lookupSessionColumns()).toEqual(
				new Set([other]),
			);
			expect(show(removed)).toEqual(hidden);
			// If both lists needed a new column at review, the second still counts.
			expect(
				firstPublishOf(
					deployment,
					{
						...state,
						stored: { ...state.stored, lookupSessionMenus: [reviewed, other] },
					},
					firstPublishApp(removed),
				),
			).toEqual(shown);
			const loaded = editDoc(doc, (draft) => {
				const list = draft.modules[reviewed].caseListConfig;
				if (!list) throw new Error("The reviewed menu lost its list.");
				const name = list.columns[0];
				list.columns[0] = calculatedColumn(name.uuid, "Worker", workerName);
			});
			expect(show(loaded)).toEqual(hidden);
			expect(show(doc)).toEqual(shown);
		},
	);
});
