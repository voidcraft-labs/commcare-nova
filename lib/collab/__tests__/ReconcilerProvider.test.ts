/**
 * Network-wiring tests for the React-free reconciler runtime.
 *
 * The reconciler state machine has its own headless suite. These cases exercise
 * the thin EventSource ownership layer that cannot be proven through broker or
 * reconciler tests alone: a Project handoff must clear retained tenant data,
 * replace the stream, and reject callbacks queued by the superseded instance.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { withSocketHttpPeer } from "@/__tests__/helpers/httpPeer";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { lookupManifestFrameSchema } from "@/lib/collab/lookupManifestFrame";
import type { PresenceFrame } from "@/lib/collab/presenceTypes";
import { presenceFrameSchema } from "@/lib/collab/presenceTypes";
import {
	createReconcilerRuntime as createRuntime,
	type ReconcilerBrowserEffects,
} from "@/lib/collab/ReconcilerProvider";
import type {
	PlacementConflictReplay,
	SaveSignal,
} from "@/lib/collab/reconciler";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import {
	type PlacementHold,
	placementTargetKey,
} from "@/lib/doc/placementHolds";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { BlueprintDoc } from "@/lib/doc/types";
import { asUuid, blueprintDocSchema } from "@/lib/domain";
import type { LookupManifest } from "@/lib/lookup/types";
import { hqChangesBroughtInToast } from "@/lib/publish/hqChangesCopy";
import { createBuilderSessionStore } from "@/lib/session/store";
import { toastStore } from "@/lib/ui/toastStore";

const reportClientError = vi.hoisted(() => vi.fn());
vi.mock("@/lib/clientErrorReporter", () => ({ reportClientError }));
const getLookupManifestAction = vi.hoisted(() => vi.fn());
vi.mock("@/lib/lookup/actions", () => ({ getLookupManifestAction }));
const invalidateCaseData = vi.hoisted(() => vi.fn());
vi.mock("@/lib/preview/hooks/caseDataInvalidation", () => ({
	invalidateCaseData,
}));

const SOURCE_MANIFEST = lookupManifestFrameSchema.parse({
	projectId: "project-source",
	projectRevision: "17",
	tables: [
		{
			id: "01890f45-0000-7000-8000-000000000001",
			name: "Facilities",
			tag: "facilities",
			columnCount: 2,
			rowCount: 3,
			dataBytes: 128,
			definitionRevision: "12",
			rowsRevision: "17",
			tableRevision: "17",
		},
	],
});

const DESTINATION_MANIFEST = lookupManifestFrameSchema.parse({
	projectId: "project-destination",
	projectRevision: "1",
	tables: [],
});

const SOURCE_PRESENCE = presenceFrameSchema.parse([
	{
		userId: "source-user",
		sessionId: "source-session",
		name: "Source collaborator",
		image: null,
		email: "source@dimagi.com",
		color: "#123456",
		location: { kind: "home" },
		updatedAt: 1,
	},
]);

const DESTINATION_PRESENCE = presenceFrameSchema.parse([
	{
		...SOURCE_PRESENCE[0],
		userId: "destination-user",
		sessionId: "destination-session",
		name: "Destination collaborator",
		email: "destination@dimagi.com",
	},
]);

function emptyDoc(): BlueprintDoc {
	return hydratePersistedBlueprint(
		blueprintDocSchema.parse({
			appId: "app-1",
			appName: "App",
			connectRoles: [],
			appSettings: { showSavedForms: false, showIncompleteForms: false },
			caseTypes: null,
			modules: {},
			forms: {},
			fields: {},
			moduleOrder: [],
			formOrder: {},
			fieldOrder: {},
		}),
	);
}

const effects: ReconcilerBrowserEffects = {
	pageUrl: () => "https://nova.invalid/build/app-1",
	activateHistory: () => {},
	deactivateHistory: () => {},
	navigateToReview: () => {},
};
const runtimes: ReturnType<typeof createRuntime>[] = [];
function createReconcilerRuntime(...args: Parameters<typeof createRuntime>) {
	const runtime = createRuntime(
		args[0],
		args[1],
		args[2],
		args[3],
		args[4] ?? effects,
	);
	runtimes.push(runtime);
	return runtime;
}

type FakeListener = (event: { data?: string; lastEventId?: string }) => void;

class FakeEventSource {
	static readonly CLOSED = 2;
	static readonly instances: FakeEventSource[] = [];

	readonly listeners = new Map<string, Set<FakeListener>>();
	readyState = 1;

	constructor(readonly url: string) {
		FakeEventSource.instances.push(this);
	}

	addEventListener(type: string, listener: FakeListener): void {
		const listeners = this.listeners.get(type) ?? new Set<FakeListener>();
		listeners.add(listener);
		this.listeners.set(type, listeners);
	}

	close(): void {
		this.readyState = FakeEventSource.CLOSED;
	}

	emit(type: string, data?: string, lastEventId = ""): void {
		for (const listener of this.listeners.get(type) ?? []) {
			listener({ data, lastEventId });
		}
	}
}

afterEach(() => {
	// The page leaves: every runtime suspends and drops any report it held.
	for (const runtime of runtimes.splice(0)) runtime.pageHidden();
	FakeEventSource.instances.length = 0;
	reportClientError.mockReset();
	getLookupManifestAction.mockReset();
	invalidateCaseData.mockReset();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("ReconcilerProvider EventSource ownership", () => {
	it("activates a dormant build at the server-provided cursor without replacing its doc", () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const docStore = createBlueprintDocStore();
		docStore.getState().load(toPersistableDoc(emptyDoc()));
		docStore
			.getState()
			.applyMany([{ kind: "setAppName", name: "Built locally" }]);
		const sessionStore = createBuilderSessionStore({
			projectId: "project-seeded-by-build-new",
			role: "editor",
			canEdit: true,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: undefined, baseSeq: 0, userId: "self" },
			() => {},
		);

		runtime.start();
		expect(FakeEventSource.instances).toHaveLength(0);
		sessionStore.getState().activateCreatedApp("app-created", {
			projectId: "project-seeded-by-build-new",
			role: "editor",
			canEdit: true,
		});
		runtime.activate("app-created", 7);

		expect(runtime.reconciler.getSnapshot()).toMatchObject({
			appId: "app-created",
			baseSeq: 7,
		});
		expect(docStore.getState().doc.appName).toBe("Built locally");
		expect(FakeEventSource.instances[0]?.url).toBe(
			"/api/apps/app-created/stream?since=7",
		);
		runtime.suspend();
	});

	it("clears Project-scoped state on reload and ignores the superseded stream", async () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const docStore = createBlueprintDocStore();
		const persistedDoc = toPersistableDoc(emptyDoc());
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		docStore.getState().load(persistedDoc);
		docStore.getState().startTracking();

		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					projectId: "project-destination",
					role: "editor",
					canEdit: true,
					blueprint: persistedDoc,
					baseSeq: 0,
					recordedHolds: [],
				}),
			),
		);

		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 0, userId: "self" },
			() => {},
		);
		const lookupSnapshots: Array<LookupManifest | null> = [];
		const presenceSnapshots: PresenceFrame[] = [];
		runtime.lookupManifestBroker.subscribe((snapshot) => {
			lookupSnapshots.push(snapshot);
		});
		runtime.presenceSubs.add((snapshot) => {
			presenceSnapshots.push(snapshot);
		});

		runtime.start();
		const sourceStream = FakeEventSource.instances[0];
		expect(sourceStream.url).toBe("/api/apps/app-1/stream?since=0");
		sourceStream.emit("lookup-revision", JSON.stringify(SOURCE_MANIFEST));
		sourceStream.emit("presence", JSON.stringify(SOURCE_PRESENCE));
		expect(lookupSnapshots).toEqual([SOURCE_MANIFEST]);
		expect(presenceSnapshots).toEqual([SOURCE_PRESENCE]);

		sourceStream.emit("reload");
		expect(sourceStream.readyState).toBe(FakeEventSource.CLOSED);
		expect(lookupSnapshots).toEqual([SOURCE_MANIFEST, null]);
		expect(presenceSnapshots).toEqual([SOURCE_PRESENCE, []]);

		await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
		const destinationStream = FakeEventSource.instances[1];

		// Queued callbacks can still invoke the old listener after close. Ownership
		// guards must reject them so source data cannot relatch after the reset.
		sourceStream.emit("lookup-revision", JSON.stringify(SOURCE_MANIFEST));
		sourceStream.emit("presence", JSON.stringify(SOURCE_PRESENCE));
		expect(lookupSnapshots).toEqual([SOURCE_MANIFEST, null]);
		expect(presenceSnapshots).toEqual([SOURCE_PRESENCE, []]);

		destinationStream.emit(
			"lookup-revision",
			JSON.stringify(DESTINATION_MANIFEST),
		);
		destinationStream.emit("presence", JSON.stringify(DESTINATION_PRESENCE));
		expect(lookupSnapshots).toEqual([
			SOURCE_MANIFEST,
			null,
			DESTINATION_MANIFEST,
		]);
		expect(presenceSnapshots).toEqual([
			SOURCE_PRESENCE,
			[],
			DESTINATION_PRESENCE,
		]);

		runtime.suspend();
		expect(destinationStream.readyState).toBe(FakeEventSource.CLOSED);
	});

	it("hands the store the first read's recorded holds, then each reload's beside what it knew of targets the reloaded document does not hold", async () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const docStore = createBlueprintDocStore();
		const persistedDoc = toPersistableDoc(emptyDoc());
		docStore.getState().load(persistedDoc);
		docStore.getState().startTracking();
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		const firstRead: PlacementHold = {
			target: "own-close",
			formUuid: asUuid("01890f45-0000-7000-8000-0000000000a1"),
			placement: { kind: "save-to-case", path: ["close_case"] },
		};
		const reloadRead: PlacementHold = {
			target: "query-repeat",
			fieldUuid: asUuid("01890f45-0000-7000-8000-0000000000b1"),
			placement: "count",
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					projectId: "project-source",
					role: "editor",
					canEdit: true,
					blueprint: persistedDoc,
					baseSeq: 3,
					recordedHolds: [reloadRead],
				}),
			),
		);

		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{
				appId: "app-1",
				baseSeq: 0,
				recordedHolds: [firstRead],
				userId: "self",
			},
			() => {},
		);
		expect(docStore.getState().recordedHolds).toEqual(
			new Map([[placementTargetKey(firstRead), firstRead]]),
		);

		runtime.start();
		FakeEventSource.instances[0].emit("reload");
		await vi.waitFor(() =>
			expect(runtime.reconciler.getSnapshot()).toMatchObject({
				reloadInFlight: false,
				reloadPending: false,
				baseSeq: 3,
			}),
		);
		// The empty document holds neither target, so the first read's own
		// close stays beside the reload's query repeat.
		const reloaded = new Map<string, PlacementHold>([
			[placementTargetKey(firstRead), firstRead],
			[placementTargetKey(reloadRead), reloadRead],
		]);
		expect(docStore.getState().recordedHolds).toEqual(reloaded);
		expect(runtime.reconciler.getSnapshot().recordedHolds).toEqual(reloaded);
		runtime.suspend();
	});

	it.each([
		{
			name: "a malformed mutation frame",
			event: "mutation",
			data: JSON.stringify({
				seq: 1,
				batchId: "peer-batch",
				actorId: "peer",
				kind: "autosave",
				mutations: [
					{ kind: "setAppName", name: "must not apply", unexpected: true },
				],
			}),
			reportsClientError: true,
			errorMessage: "Reconciler protocol mismatch: mutation frame rejected",
		},
		{
			name: "a malformed revocation frame",
			event: "revoked",
			data: JSON.stringify({
				reason: "access-revoked",
				unexpected: true,
			}),
			reportsClientError: true,
			errorMessage: "Reconciler: malformed revocation frame",
		},
		{
			name: "a server protocol-failure terminal",
			event: "protocol-failure",
			data: JSON.stringify({ reason: "malformed-mutation-suffix" }),
			reportsClientError: false,
			errorMessage: undefined,
		},
	])(
		"disowns the stream and reloads from the unchanged cursor after $name",
		async ({ event, data, reportsClientError, errorMessage }) => {
			vi.stubGlobal("EventSource", FakeEventSource);
			const persistedDoc = toPersistableDoc(emptyDoc());
			const docStore = createBlueprintDocStore();
			docStore.getState().load(persistedDoc);
			docStore.getState().startTracking();
			const sessionStore = createBuilderSessionStore({
				appId: "app-1",
				projectId: "project-source",
				role: "editor",
				canEdit: true,
			});

			const reloadResponse = Promise.withResolvers<Response>();
			const reloadFetch = vi.fn(() => reloadResponse.promise);
			vi.stubGlobal("fetch", reloadFetch);

			const runtime = createReconcilerRuntime(
				docStore,
				sessionStore,
				{ appId: "app-1", baseSeq: 0, userId: "self" },
				() => {},
			);
			runtime.start();
			const sourceStream = FakeEventSource.instances[0];

			sourceStream.emit(event, data, "14");

			expect(sourceStream.readyState).toBe(FakeEventSource.CLOSED);
			expect(runtime.reconciler.getSnapshot().baseSeq).toBe(0);
			expect(docStore.getState().doc.appName).toBe("App");
			expect(reloadFetch).toHaveBeenCalledTimes(1);
			if (reportsClientError) {
				if (event === "mutation") {
					expect(reportClientError).toHaveBeenCalledWith(
						expect.objectContaining({
							diagnostics: expect.objectContaining({
								component: "reconciler",
								operation: "mutation-frame",
								failureKind: "mutation-admission",
								appId: "app-1",
								baseSeq: 0,
								eventId: "14",
								payloadBytes: new TextEncoder().encode(data).byteLength,
							}),
						}),
						expect.any(Error),
					);
				} else {
					expect(reportClientError).toHaveBeenCalledWith(
						expect.objectContaining({ message: errorMessage }),
					);
				}
			} else {
				expect(reportClientError).not.toHaveBeenCalled();
			}

			reloadResponse.resolve(
				Response.json({
					projectId: "project-source",
					role: "editor",
					canEdit: true,
					blueprint: persistedDoc,
					baseSeq: 0,
					recordedHolds: [],
				}),
			);
			await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
			expect(FakeEventSource.instances[1]?.url).toBe(
				"/api/apps/app-1/stream?since=0",
			);

			runtime.suspend();
		},
	);

	it.each(["mutation", "reload"] as const)(
		"reports malformed %s JSON without retaining the native parser payload",
		async (boundary) => {
			vi.stubGlobal("EventSource", FakeEventSource);
			const persistedDoc = toPersistableDoc(emptyDoc());
			const docStore = createBlueprintDocStore();
			docStore.getState().load(persistedDoc);
			const sessionStore = createBuilderSessionStore({
				appId: "app-1",
				projectId: "project-source",
				role: "editor",
				canEdit: true,
			});
			const privateValue = "secretPII";
			vi.stubGlobal(
				"fetch",
				vi.fn(async () =>
					boundary === "reload"
						? new Response(privateValue)
						: Response.json({
								projectId: "project-source",
								role: "editor",
								canEdit: true,
								blueprint: persistedDoc,
								baseSeq: 0,
								recordedHolds: [],
							}),
				),
			);
			const reported = Promise.withResolvers<void>();
			reportClientError.mockImplementationOnce(() => reported.resolve());
			const runtime = createReconcilerRuntime(
				docStore,
				sessionStore,
				{ appId: "app-1", baseSeq: 0, userId: "self" },
				() => {},
			);
			runtime.start();
			const source = FakeEventSource.instances[0];
			source.emit(
				boundary === "mutation" ? "mutation" : "reload",
				privateValue,
			);
			await reported.promise;
			const [payload, error] = reportClientError.mock.calls[0];
			expect(payload.diagnostics).toMatchObject({
				operation: boundary === "mutation" ? "mutation-frame" : "reload-get",
				failureKind: boundary === "mutation" ? "json" : "invalid-json",
			});
			expect(error).toBeInstanceOf(Error);
			expect(String(error)).not.toContain(privateValue);
			expect(error.stack).not.toContain(privateValue);
			expect(error.cause).toBeUndefined();
			expect(error.originalError).toBeUndefined();
			expect(payload.stack).not.toContain(privateValue);
			expect(source.readyState).toBe(FakeEventSource.CLOSED);
			expect(runtime.reconciler.getSnapshot().baseSeq).toBe(0);
			if (boundary === "mutation") {
				await vi.waitFor(() =>
					expect(FakeEventSource.instances).toHaveLength(2),
				);
			} else {
				expect(sessionStore.getState().accessPhase).toBe("reconnecting");
			}
			runtime.suspend();
		},
	);

	it("links a rejected recovery snapshot to the malformed mutation that triggered it", async () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const persistedDoc = toPersistableDoc(emptyDoc());
		const propertyUuid = "01890f45-0000-7000-8000-000000000001";
		const privateChoice = "private-choice-must-not-reach-telemetry";
		const docStore = createBlueprintDocStore();
		docStore.getState().load(persistedDoc);
		docStore.getState().startTracking();
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					projectId: "project-source",
					role: "editor",
					canEdit: true,
					blueprint: {
						...persistedDoc,
						userProperties: {
							[propertyUuid]: {
								uuid: propertyUuid,
								slug: "private_choice",
								label: "Private choice",
								choices: [privateChoice, privateChoice],
							},
						},
						userPropertyOrder: [propertyUuid],
					},
					baseSeq: 14,
					recordedHolds: [],
				}),
			),
		);

		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 13, userId: "self" },
			() => {},
		);
		runtime.start();
		FakeEventSource.instances[0].emit(
			"mutation",
			JSON.stringify({
				seq: 14,
				batchId: "peer-batch",
				actorId: "peer",
				kind: "autosave",
				mutations: [
					{ kind: "setAppName", name: "not-retained", unexpected: true },
				],
			}),
			"14",
		);

		await vi.waitFor(() => expect(reportClientError).toHaveBeenCalledTimes(2));
		expect(reportClientError).toHaveBeenLastCalledWith(
			expect.objectContaining({
				message: "Reconciler recovery snapshot rejected",
				diagnostics: expect.objectContaining({
					component: "reconciler",
					operation: "reload-get",
					failureKind: "snapshot-schema",
					appId: "app-1",
					baseSeq: 13,
					httpStatus: 200,
					recoveryTrigger: "malformed-mutation-frame",
					eventId: "14",
					issues: expect.arrayContaining([
						expect.stringContaining(
							`/blueprint/userProperties/${propertyUuid}/choices/1`,
						),
					]),
				}),
			}),
			expect.any(Error),
		);
		const [reportedPayload, reportedError] =
			reportClientError.mock.lastCall ?? [];
		expect(reportedPayload?.stack).not.toContain(privateChoice);
		expect(reportedError).toMatchObject({
			message: "reconciler reload snapshot failed schema admission",
		});
		expect((reportedError as Error).stack).not.toContain(privateChoice);
		expect(JSON.stringify(reportClientError.mock.calls)).not.toContain(
			privateChoice,
		);
		runtime.suspend();
	});

	it("does not trust an unknown canonicality reason from a malformed PUT response", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("EventSource", FakeEventSource);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json(
					{
						type: "mutation_wire_canonicality_invalid",
						details: {
							mutationIndex: 0,
							pointer: "/0/name",
							reason: "invented-reason",
						},
					},
					{ status: 400 },
				),
			),
		);
		const persistedDoc = toPersistableDoc(emptyDoc());
		const docStore = createBlueprintDocStore();
		docStore.getState().load(persistedDoc);
		docStore.getState().startTracking();
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 0, userId: "self" },
			() => {},
		);
		const observed: string[] = [];

		runtime.start();
		docStore
			.getState()
			.applyMany([{ kind: "setAppName", name: "Still local" }]);
		runtime.reconciler.dispatchHumanBatch((signal) =>
			observed.push(signal.kind),
		);
		await vi.waitFor(() => expect(observed).toContain("error"));

		const snapshot = runtime.reconciler.getSnapshot();
		expect(snapshot.revoked).toBe(false);
		expect(snapshot.sentPending).toHaveLength(1);
		expect(docStore.getState().doc.appName).toBe("Still local");
		expect(observed).not.toContain("permanent");
		runtime.suspend();
	});

	it("clears and authoritatively refetches only presence after a malformed frame", async () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const presenceFetch = vi.fn(async () =>
			Response.json(DESTINATION_PRESENCE),
		);
		vi.stubGlobal("fetch", presenceFetch);
		const persistedDoc = toPersistableDoc(emptyDoc());
		const docStore = createBlueprintDocStore();
		docStore.getState().load(persistedDoc);
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 0, userId: "self" },
			() => {},
		);
		const presenceSnapshots: PresenceFrame[] = [];
		runtime.presenceSubs.add((snapshot) => presenceSnapshots.push(snapshot));

		runtime.start();
		const stream = FakeEventSource.instances[0];
		stream.emit("presence", JSON.stringify(SOURCE_PRESENCE));
		stream.emit(
			"presence",
			JSON.stringify([
				{
					...SOURCE_PRESENCE[0],
					unexpected: true,
				},
			]),
		);

		expect(presenceSnapshots).toEqual([SOURCE_PRESENCE, []]);
		await vi.waitFor(() =>
			expect(presenceSnapshots).toEqual([
				SOURCE_PRESENCE,
				[],
				DESTINATION_PRESENCE,
			]),
		);
		expect(presenceFetch).toHaveBeenCalledExactlyOnceWith(
			"/api/apps/app-1/presence",
			{ cache: "no-store" },
		);
		expect(stream.readyState).not.toBe(FakeEventSource.CLOSED);
		expect(reportClientError).toHaveBeenCalledWith(
			expect.objectContaining({
				message: "Reconciler: malformed presence frame",
			}),
		);
		runtime.suspend();
	});

	it("clears and authoritatively refetches lookup state after a malformed frame", async () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const refreshed = lookupManifestFrameSchema.parse({
			projectId: "project-source",
			projectRevision: "18",
			tables: [],
		});
		getLookupManifestAction.mockResolvedValue({
			success: true,
			value: refreshed,
		});
		const docStore = createBlueprintDocStore();
		docStore.getState().load(toPersistableDoc(emptyDoc()));
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 0, userId: "self" },
			() => {},
		);
		const snapshots: Array<LookupManifest | null> = [];
		runtime.lookupManifestBroker.subscribe((snapshot) =>
			snapshots.push(snapshot),
		);

		runtime.start();
		const stream = FakeEventSource.instances[0];
		stream.emit("lookup-revision", JSON.stringify(SOURCE_MANIFEST));
		stream.emit(
			"lookup-revision",
			JSON.stringify({ ...SOURCE_MANIFEST, unexpected: true }),
		);

		expect(snapshots).toEqual([SOURCE_MANIFEST, null]);
		await vi.waitFor(() =>
			expect(snapshots).toEqual([SOURCE_MANIFEST, null, refreshed]),
		);
		expect(getLookupManifestAction).toHaveBeenCalledExactlyOnceWith(
			"project-source",
		);
		expect(stream.readyState).not.toBe(FakeEventSource.CLOSED);
		expect(reportClientError).toHaveBeenCalledWith(
			expect.objectContaining({
				message: "Reconciler: malformed lookup manifest frame",
			}),
		);
		runtime.suspend();
	});

	it("cancels a superseded reopen while a non-SSE reload is pending", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("EventSource", FakeEventSource);
		const persistedDoc = toPersistableDoc(emptyDoc());
		const docStore = createBlueprintDocStore();
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		docStore.getState().load(persistedDoc);
		docStore.getState().startTracking();

		let resolveReload: ((response: unknown) => void) | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(
				() =>
					new Promise((resolve) => {
						resolveReload = resolve;
					}),
			),
		);

		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 0, userId: "self" },
			() => {},
		);
		const lookupSnapshots: Array<LookupManifest | null> = [];
		runtime.lookupManifestBroker.subscribe((snapshot) => {
			lookupSnapshots.push(snapshot);
		});
		runtime.start();
		const sourceStream = FakeEventSource.instances[0];
		sourceStream.emit("lookup-revision", JSON.stringify(SOURCE_MANIFEST));

		// A terminal transport error schedules a reopen against this captured
		// stream. Before that timer fires, a mutation gap starts the authoritative
		// reload path without an SSE `reload` event.
		sourceStream.readyState = FakeEventSource.CLOSED;
		sourceStream.emit("error");
		sourceStream.emit(
			"mutation",
			JSON.stringify({
				seq: 2,
				batchId: "gap-batch",
				actorId: "peer",
				kind: "autosave",
				mutations: [],
			}),
		);
		expect(lookupSnapshots).toEqual([SOURCE_MANIFEST, null]);
		expect(resolveReload).toBeTypeOf("function");

		await vi.advanceTimersByTimeAsync(1_000);
		// The retry closure belongs to the disowned source stream and must not
		// create a second connection while the authoritative GET is pending.
		expect(FakeEventSource.instances).toHaveLength(1);

		resolveReload?.(
			Response.json({
				projectId: "project-destination",
				role: "editor",
				canEdit: true,
				blueprint: persistedDoc,
				baseSeq: 0,
				recordedHolds: [],
			}),
		);
		await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));

		runtime.suspend();
		expect(FakeEventSource.instances[1].readyState).toBe(
			FakeEventSource.CLOSED,
		);
	});

	it("fails closed when a Project-scoped surface cannot clear", () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: true, status: 200 })),
		);
		const persistedDoc = toPersistableDoc(emptyDoc());
		const docStore = createBlueprintDocStore();
		docStore.getState().load(persistedDoc);
		docStore.getState().startTracking();
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 0, userId: "self" },
			() => {},
		);
		const survivor = vi.fn();
		runtime.lookupManifestBroker.subscribe((snapshot) => {
			if (snapshot === null) throw new Error("surface retained source data");
		});
		runtime.lookupManifestBroker.subscribe(survivor);

		runtime.start();
		const sourceStream = FakeEventSource.instances[0];
		sourceStream.emit("lookup-revision", JSON.stringify(SOURCE_MANIFEST));
		sourceStream.emit("reload");

		expect(survivor).toHaveBeenLastCalledWith(null);
		expect(sessionStore.getState()).toMatchObject({
			canEdit: false,
			accessPhase: "revoked",
		});
		expect(runtime.reconciler.getSnapshot().revoked).toBe(true);
		expect(FakeEventSource.instances).toHaveLength(1);
		expect(reportClientError).toHaveBeenCalledWith(
			expect.objectContaining({
				message: "Project-scope cache reset failed (app app-1)",
			}),
		);
		runtime.suspend();
	});

	it("clears Project-scoped state before confirming that view access is gone", () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const persistedDoc = toPersistableDoc(emptyDoc());
		const docStore = createBlueprintDocStore();
		docStore.getState().load(persistedDoc);
		docStore.getState().startTracking();
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 0, userId: "self" },
			() => {},
		);
		const lookupSnapshots: Array<LookupManifest | null> = [];
		const presenceSnapshots: PresenceFrame[] = [];
		runtime.lookupManifestBroker.subscribe((snapshot) =>
			lookupSnapshots.push(snapshot),
		);
		runtime.presenceSubs.add((snapshot) => presenceSnapshots.push(snapshot));

		runtime.start();
		const sourceStream = FakeEventSource.instances[0];
		sourceStream.emit("lookup-revision", JSON.stringify(SOURCE_MANIFEST));
		sourceStream.emit("presence", JSON.stringify(SOURCE_PRESENCE));
		sourceStream.emit("revoked", JSON.stringify({ reason: "access-revoked" }));

		expect(sourceStream.readyState).toBe(FakeEventSource.CLOSED);
		expect(lookupSnapshots).toEqual([SOURCE_MANIFEST, null]);
		expect(presenceSnapshots).toEqual([SOURCE_PRESENCE, []]);
		expect(sessionStore.getState()).toMatchObject({
			canEdit: false,
			accessPhase: "revoked",
		});
		expect(runtime.reconciler.getSnapshot().revoked).toBe(true);
		expect(FakeEventSource.instances).toHaveLength(1);
		runtime.suspend();
	});

	it("shows a distinct refresh-required state for the server upgrade terminal", () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const persistedDoc = toPersistableDoc(emptyDoc());
		const docStore = createBlueprintDocStore();
		docStore.getState().load(persistedDoc);
		docStore.getState().startTracking();
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 0, userId: "self" },
			() => {},
		);
		const snapshots: Array<LookupManifest | null> = [];
		runtime.lookupManifestBroker.subscribe((snapshot) =>
			snapshots.push(snapshot),
		);

		runtime.start();
		const sourceStream = FakeEventSource.instances[0];
		sourceStream.emit("lookup-revision", JSON.stringify(SOURCE_MANIFEST));
		sourceStream.emit(
			"revoked",
			JSON.stringify({ reason: "client-upgrade-required" }),
		);

		expect(sourceStream.readyState).toBe(FakeEventSource.CLOSED);
		expect(snapshots).toEqual([SOURCE_MANIFEST, null]);
		expect(sessionStore.getState()).toMatchObject({
			canEdit: false,
			accessPhase: "upgradeRequired",
		});
		expect(runtime.reconciler.getSnapshot().revoked).toBe(true);
		expect(FakeEventSource.instances).toHaveLength(1);
		runtime.suspend();
	});
});

describe("a bring-in's reload → who brought the changes in", () => {
	it("names the member once the reload lands, falls back where the roster lacks them, and says nothing for its own batch or another reload", async () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const docStore = createBlueprintDocStore();
		const persistedDoc = toPersistableDoc(emptyDoc());
		docStore.getState().load(persistedDoc);
		docStore.getState().startTracking();
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					projectId: "project-source",
					role: "editor",
					canEdit: true,
					blueprint: persistedDoc,
					baseSeq: 4,
					recordedHolds: [],
				}),
			),
		);
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 3, userId: "self" },
			() => {},
		);
		const titles = () =>
			toastStore.toasts.map((toast) => [toast.severity, toast.title]);
		/** Emit `frame` as a reload on the open stream, and wait for the
		 *  replacement stream the landed reload opens. */
		async function reloadWith(frame: unknown): Promise<void> {
			const open = FakeEventSource.instances.length;
			FakeEventSource.instances[open - 1].emit("reload", JSON.stringify(frame));
			expect(titles()).toEqual([]);
			await vi.waitFor(() =>
				expect(FakeEventSource.instances).toHaveLength(open + 1),
			);
		}

		toastStore.clear();
		try {
			runtime.start();
			FakeEventSource.instances[0].emit(
				"presence",
				JSON.stringify(SOURCE_PRESENCE),
			);
			await reloadWith({
				reason: "hq-changes",
				batchId: "peer-batch",
				actorId: "source-user",
			});
			expect(titles()).toEqual([
				["info", hqChangesBroughtInToast("Source collaborator")],
			]);

			toastStore.clear();
			await reloadWith({
				reason: "hq-changes",
				batchId: "absent-batch",
				actorId: "absent-user",
			});
			expect(titles()).toEqual([["info", hqChangesBroughtInToast(null)]]);

			toastStore.clear();
			runtime.registerOwnHqChangesBatch("own-batch");
			await reloadWith({
				reason: "hq-changes",
				batchId: "own-batch",
				actorId: "self",
			});
			expect(titles()).toEqual([]);

			await reloadWith({ reason: "app-changed" });
			expect(titles()).toEqual([]);
		} finally {
			runtime.suspend();
			toastStore.clear();
		}
	});
});

