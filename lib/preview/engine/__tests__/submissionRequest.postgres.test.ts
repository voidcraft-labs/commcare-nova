/** One Preview submission request, end to end over real Project membership,
 * signing and Postgres: a Submit retried after its response was lost, a
 * history archive from a caller with no access, a device time zone the server
 * cannot read, and a check that outlasts the request's time. The request
 * session and Cloud Run's request limit are the only inputs supplied. */
import { gunzipSync, gzipSync } from "node:zlib";
import { v7 } from "uuid";
import { afterEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { BlueprintDoc } from "@/lib/domain";
import { unknownDeviceTimeZoneMessage } from "@/lib/domain/deviceTimeZone";
import {
	formField,
	ifExpr,
	literal,
	matchesPattern,
	term,
} from "@/lib/domain/expression";
import { log } from "@/lib/logger";
import { createInProcessXPathWorkerFactory } from "../../xpath/inProcessWorkerClient";
import { XPathRuntime } from "../../xpath/workerClient";
import { submitFormAction } from "../caseDataBinding";
import { blueprintRevisionDigest } from "../caseDataBindingClient";
import type { SubmissionMutation } from "../caseDataBindingTypes";
import { EngineController } from "../engineController";
import { readFormOpeningAction } from "../formOpeningAction";
import { restoreOpeningCases } from "../formOpeningSnapshot";
import type { FormWorkerHistory } from "../formWorkerHistory";
import { resolveAuthorizedPreviewContext } from "../previewAuthorization";
import type { PreviewDevice } from "../previewDevice";
import {
	REPLAY_CEILING_MS,
	SUBMISSION_CHECK_TOO_LONG_MESSAGE,
	type SubmissionReplayAllowance,
} from "../submissionReplayLimit";
import { packSubmissionWorkerHistory } from "../workerHistoryTransport";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

const member = vi.hoisted(() => ({
	id: "submission-request-member",
	session: "submission-request-session",
}));
vi.mock("@/lib/auth-utils", async (original) => ({
	...(await original<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({
		user: { id: member.id, name: "Visit worker", email: "w@example.invalid" },
		session: { id: member.session },
	}),
}));
/* Cloud Run's request limit, read from `config/runtime-capabilities.json`
 * in production. One test shortens it to see a check outlast it. */
const requestSeconds = vi.hoisted(() => ({
	value: undefined as number | undefined,
}));
vi.mock("@/lib/runtimeCapabilities", async (original) => {
	const actual = await original<typeof import("@/lib/runtimeCapabilities")>();
	const manifest = actual.RUNTIME_CAPABILITIES;
	return {
		...actual,
		RUNTIME_CAPABILITIES: {
			...manifest,
			get cloudRunRequestSeconds() {
				return requestSeconds.value ?? manifest.cloudRunRequestSeconds;
			},
		},
	};
});
/* The replay's allowance, from `submissionReplayLimit.ts` in production. One
 * test shortens its base and step to see a stall end one step after it. */
const replayAllowance = vi.hoisted(() => ({
	value: undefined as SubmissionReplayAllowance | undefined,
}));
vi.mock("../submissionReplayLimit", async (original) => {
	const actual = await original<typeof import("../submissionReplayLimit")>();
	return {
		...actual,
		submissionReplayAllowance: () =>
			replayAllowance.value ?? actual.submissionReplayAllowance(),
	};
});
const h = setupAppStateTestDb("submission_request_", {
	authSchema: "migrated",
	poolMax: 4,
});
const project = "submission-request-project";
afterEach(() => {
	vi.unstubAllEnvs();
	requestSeconds.value = undefined;
	replayAllowance.value = undefined;
	member.id = "submission-request-member";
});

const form = testUuid("request-visit");
const module = testUuid("request-visits");
const score = testUuid("request-score");
const code = testUuid("request-code");
const phone = testUuid("request-phone");

/** A visit whose case reads a random score, so a second pass over the entry
 * would draw a new one, and whose `flagged` check runs a pattern Java's
 * backtracking takes exponential time over on a long run of `a`. */
function visitDoc(app: string): BlueprintDoc {
	return buildDoc(
		{
			appId: app,
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "score", label: "Score", data_type: "decimal" }],
				},
			],
			modules: [
				{
					uuid: module,
					name: "Visits",
					forms: [
						{
							uuid: form,
							name: "Score a visit",
							type: "survey",
							fields: [
								{
									uuid: score,
									kind: "hidden",
									id: "score",
									calculate: { kind: "call", fn: "random", args: [] },
								},
								{ uuid: code, kind: "text", id: "code", label: "Code" },
								{
									uuid: phone,
									kind: "text",
									id: "phone",
									label: "Phone",
									keypad: "numbers",
								},
								{
									kind: "hidden",
									id: "flagged",
									calculate: ifExpr(
										matchesPattern(formField(code), String.raw`^(a+)+\1!$`),
										term(literal(1)),
										term(literal(0)),
									),
								},
							],
						},
					],
				},
			],
		},
		(draft) => {
			draft.forms[form].caseOperations = [
				{
					uuid: testUuid("request-create"),
					id: "score_visit",
					action: "create",
					caseType: "patient",
					target: { kind: "new" },
					name: term(literal("Visit")),
					writes: [{ property: "score", value: term(formField(score)) }],
				},
			];
		},
	);
}