describe("app-status frame → buildUnfinished latch", () => {
	it("routes the server's lifecycle read into the latch and ignores garbage", () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const docStore = createBlueprintDocStore();
		docStore.getState().load(toPersistableDoc(emptyDoc()));
		docStore.getState().startTracking();
		/* A tab that opened a generating app: latch seeded true, and — the gap
		 * this frame closes — never attached to the run's chat stream, so no
		 * `data-done` will ever release it. */
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
			buildUnfinished: true,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 0, userId: "self" },
			() => {},
		);
		runtime.start();
		const stream = FakeEventSource.instances[0];

		/* Malformed / out-of-vocabulary frames must not move a pricing signal. */
		stream.emit("app-status", "not json");
		stream.emit("app-status", JSON.stringify({ status: "deleted" }));
		expect(sessionStore.getState().buildUnfinished).toBe(true);

		/* The teammate's build finished: only `complete` releases. */
		stream.emit("app-status", JSON.stringify({ status: "complete" }));
		expect(sessionStore.getState().buildUnfinished).toBe(false);

		/* The frames are seq-less, so the STORE enforces direction: `complete`
		 * is terminal in the app lifecycle, and an arming frame delivered
		 * after an observed completion is a stale read (a cadence tick that
		 * resolved just before the completing run committed), not fresh
		 * truth. It must not re-price a finished app's sends as builds. */
		stream.emit("app-status", JSON.stringify({ status: "generating" }));
		expect(sessionStore.getState().buildUnfinished).toBe(false);
		stream.emit("app-status", JSON.stringify({ status: "error" }));
		expect(sessionStore.getState().buildUnfinished).toBe(false);

		runtime.suspend();
	});

	it("arms the latch from a frame before any observed completion", () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const docStore = createBlueprintDocStore();
		docStore.getState().load(toPersistableDoc(emptyDoc()));
		docStore.getState().startTracking();
		/* An `error` app whose page seed read false (the arm this frame
		 * channel repairs at connect): no completion observed, so the frame
		 * arms normally. */
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
			buildUnfinished: false,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 0, userId: "self" },
			() => {},
		);
		runtime.start();
		const stream = FakeEventSource.instances[0];

		stream.emit("app-status", JSON.stringify({ status: "error" }));
		expect(sessionStore.getState().buildUnfinished).toBe(true);

		runtime.suspend();
	});
});

describe("preview-project-space frame → subscriber fan-out", () => {
	it("fans frames out, replays the latest to a late subscriber, and ignores garbage", () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const docStore = createBlueprintDocStore();
		docStore.getState().load(toPersistableDoc(emptyDoc()));
		docStore.getState().startTracking();
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 0, userId: "self" },
			() => {},
		);
		runtime.start();
		const stream = FakeEventSource.instances[0];

		const seen: Array<string | null> = [];
		runtime.subscribePreviewProjectSpace((space) => seen.push(space));

		/* Malformed frames must not move what an expression evaluates to:
		 * garbage, an empty-string space (the resolver never names one — an
		 * empty `commcare_project` is a value no worker can hold), and an
		 * unknown key all drop. */
		stream.emit("preview-project-space", "not json");
		stream.emit("preview-project-space", JSON.stringify({ projectSpace: "" }));
		stream.emit("preview-project-space", JSON.stringify({ other: "x" }));
		expect(seen).toEqual([]);

		stream.emit(
			"preview-project-space",
			JSON.stringify({ projectSpace: "acme" }),
		);
		expect(seen).toEqual(["acme"]);
		/* An observation walked the deployment back: `null` is a real answer
		 * (Preview names nothing), delivered like any other. */
		stream.emit(
			"preview-project-space",
			JSON.stringify({ projectSpace: null }),
		);
		expect(seen).toEqual(["acme", null]);

		/* A subscriber arriving after those frames still receives the retained
		 * answer immediately, so mount order can never lose the connect-time
		 * resolution — and an unsubscribed one hears nothing more. */
		const late: Array<string | null> = [];
		const unsubscribe = runtime.subscribePreviewProjectSpace((space) =>
			late.push(space),
		);
		expect(late).toEqual([null]);
		unsubscribe();
		stream.emit(
			"preview-project-space",
			JSON.stringify({ projectSpace: "beta" }),
		);
		expect(late).toEqual([null]);
		expect(seen).toEqual(["acme", null, "beta"]);

		runtime.suspend();
	});
});