/** Seed the app, open one signed entry of the visit, and hand back what a
 * Preview tab holds for it. */
async function openVisit(app: string, device: PreviewDevice) {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic submission request secret");
	const doc = visitDoc(app);
	await h.seedProjectMember(member.id, project, "owner");
	await h.pool().query(
		`INSERT INTO auth_session (id, "userId", token, "createdAt", "updatedAt", "expiresAt")
		VALUES ($1, $2, $1, now(), now(), now() + interval '1 day')
		ON CONFLICT (id) DO NOTHING`,
		[member.session, member.id],
	);
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		device,
		loadBlueprint: true,
		required: "edit",
	});
	if (context.kind !== "ready" || !context.blueprint)
		throw new Error("Expected the committed visit.");
	const blueprintDigest = await blueprintRevisionDigest(
		hydratePersistedBlueprint(context.blueprint),
	);
	const run = v7();
	const entry = v7();
	const opened = await readFormOpeningAction(
		{ app, module, form, blueprintDigest, run, entry },
		device,
	);
	if (opened.kind !== "opening")
		throw new Error(`Expected the entry to open, got ${opened.kind}.`);
	return { doc, context, blueprintDigest, run, entry, opened };
}

type Visit = Awaited<ReturnType<typeof openVisit>>;

/** A Preview tab's controller over the opened entry. */
async function withEntry<T>(
	visit: Visit,
	device: PreviewDevice,
	use: (controller: EngineController) => Promise<T>,
): Promise<T> {
	const store = createBlueprintDocStore();
	store.getState().load(visit.doc);
	store.getState().startTracking();
	const controller = new EngineController(
		new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
	);
	try {
		controller.setDocStore(store);
		controller.setPreviewDevice(device);
		controller.setPreviewIdentity(visit.context.identity);
		expect(
			await controller.activateFormAsync(
				form,
				undefined,
				restoreOpeningCases(visit.opened.projection.cases),
				undefined,
				{
					appId: visit.doc.appId ?? "",
					boundCases: [],
					menuSelections: {},
					openedEntryKey: visit.entry,
					heldEntryValues: visit.opened.projection.resolvedEntries,
				},
			),
		).toBe(true);
		return await use(controller);
	} finally {
		controller.dispose();
		await controller.awaitSettled();
	}
}

/** What one press of Submit sends, as `FormScreen` builds it. */
async function pressSubmit(
	controller: EngineController,
	visit: Visit,
): Promise<{ mutation: SubmissionMutation; archive?: string }> {
	const checked = await controller.validateAllAsync();
	expect(checked.kind).toBe("valid");
	const submitted = await controller.computeSubmissionMutationAsync(
		{},
		visit.entry,
		checked,
	);
	if (!submitted) throw new Error("The validated form could not submit.");
	const packed = await packSubmissionWorkerHistory({
		...submitted.mutation,
		formOpening: {
			run: visit.run,
			module,
			evidence: visit.opened.evidence,
		},
	});
	return { mutation: packed.mutation, archive: packed.historyData };
}

/** The worker history a request carries in its archive. */
function recordedHistory(request: { archive?: string }): FormWorkerHistory {
	if (request.archive === undefined)
		throw new Error("Expected the request to carry its history.");
	return JSON.parse(
		gunzipSync(Buffer.from(request.archive, "base64")).toString("utf8"),
	);
}

function send(
	app: string,
	visit: Visit,
	device: PreviewDevice,
	request: { mutation: SubmissionMutation; archive?: string },
	viewerTimeZone = "UTC",
) {
	return submitFormAction(
		request.mutation,
		app,
		visit.blueprintDigest,
		viewerTimeZone,
		undefined,
		undefined,
		device,
		undefined,
		undefined,
		undefined,
		undefined,
		request.archive,
	);
}

async function savedScores(app: string): Promise<string[]> {
	const saved = await h
		.pool()
		.query(
			"SELECT properties->>'score' AS score FROM cases WHERE app_id = $1 AND case_type = 'patient' ORDER BY case_id",
			[app],
		);
	return saved.rows.map((row) => row.score);
}