describe("preview-target-facts frame → subscriber fan-out", () => {
	it("fans frames out, replays the latest to a late subscriber, and keeps the held value on garbage", () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const docStore = createBlueprintDocStore();
		docStore.getState().load(toPersistableDoc(emptyDoc()));
		docStore.getState().startTracking();
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 0, userId: "self" },
			() => {},
		);
		runtime.start();
		const stream = FakeEventSource.instances[0];

		const seen: unknown[] = [];
		runtime.subscribePreviewTargetFacts((facts) => seen.push(facts));
		const on = { fuzzyListSearch: true, markRequiredQuestions: true };

		stream.emit("preview-target-facts", "not json");
		stream.emit(
			"preview-target-facts",
			JSON.stringify({ facts: { fuzzyListSearch: true } }),
		);
		/* The project space's frame is another channel: it moves no facts. */
		stream.emit(
			"preview-project-space",
			JSON.stringify({ projectSpace: "acme" }),
		);
		expect(seen).toEqual([]);

		stream.emit("preview-target-facts", JSON.stringify({ facts: on }));
		stream.emit("preview-target-facts", "{");
		stream.emit("preview-target-facts", JSON.stringify({ facts: null }));
		expect(seen).toEqual([on, null]);

		const late: unknown[] = [];
		const unsubscribe = runtime.subscribePreviewTargetFacts((facts) =>
			late.push(facts),
		);
		expect(late).toEqual([null]);
		unsubscribe();
		stream.emit("preview-target-facts", JSON.stringify({ facts: on }));
		expect(late).toEqual([null]);
		expect(seen).toEqual([on, null, on]);

		runtime.suspend();
	});
});

describe("native fetch cancellation and resumable state", () => {
	it.each(["headers", "body"] as const)(
		"suspending during %s preserves edits through an interrupted read and viewer reauthorization",
		async (stage) => {
			const nativeFetch = globalThis.fetch;
			const requests: string[] = [];
			const signals: AbortSignal[] = [];
			const persistedDoc = toPersistableDoc(emptyDoc());
			await withSocketHttpPeer(
				"nova-runtime.invalid",
				(request, response) => {
					requests.push(`${request.method} ${request.url}`);
					if (requests.length === 1) {
						if (stage === "body") {
							response.writeHead(200, { "Content-Type": "application/json" });
							response.write('{"projectId":');
						}
						return;
					}
					response.writeHead(200, { "Content-Type": "application/json" });
					response.end(
						JSON.stringify({
							projectId: "project-source",
							role: "viewer",
							canEdit: false,
							blueprint: { ...persistedDoc, appName: "Peer" },
							baseSeq: 22,
							recordedHolds: [],
						}),
					);
				},
				async () => {
					let headersReceived = false;
					vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
						if (init?.signal) signals.push(init.signal);
						const response = await nativeFetch(
							new URL(input, "http://nova-runtime.invalid"),
							init,
						);
						headersReceived = true;
						return response;
					});
					vi.stubGlobal("EventSource", FakeEventSource);
					const docStore = createBlueprintDocStore();
					docStore.getState().load(persistedDoc);
					docStore.getState().startTracking();
					const sessionStore = createBuilderSessionStore({
						appId: "app-1",
						projectId: "project-source",
						role: "editor",
						canEdit: true,
					});
					const runtime = createReconcilerRuntime(
						docStore,
						sessionStore,
						{ appId: "app-1", baseSeq: 21, userId: "self" },
						() => {},
					);
					try {
						runtime.start();
						docStore
							.getState()
							.applyMany([{ kind: "setAppName", name: "My retained edit" }]);
						runtime.reconciler.onReloadEvent();
						await vi.waitFor(() =>
							expect(requests).toEqual(["GET /api/apps/app-1"]),
						);
						if (stage === "body")
							await vi.waitFor(() => expect(headersReceived).toBe(true));
						runtime.suspend();
						expect(signals).toHaveLength(1);
						expect(signals[0].aborted).toBe(true);
						// Exercise both orderings: React replay can restart before the
						// cancelled fetch rejects; a cached document resumes much later.
						if (stage === "headers") runtime.start();
						await vi.waitFor(() =>
							expect(runtime.reconciler.getSnapshot()).toMatchObject({
								reloadInFlight: false,
								reloadPending: true,
								baseSeq: 21,
							}),
						);
						expect(docStore.getState().doc.appName).toBe("My retained edit");
						expect(reportClientError).not.toHaveBeenCalled();
						expect(sessionStore.getState().canEdit).toBe(false);
						if (stage === "body") runtime.start();
						expect(FakeEventSource.instances).toHaveLength(1);
						await vi.waitFor(
							() =>
								expect(runtime.reconciler.getSnapshot()).toMatchObject({
									reloadInFlight: false,
									reloadPending: false,
									baseSeq: 22,
								}),
							{ timeout: 3000 },
						);
						await vi.waitFor(() =>
							expect(requests).toEqual([
								"GET /api/apps/app-1",
								"GET /api/apps/app-1",
							]),
						);
						expect(docStore.getState().doc.appName).toBe("My retained edit");
						expect(sessionStore.getState()).toMatchObject({
							role: "viewer",
							canEdit: false,
							accessPhase: "authorized",
						});
						expect(docStore.getState().peekCommandBatches()).toEqual([
							[{ kind: "setAppName", name: "My retained edit" }],
						]);
						expect(FakeEventSource.instances).toHaveLength(2);
						expect(FakeEventSource.instances[1].url).toBe(
							"/api/apps/app-1/stream?since=22",
						);
						expect(reportClientError).not.toHaveBeenCalled();
					} finally {
						runtime.suspend();
					}
				},
			);
		},
	);
});