/* The worker presses Submit, the server saves the entry, and the answer never
 * comes back. Pressing Submit again sends the same request, which the server
 * answers from the saved entry's receipt. A request that never arrived is
 * the same request as the one that follows it, so the entry saves once
 * either way. A blur between the presses changes nothing the entry holds. */
it.each([
	["Web Apps", webAppsDevice()],
	["Android", androidDevice()],
] as const)(
	"saves a Submit retried after its response was lost exactly once in %s",
	async (_platform, device) => {
		const app = `retried-submit-${device.platform}`;
		const visit = await openVisit(app, device);
		await withEntry(visit, device, async (controller) => {
			expect(await controller.setValueAtAsync("/data/code", "visit")).toBe(
				true,
			);
			const first = await pressSubmit(controller, visit);
			// The worker leaves the field, then presses Submit again.
			expect(await controller.touchAtAsync("/data/code")).toBe(true);
			const second = await pressSubmit(controller, visit);
			expect(second.mutation).toEqual(first.mutation);
			expect(recordedHistory(second)).toEqual(recordedHistory(first));

			const saved = await send(app, visit, device, first);
			expect(saved, JSON.stringify(saved)).toMatchObject({ kind: "survey" });
			// The response to the first was lost; the second is answered the same.
			expect(await send(app, visit, device, second)).toEqual(saved);
			const scores = await savedScores(app);
			expect(scores).toHaveLength(1);

			/* An answer changed after the lost response makes a different
			 * request, and the worker is told the entry was already saved. */
			expect(await controller.setValueAtAsync("/data/code", "changed")).toBe(
				true,
			);
			const changed = await pressSubmit(controller, visit);
			expect(await send(app, visit, device, changed)).toEqual({
				kind: "error",
				message:
					"This form entry was already submitted with different answers. Start a new form entry before submitting again.",
			});
			expect(await savedScores(app)).toEqual(scores);
		});
	},
	30_000,
);

/* Web Apps keeps the earlier answer when its number keypad refuses a typed
 * one, shows the keypad's message, and holds Submit disabled while any
 * question shows an error once Submit was pressed (`entries.js::PhoneEntry`,
 * `form_ui.js::enableSubmitButton`). The refusal is no worker action, so a
 * Submit pressed again after it, with the earlier pass's response lost,
 * runs a fresh pass that finds the refusal instead of reusing the pass that
 * found the entry valid. */
it("finds a refused keypad answer when Submit is pressed again in Web Apps", async () => {
	const app = "refused-after-submit";
	const device = webAppsDevice();
	const visit = await openVisit(app, device);
	await withEntry(visit, device, async (controller) => {
		expect(await controller.setValueAtAsync("/data/phone", "1234")).toBe(true);
		await pressSubmit(controller, visit);
		await controller.setValueAtAsync("/data/phone", "12a4");
		const checked = await controller.validateAllAsync();
		expect(checked).toMatchObject({
			kind: "invalid",
			target: { fieldUuid: phone, instancePath: "/data/phone" },
		});
	});
}, 30_000);

/** A gzip archive that inflates past the server's limit from a few kilobytes,
 * as base64. */
function inflatingArchive(): string {
	return gzipSync(Buffer.alloc(32 * 1024 * 1024, 0x20)).toString("base64");
}

/* The history archive is the costliest part of a request to read. A caller
 * with no access to the app is turned away before any of it is decoded,
 * inflated or parsed, whatever it holds: they are told the app was not found,
 * exactly as with no archive at all. A member's oversized archive is refused
 * as unreadable. */
it("turns away a caller with no access before reading their history archive", async () => {
	const app = "archive-before-access";
	const device = webAppsDevice();
	const visit = await openVisit(app, device);
	const request = await withEntry(visit, device, (controller) =>
		pressSubmit(controller, visit),
	);
	const archives = [
		"not base64 at all !",
		"A".repeat(2 * 1024 * 1024),
		inflatingArchive(),
		request.archive,
	];
	member.id = "submission-request-outsider";
	for (const archive of archives)
		expect(await send(app, visit, device, { ...request, archive })).toEqual({
			kind: "error",
			message: "App not found.",
		});
	member.id = "submission-request-member";
	const unreadable = {
		kind: "error",
		message:
			"We couldn't read the form’s earlier answers. You can reopen the form and try again.",
	};
	for (const archive of archives.slice(0, 3))
		expect(await send(app, visit, device, { ...request, archive })).toEqual(
			unreadable,
		);
	expect(await savedScores(app)).toEqual([]);
	expect(await send(app, visit, device, request)).toMatchObject({
		kind: "survey",
	});
});