describe("a save whose 200 is cut off before its body is read", () => {
	/* The server committed the batch and sent `200` headers; the connection
	 * then dies before the client reads the seq, over a real socket. A
	 * full-page departure does this: the browser dispatches `pagehide` and
	 * cancels the document's requests. */
	async function cutOffSave(departFirst: boolean) {
		const nativeFetch = globalThis.fetch;
		const puts: unknown[] = [];
		const cutOff: Array<() => void> = [];
		let headersReceived = 0;
		const persistedDoc = toPersistableDoc(emptyDoc());
		await withSocketHttpPeer(
			"nova-runtime.invalid",
			(request, response) => {
				response.writeHead(200, { "Content-Type": "application/json" });
				if (request.method === "GET") {
					response.end(
						JSON.stringify({
							projectId: "project-source",
							role: "editor",
							canEdit: true,
							blueprint: persistedDoc,
							baseSeq: 21,
							recordedHolds: [],
						}),
					);
					return;
				}
				// The fetch stub records each PUT before it reaches this peer.
				if (puts.length === 1) {
					response.write('{"ok":true,');
					cutOff.push(() => response.socket?.destroy());
					return;
				}
				response.end(JSON.stringify({ ok: true, seq: 22 }));
			},
			async () => {
				vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
					if (init?.method === "PUT") puts.push(JSON.parse(String(init.body)));
					const response = await nativeFetch(
						new URL(input, "http://nova-runtime.invalid"),
						init,
					);
					if (init?.method === "PUT") headersReceived += 1;
					return response;
				});
				vi.stubGlobal("EventSource", FakeEventSource);
				const docStore = createBlueprintDocStore();
				docStore.getState().load(persistedDoc);
				docStore.getState().startTracking();
				const sessionStore = createBuilderSessionStore({
					appId: "app-1",
					projectId: "project-source",
					role: "editor",
					canEdit: true,
				});
				const runtime = createReconcilerRuntime(
					docStore,
					sessionStore,
					{ appId: "app-1", baseSeq: 21, userId: "self" },
					() => {},
				);
				try {
					runtime.start();
					docStore
						.getState()
						.applyMany([{ kind: "setAppName", name: "Committed edit" }]);
					const signals: string[] = [];
					runtime.reconciler.dispatchHumanBatch((signal) =>
						signals.push(signal.kind),
					);
					await vi.waitFor(() => expect(headersReceived).toBe(1));
					expect(cutOff).toHaveLength(1);
					if (departFirst) runtime.pageHidden();
					cutOff[0]();
					await vi.waitFor(() =>
						expect(
							runtime.reconciler.getSnapshot().sentPending[0]?.putInFlight,
						).toBe(false),
					);
					const pending = runtime.reconciler.getSnapshot().sentPending;
					expect(pending).toHaveLength(1);
					expect(pending[0].ackedSeq).toBeUndefined();
					expect(docStore.getState().doc.appName).toBe("Committed edit");
					if (departFirst) {
						// Nothing failed that a person or an operator should hear about.
						expect(signals).toEqual(["saving"]);
						expect(reportClientError).not.toHaveBeenCalled();
						// A page restored from the back/forward cache re-sends the same
						// batch after its fresh snapshot, and the server's batch latch
						// answers with the seq it committed.
						runtime.pageShown();
						await vi.waitFor(
							() =>
								expect(
									runtime.reconciler.getSnapshot().sentPending[0]?.ackedSeq,
								).toBe(22),
							{ timeout: 3000 },
						);
						expect(puts).toHaveLength(2);
						expect(puts[1]).toEqual(puts[0]);
						expect(signals).toEqual(["saving", "saving", "saved"]);
						expect(reportClientError).not.toHaveBeenCalled();
					} else {
						// The save status says so at once; the outage report waits for
						// the recovery tick that proves the page stayed.
						expect(signals).toEqual(["saving", "error"]);
						expect(reportClientError).not.toHaveBeenCalled();
						await vi.waitFor(
							() => expect(reportClientError).toHaveBeenCalledTimes(1),
							{ timeout: 3000 },
						);
						// Named as a connection that dropped, not as a server that
						// answered without a seq, and grouped as that report always was:
						// no thrown value, so the fingerprint stays the stable category.
						expect(reportClientError).toHaveBeenCalledExactlyOnceWith(
							expect.objectContaining({
								message: "Reconciler autosave request failed",
								stack: expect.any(String),
								diagnostics: expect.objectContaining({
									operation: "autosave-put",
									failureKind: "network",
									reason: "HTTP 200 response whose body could not be read",
								}),
							}),
							undefined,
						);
						await vi.waitFor(() =>
							expect(
								runtime.reconciler.getSnapshot().sentPending[0]?.ackedSeq,
							).toBe(22),
						);
					}
				} finally {
					runtime.pageHidden();
				}
			},
		);
	}

	it("keeps it, reports nothing and re-sends it after the page's own departure", async () => {
		await cutOffSave(true);
	});

	it("keeps it and reports a read failure while the page is still open", async () => {
		await cutOffSave(false);
	});
});

describe("a save the transport cuts off is an outage only on a page that stays", () => {
	/** A response whose headers arrived and whose body fails as a cancelled
	 *  document request's body does. */
	function cutBody(status: number): Response {
		return new Response(
			new ReadableStream({
				pull(controller) {
					controller.error(new TypeError("network error"));
				},
			}),
			{ status, headers: { "Content-Type": "application/json" } },
		);
	}

	function savingRuntime() {
		vi.useFakeTimers();
		vi.stubGlobal("EventSource", FakeEventSource);
		const puts: PromiseWithResolvers<Response>[] = [];
		const gets: PromiseWithResolvers<Response>[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn((_input: string, init?: RequestInit) => {
				const pending = Promise.withResolvers<Response>();
				(init?.method === "PUT" ? puts : gets).push(pending);
				return pending.promise;
			}),
		);
		const persistedDoc = toPersistableDoc(emptyDoc());
		const docStore = createBlueprintDocStore();
		docStore.getState().load(persistedDoc);
		docStore.getState().startTracking();
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 21, userId: "self" },
			() => {},
		);
		runtime.start();
		docStore.getState().applyMany([{ kind: "setAppName", name: "Kept edit" }]);
		const signals: string[] = [];
		runtime.reconciler.dispatchHumanBatch((signal) =>
			signals.push(signal.kind),
		);
		expect(puts).toHaveLength(1);
		const snapshot = () =>
			Response.json({
				projectId: "project-source",
				role: "editor",
				canEdit: true,
				blueprint: persistedDoc,
				baseSeq: 21,
				recordedHolds: [],
			});
		const keptUnacknowledged = () => {
			const pending = runtime.reconciler.getSnapshot().sentPending;
			expect(pending).toHaveLength(1);
			expect(pending[0]).toMatchObject({ putInFlight: false });
			expect(pending[0].ackedSeq).toBeUndefined();
			expect(docStore.getState().doc.appName).toBe("Kept edit");
		};
		return {
			runtime,
			sessionStore,
			puts,
			gets,
			signals,
			snapshot,
			keptUnacknowledged,
		};
	}

	const outageReport = (reason: string) =>
		expect.objectContaining({
			message: "Reconciler autosave request failed",
			diagnostics: expect.objectContaining({
				operation: "autosave-put",
				failureKind: "network",
				reason,
			}),
		});

	it("keeps a request that fails before its headers while the page departs, and reports nothing", async () => {
		const h = savingRuntime();
		h.runtime.pageHidden();
		h.puts[0].reject(new TypeError("Failed to fetch"));
		await vi.advanceTimersByTimeAsync(60_000);
		h.keptUnacknowledged();
		expect(h.signals).toEqual(["saving"]);
		expect(h.puts).toHaveLength(1);
		expect(h.gets).toHaveLength(0);
		expect(reportClientError).not.toHaveBeenCalled();
	});

	it.each([200, 400, 409, 503])(
		"keeps a %s whose body the page's departure cuts off, and reports nothing",
		async (status) => {
			const h = savingRuntime();
			h.runtime.pageHidden();
			h.puts[0].resolve(cutBody(status));
			await vi.advanceTimersByTimeAsync(60_000);
			h.keptUnacknowledged();
			// Not a conflict, not a lost access, not an outage: no reload starts.
			expect(h.signals).toEqual(["saving"]);
			expect(h.gets).toHaveLength(0);
			expect(h.sessionStore.getState().accessPhase).toBe("authorized");
			expect(reportClientError).not.toHaveBeenCalled();
		},
	);

	it.each([400, 409])(
		"reports a %s whose body could not be read on a page that stays as a dropped connection",
		async (status) => {
			const h = savingRuntime();
			h.puts[0].resolve(cutBody(status));
			await vi.advanceTimersByTimeAsync(0);
			h.keptUnacknowledged();
			expect(h.signals).toEqual(["saving", "error"]);
			expect(h.gets).toHaveLength(0);
			expect(reportClientError).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1_000);
			// Grouped under the stable autosave network fingerprint: no thrown
			// value, the read error's stack kept in the report.
			expect(reportClientError).toHaveBeenCalledExactlyOnceWith(
				outageReport(`HTTP ${status} response whose body could not be read`),
				undefined,
			);
			expect(reportClientError.mock.calls[0][0].stack).toContain(
				"network error",
			);
			h.puts[1].resolve(Response.json({ ok: true, seq: 22 }));
			await vi.advanceTimersByTimeAsync(0);
		},
	);

	it("never reports a failure that arrives before the page departs", async () => {
		// A browser may cancel the document's requests before `pagehide`.
		const h = savingRuntime();
		h.puts[0].reject(new TypeError("Failed to fetch"));
		await vi.advanceTimersByTimeAsync(0);
		expect(h.signals).toEqual(["saving", "error"]);
		h.runtime.pageHidden();
		await vi.advanceTimersByTimeAsync(60_000);
		h.keptUnacknowledged();
		expect(h.puts).toHaveLength(1);
		expect(reportClientError).not.toHaveBeenCalled();
	});

	it("reports once when an unmounted builder's save then fails on the network", async () => {
		// An in-app exit unmounts the builder; the document stays.
		const h = savingRuntime();
		h.runtime.suspend();
		const failure = new TypeError("Failed to fetch");
		h.puts[0].reject(failure);
		await vi.advanceTimersByTimeAsync(0);
		h.keptUnacknowledged();
		expect(h.signals).toEqual(["saving", "error"]);
		expect(reportClientError).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(reportClientError).toHaveBeenCalledExactlyOnceWith(
			outageReport("Failed to fetch"),
			failure,
		);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(reportClientError).toHaveBeenCalledTimes(1);
		// An inactive runtime sends nothing more.
		expect(h.puts).toHaveLength(1);
	});

	it("reports once when an unmount cancels the tick a held report waited for", async () => {
		const h = savingRuntime();
		const failure = new TypeError("Failed to fetch");
		h.puts[0].reject(failure);
		await vi.advanceTimersByTimeAsync(0);
		h.runtime.suspend();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(reportClientError).toHaveBeenCalledExactlyOnceWith(
			outageReport("Failed to fetch"),
			failure,
		);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(reportClientError).toHaveBeenCalledTimes(1);
		expect(h.puts).toHaveLength(1);
	});

	it("reports a save that fails after the page is restored from the back/forward cache", async () => {
		const h = savingRuntime();
		h.runtime.pageHidden();
		h.runtime.pageShown();
		// The restore's authorization snapshot waits behind the PUT in flight.
		expect(h.gets).toHaveLength(0);
		const failure = new TypeError("Failed to fetch");
		h.puts[0].reject(failure);
		await vi.advanceTimersByTimeAsync(0);
		expect(h.signals).toEqual(["saving", "error"]);
		expect(h.gets).toHaveLength(1);
		h.gets[0].resolve(h.snapshot());
		await vi.advanceTimersByTimeAsync(0);
		expect(reportClientError).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(reportClientError).toHaveBeenCalledExactlyOnceWith(
			outageReport("Failed to fetch"),
			failure,
		);
		// The landed snapshot re-sent the same batch.
		expect(h.puts).toHaveLength(2);
		h.puts[1].resolve(Response.json({ ok: true, seq: 22 }));
		await vi.advanceTimersByTimeAsync(0);
		expect(h.runtime.reconciler.getSnapshot().sentPending[0]?.ackedSeq).toBe(
			22,
		);
		expect(reportClientError).toHaveBeenCalledTimes(1);
	});

	it("reports each failure of an outage once, at the tick that follows it", async () => {
		const h = savingRuntime();
		const first = new TypeError("Failed to fetch");
		h.puts[0].reject(first);
		await vi.advanceTimersByTimeAsync(999);
		expect(reportClientError).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(reportClientError).toHaveBeenCalledExactlyOnceWith(
			outageReport("Failed to fetch"),
			first,
		);
		// The tick re-sent the batch; its 200 arrives with a body that fails.
		expect(h.puts).toHaveLength(2);
		const unreadable = new TypeError("body stream failed");
		h.puts[1].resolve(
			new Response(
				new ReadableStream({
					pull(controller) {
						controller.error(unreadable);
					},
				}),
				{ status: 200 },
			),
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(reportClientError).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(reportClientError).toHaveBeenCalledTimes(2);
		// Grouped under the stable autosave network fingerprint, with the read
		// error's stack kept in the report.
		const [payload, thrown] = reportClientError.mock.calls[1];
		expect(payload).toEqual(
			outageReport("HTTP 200 response whose body could not be read"),
		);
		expect(payload.stack).toContain("body stream failed");
		expect(thrown).toBeUndefined();
		expect(h.puts).toHaveLength(3);
		h.puts[2].resolve(Response.json({ ok: true, seq: 22 }));
		await vi.advanceTimersByTimeAsync(0);
		expect(h.runtime.reconciler.getSnapshot().sentPending[0]?.ackedSeq).toBe(
			22,
		);
		expect(reportClientError).toHaveBeenCalledTimes(2);
	});
});