/* The browser reported a zone the server's time zone data does not hold, so
 * the server cannot read the form's dates as the browser did. The opening
 * says so before the worker answers anything, and a submission says so
 * rather than checking the entry in another zone. */
it("names a device time zone the server cannot read, at opening and at submission", async () => {
	const app = "unknown-device-zone";
	const device = webAppsDevice();
	const visit = await openVisit(app, device);
	expect(
		await readFormOpeningAction(
			{
				app,
				module,
				form,
				blueprintDigest: visit.blueprintDigest,
				run: v7(),
				entry: v7(),
				viewerTimeZone: "Nowhere/Land",
			},
			device,
		),
	).toEqual({
		kind: "error",
		message: unknownDeviceTimeZoneMessage("Nowhere/Land"),
	});
	const request = await withEntry(visit, device, (controller) =>
		pressSubmit(controller, visit),
	);
	expect(await send(app, visit, device, request, "Nowhere/Land")).toEqual({
		kind: "error",
		message: unknownDeviceTimeZoneMessage("Nowhere/Land"),
	});
	expect(await savedScores(app)).toEqual([]);
});

/* The same entry with one more answer ahead of the rest, whose check
 * backtracks for far longer than any limit here, and `padding` actions that
 * change nothing after it. */
async function stallingSubmission(
	request: { mutation: SubmissionMutation; archive?: string },
	padding = 0,
) {
	const unpacked = recordedHistory(request);
	const shift = 1 + padding;
	return packSubmissionWorkerHistory({
		...request.mutation,
		operationAnswers: request.mutation.operationAnswers && {
			...request.mutation.operationAnswers,
			workerHistory: {
				...unpacked,
				actions: [
					{
						kind: "answers",
						answers: [{ path: "/data/code", value: `${"a".repeat(32)}b` }],
					},
					...Array.from({ length: padding }, () => ({
						kind: "screen-answers-saved" as const,
					})),
					...unpacked.actions,
				],
				// Readings taken while the entry opened stay at step 0.
				reads: unpacked.reads.map((read) => ({
					...read,
					step: read.step > 0 ? read.step + shift : 0,
				})),
				widgetClocks: unpacked.widgetClocks?.map((clock) => ({
					...clock,
					step: clock.step > 0 ? clock.step + shift : 0,
				})),
			},
		},
	});
}

/* A check that outlasts the request's time ends with the request, tells the
 * worker plainly that nothing was saved, and pages no one: it is an outcome,
 * not a fault. Cloud Run's limit here leaves the request one second. */
it("tells the worker plainly when checking the entry outlasts the request", async () => {
	const app = "check-outlasts-request";
	// Android reruns only what an answer reaches, so the added answer draws no
	// new random score and only its pattern check runs.
	const device = androidDevice();
	const visit = await openVisit(app, device);
	const request = await withEntry(visit, device, (controller) =>
		pressSubmit(controller, visit),
	);
	const slow = await stallingSubmission(request);
	requestSeconds.value = 31;
	const started = performance.now();
	expect(
		await send(app, visit, device, {
			mutation: slow.mutation,
			archive: slow.historyData,
		}),
	).toEqual({ kind: "error", message: SUBMISSION_CHECK_TOO_LONG_MESSAGE });
	expect(performance.now() - started).toBeLessThan(10_000);
	expect(log.error).not.toHaveBeenCalled();
	expect(log.critical).not.toHaveBeenCalled();
	expect(await savedScores(app)).toEqual([]);
}, 30_000);

/* The replay earns its time one action at a time. A history padded with
 * thousands of actions after one that stalls claims nothing for them: the
 * replay ends one step after the last action that finished, under Cloud
 * Run's real request limit. Here the base is one second and a step half a
 * second; the padding alone would have claimed 20,000 steps. */
it("ends a stalled replay one step after its last finished action, however long its history", async () => {
	const app = "check-padded-history";
	const device = androidDevice();
	const visit = await openVisit(app, device);
	const request = await withEntry(visit, device, (controller) =>
		pressSubmit(controller, visit),
	);
	const padded = await stallingSubmission(request, 20_000);
	replayAllowance.value = {
		baseMs: 1_000,
		stepMs: 500,
		ceilingMs: REPLAY_CEILING_MS,
	};
	const started = performance.now();
	expect(
		await send(app, visit, device, {
			mutation: padded.mutation,
			archive: padded.historyData,
		}),
	).toEqual({ kind: "error", message: SUBMISSION_CHECK_TOO_LONG_MESSAGE });
	expect(performance.now() - started).toBeLessThan(10_000);
	expect(log.error).not.toHaveBeenCalled();
	expect(log.critical).not.toHaveBeenCalled();
	expect(await savedScores(app)).toEqual([]);
}, 30_000);