describe("HTTP outcomes cannot retire unrelated state", () => {
	it.each([-1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1, "23", null, undefined])(
		"keeps the admitted human batch when a 200 carries invalid seq %s",
		async (seq) => {
			vi.useFakeTimers();
			vi.stubGlobal("EventSource", FakeEventSource);
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => Response.json({ ok: true, seq })),
			);
			const docStore = createBlueprintDocStore();
			docStore.getState().load(toPersistableDoc(emptyDoc()));
			docStore.getState().startTracking();
			const sessionStore = createBuilderSessionStore({
				appId: "app-1",
				projectId: "project-source",
				role: "editor",
				canEdit: true,
			});
			const runtime = createReconcilerRuntime(
				docStore,
				sessionStore,
				{ appId: "app-1", baseSeq: 21, userId: "self" },
				() => {},
			);
			runtime.start();
			docStore
				.getState()
				.applyMany([{ kind: "setAppName", name: "Must survive" }]);
			const outcomes: string[] = [];
			runtime.reconciler.dispatchHumanBatch((signal) =>
				outcomes.push(signal.kind),
			);
			await vi.advanceTimersByTimeAsync(0);
			expect(outcomes).toEqual(["saving", "error"]);
			expect(docStore.getState().doc.appName).toBe("Must survive");
			expect(runtime.reconciler.getSnapshot().sentPending).toHaveLength(1);
			expect(
				runtime.reconciler.getSnapshot().sentPending[0].ackedSeq,
			).toBeUndefined();
		},
	);

	it("a retired presence refetch's 404 cannot restart recovery in the new Project", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("EventSource", FakeEventSource);
		const oldPresence = Promise.withResolvers<Response>();
		const persistedDoc = toPersistableDoc(emptyDoc());
		const fetcher = vi.fn((url: string) =>
			url.endsWith("/presence")
				? oldPresence.promise
				: Promise.resolve(
						Response.json({
							projectId: "project-destination",
							role: "editor",
							canEdit: true,
							blueprint: persistedDoc,
							baseSeq: 22,
							recordedHolds: [],
						}),
					),
		);
		vi.stubGlobal("fetch", fetcher);
		const docStore = createBlueprintDocStore();
		docStore.getState().load(persistedDoc);
		docStore.getState().startTracking();
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 21, userId: "self" },
			() => {},
		);
		runtime.start();
		FakeEventSource.instances[0].emit("presence", "invalid-json");
		runtime.reconciler.onReloadEvent();
		await vi.advanceTimersByTimeAsync(0);
		expect(sessionStore.getState()).toMatchObject({
			projectId: "project-destination",
			canEdit: true,
		});
		const destinationEpoch = sessionStore.getState().scopeEpoch;
		const destinationStream = FakeEventSource.instances[1];
		oldPresence.resolve(new Response(null, { status: 404 }));
		await vi.advanceTimersByTimeAsync(0);
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
			"/api/apps/app-1/presence",
			"/api/apps/app-1",
		]);
		expect(sessionStore.getState()).toMatchObject({
			projectId: "project-destination",
			scopeEpoch: destinationEpoch,
			canEdit: true,
		});
		expect(FakeEventSource.instances).toHaveLength(2);
		expect(destinationStream.readyState).toBe(1);
	});
});

it("reports an active request failure even when its exception is named AbortError", async () => {
	vi.useFakeTimers();
	vi.stubGlobal("EventSource", FakeEventSource);
	const failure = new DOMException(
		"Transport interrupted independently",
		"AbortError",
	);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => {
			throw failure;
		}),
	);
	const docStore = createBlueprintDocStore();
	docStore.getState().load(toPersistableDoc(emptyDoc()));
	const sessionStore = createBuilderSessionStore({
		appId: "app-1",
		projectId: "project-source",
		role: "editor",
		canEdit: true,
	});
	const runtime = createReconcilerRuntime(
		docStore,
		sessionStore,
		{ appId: "app-1", baseSeq: 21, userId: "self" },
		() => {},
	);
	runtime.start();
	runtime.reconciler.onReloadEvent();
	await vi.advanceTimersByTimeAsync(0);
	expect(runtime.reconciler.getSnapshot()).toMatchObject({
		reloadPending: true,
		reloadInFlight: false,
		baseSeq: 21,
	});
	// A transport failure is reported from the recovery tick that follows it.
	expect(reportClientError).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1_000);
	expect(reportClientError).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			message: "Reconciler reload request failed",
			diagnostics: expect.objectContaining({
				operation: "reload-get",
				failureKind: "network",
				baseSeq: 21,
			}),
		}),
		failure,
	);
	expect(runtime.reconciler.getSnapshot()).toMatchObject({
		reloadPending: true,
		reloadInFlight: false,
		baseSeq: 21,
	});
});

describe("placement conflicts and publish frames", () => {
	function editorRuntime(doc: BlueprintDoc = emptyDoc()) {
		const docStore = createBlueprintDocStore();
		docStore.getState().load(toPersistableDoc(doc));
		docStore.getState().startTracking();
		const sessionStore = createBuilderSessionStore({
			appId: "app-1",
			projectId: "project-source",
			role: "editor",
			canEdit: true,
		});
		const runtime = createReconcilerRuntime(
			docStore,
			sessionStore,
			{ appId: "app-1", baseSeq: 2, userId: "self" },
			() => {},
		);
		return { docStore, runtime };
	}

	/** A PUT answered with `putBody` as a 409, and every GET with the app
	 *  at seq 3. */
	function stubConflict(putBody: Record<string, unknown>): void {
		const persistedDoc = toPersistableDoc(emptyDoc());
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init?: RequestInit) =>
				init?.method === "PUT"
					? Response.json(putBody, { status: 409 })
					: Response.json({
							projectId: "project-source",
							role: "editor",
							canEdit: true,
							blueprint: persistedDoc,
							baseSeq: 3,
							recordedHolds: [],
						}),
			),
		);
	}

	it.each([
		{
			name: "maps a 409 with reason placement-recorded to the typed outcome",
			body: {
				error: "A publish recorded a change.",
				type: "commit_rejected",
				reason: "placement-recorded",
			},
			conflict: { kind: "conflict", cause: "placement-recorded" },
			replays: [[[{ kind: "setAppName", name: "Mine" }], []]],
		},
		{
			name: "maps a 409 without that reason to an ordinary conflict",
			body: { error: "Rejected.", type: "commit_rejected" },
			conflict: { kind: "conflict" },
			replays: [],
		},
	])("$name", async ({ body, conflict, replays }) => {
		vi.stubGlobal("EventSource", FakeEventSource);
		stubConflict(body);
		const { docStore, runtime } = editorRuntime();
		const handed: PlacementConflictReplay[] = [];
		const unregister = runtime.registerPlacementConflictHandler((replay) =>
			handed.push(replay),
		);
		runtime.start();
		docStore.getState().applyMany([{ kind: "setAppName", name: "Mine" }]);
		const signals: SaveSignal[] = [];
		runtime.reconciler.dispatchHumanBatch((signal) => signals.push(signal));

		await vi.waitFor(() =>
			expect(runtime.reconciler.getSnapshot()).toMatchObject({
				baseSeq: 3,
				reloadInFlight: false,
				reloadPending: false,
			}),
		);
		expect(signals.filter((signal) => signal.kind === "conflict")).toEqual([
			conflict,
		]);
		expect(runtime.reconciler.getSnapshot().sentPending).toHaveLength(0);
		expect(
			handed.map((replay) =>
				replay.map((batch) => batch.map((mutation) => ({ ...mutation }))),
			),
		).toEqual(replays);
		unregister();
		runtime.suspend();
	});

	it("a holdPlacements frame does not refetch case data", () => {
		vi.stubGlobal("EventSource", FakeEventSource);
		const doc = editDoc(emptyDoc(), (draft) => {
			draft.caseTypes = [{ name: "patient", properties: [] }];
		});
		const { runtime } = editorRuntime(doc);
		runtime.start();
		const stream = FakeEventSource.instances[0];

		stream.emit(
			"mutation",
			JSON.stringify({
				seq: 3,
				batchId: "peer-batch",
				actorId: "peer",
				kind: "autosave",
				mutations: [{ kind: "setAppName", name: "Peer" }],
			}),
			"3",
		);
		// The control: an ordinary structural frame refetches the app's types.
		expect(invalidateCaseData).toHaveBeenCalledWith("app-1", "patient");
		invalidateCaseData.mockClear();

		stream.emit(
			"mutation",
			JSON.stringify({
				seq: 4,
				batchId: "publish-4",
				actorId: "self",
				kind: "publish-placement",
				mutations: [
					{
						kind: "holdPlacements",
						holds: [
							{
								target: "own-close",
								formUuid: "01890f45-0000-7000-8000-0000000000a1",
								placement: { kind: "save-to-case", path: ["close_case"] },
							},
						],
					},
				],
			}),
			"4",
		);
		expect(runtime.reconciler.getSnapshot().baseSeq).toBe(4);
		expect(invalidateCaseData).not.toHaveBeenCalled();
		runtime.suspend();
	});
});
