/**
 * ChatContainer: owns all chat lifecycle state (useChat, Chat instance,
 * stream effects) so that chat message changes ONLY re-render this subtree,
 * never BuilderLayout or the preview/structure panels.
 *
 * This is the key architectural boundary: useChat produces React state
 * (messages, status) that changes on every streamed token. By isolating
 * useChat here instead of in BuilderLayout, those per-token re-renders
 * are scoped to ChatSidebar: the only component that needs messages.
 *
 * THREADS. A conversation is a durable thread (`threads` row, server-written
 * by the chat route). This component owns which thread is open:
 *
 *  - The page loads with the most recently active thread hydrated
 *    (`initialThread`): a refresh always lands back in the conversation the
 *    user was in, with its full transcript in `useChat`.
 *  - The Chat instance's id IS the thread id, and a thread that has a run in
 *    flight (`active_stream_id`) is resumed on mount via `resumeStream()`:
 *    the transport reconnects by thread id and replays the live stream, so a
 *    refresh mid-run looks like nothing happened.
 *  - A thread whose run DIED mid-flight (instance kill: the loader detected
 *    a dead live-stream marker and stamped `resume_interrupted`) is
 *    RE-DRIVEN on open: `regenerate()` re-runs the unanswered turn through
 *    the normal POST/claim/charge machinery, so from the user's side the
 *    response simply arrives. The stamp is LEVEL-TRIGGERED: the loaders
 *    never clear the marker, so the signal stands across loads until a
 *    re-drive's own run retires it (a re-drive that dies is detected again;
 *    one that loses the race bails clean and attaches to the winner).
 *  - Switching threads (or "New chat") swaps the Chat instance; sending in
 *    any thread just continues it: the full history rides every POST.
 */
"use client";
import { Chat, useChat } from "@ai-sdk/react";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { v4 as uuidv4 } from "uuid";
import { createStarterApp } from "@/app/(app)/build/actions";
import { BringInFlow } from "@/components/bring-in/BringInFlow";
import type { BringInSeed } from "@/components/bring-in/useBringIn";
import { triggerAssetExtraction } from "@/components/builder/media/mediaClient";
import { ChatSidebar } from "@/components/chat/ChatSidebar";
import {
	DesignProgressDetails,
	DesignProgressStatus,
} from "@/components/chat/DesignProgressPanel";
import { StartFromScratch } from "@/components/chat/StartFromScratch";
import { parseApiErrorMessage } from "@/lib/apiError";
import {
	type AttachmentRef,
	messageMetadataSchema,
	type NovaUIMessage,
} from "@/lib/chat/attachmentRefs";
import {
	type InputRound,
	inputRoundReconciliationSchema,
	inputRoundSchema,
} from "@/lib/chat/inputRound";
import {
	answeredInputRound,
	createInputRoundContinuation,
	type InputRoundContinuation,
} from "@/lib/chat/inputRoundContinuation";
import {
	InputRoundReconciliationError,
	NovaChatTransport,
} from "@/lib/chat/novaChatTransport";
import {
	removeRejectedSources,
	SourceAdmissionRejectionError,
} from "@/lib/chat/sourceAdmission";
import type { ReconcilerContextValue } from "@/lib/collab/context";
import { useReconcilerContext } from "@/lib/collab/context";
import { useProjectToast } from "@/lib/collab/useProjectToast";
import type { ThreadMeta } from "@/lib/db/types";
import {
	BlueprintDocContext,
	type BlueprintDocStore,
} from "@/lib/doc/provider";
import { isDocumentKind } from "@/lib/domain/multimedia";
import {
	type DesignSessionSeed,
	parseDesignSessionScope,
} from "@/lib/generation/designProgressWire";
import {
	applyStreamEvent,
	conversationEventError,
} from "@/lib/generation/streamDispatcher";
import { BRING_IN_ACTIONS } from "@/lib/publish/bringInCopy";
import {
	UNVERIFIED_LANDING_BODY,
	UNVERIFIED_LANDING_TITLE,
} from "@/lib/publish/hqReadingCopy";
import {
	bringInHref,
	bringInLocation,
	bringInNeedsPage,
} from "@/lib/routing/bringInLocation";
import {
	pushBuilderHistory,
	useBuilderSearchFrom,
} from "@/lib/routing/useClientPath";
import {
	createDesignProgressStore,
	type DesignProgressStoreApi,
	useDesignProgressView,
} from "@/lib/session/designProgressStore";
import {
	deriveChatAppReady,
	useAccessPhase,
	useAppId,
	useBuildUnfinished,
	useProjectCanEdit,
	useProjectScopeEpoch,
} from "@/lib/session/hooks";
import type { BuilderSessionStoreApi } from "@/lib/session/provider";
import { BuilderSessionContext } from "@/lib/session/provider";
import { markAppListStale } from "@/lib/ui/appListFreshness";
import type { ToastOptions, ToastSeverity } from "@/lib/ui/toastStore";
import { canonicalJsonText } from "@/lib/utils/canonicalJsonText";

type ProjectToastEmitter = (
	severity: ToastSeverity,
	title: string,
	message?: string,
	options?: ToastOptions,
) => string;

import {
	type AppMaterializationActivation,
	adoptTranscriptKeepingRicherLocal,
	authoritativeThreadActivationOptions,
	chatCallbackCanPublish,
	chatGenerationCanWrite,
	chatRequestIsRedrive,
	claimDesignAgentPath,
	designBuildCanResume,
	designProgressLocksInitialBuild,
	designProgressOwnsActivityStatus,
	designProgressTracksBuildFailure,
	designReviewCanContinue,
	designSessionScopeTracksProgress,
	expectedProjectIdForChatRequest,
	hydrateCreatedApp,
	type LoadedThreadDoc,
	mergeRetainedUserTextSuffix,
	parseAppMaterializationReceipt,
	rememberDesignBuildResumeEligibility,
	retireProjectAttachmentRefs,
	shouldAutoRedrive,
	threadActivationNeedsIncompleteSeed,
	threadResumeHealPath,
	threadResumeHealTarget,
	trailingTypedDesignWaitContinuation,
} from "./chatLifecycle";
import { PendingChatWork } from "./PendingChatWork";

/** The active thread as the Chat instance sees it: the id doubles as the
 *  transport's reconnect handle. */
interface ActiveThreadInit {
	threadId: string;
	messages: NovaUIMessage[];
}

const chatOwnerEpochs = new WeakMap<Chat<NovaUIMessage>, number>();
const chatInputRounds = new WeakMap<
	Chat<NovaUIMessage>,
	InputRoundContinuation
>();
const chatsNeedingReconciliation = new WeakSet<Chat<NovaUIMessage>>();

/** Digest-verify an admitted receipt in the background: SHA-256 over the
 * shared canonical JSON text, compared to the server's `snapshotDigest`. The
 * install itself is synchronous (later frames in the same stream must land
 * on the installed doc), so a mismatch — a should-never corruption signal —
 * surfaces as the reload toast rather than blocking activation. Skipped
 * where WebCrypto is unavailable. */
function verifyActivationDigest(
	activation: AppMaterializationActivation,
	projectToast: ProjectToastEmitter,
): void {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle) return;
	void subtle
		.digest(
			"SHA-256",
			new TextEncoder().encode(canonicalJsonText(activation.blueprint)),
		)
		.then((bytes) => {
			const hex = Array.from(new Uint8Array(bytes))
				.map((b) => b.toString(16).padStart(2, "0"))
				.join("");
			if (hex !== activation.snapshotDigest) {
				projectToast(
					"error",
					"Reload to finish opening this app",
					"The app Nova sent this tab didn't verify against its receipt. Reload to fetch it fresh.",
					{
						persistent: true,
						action: {
							label: "Reload page",
							onPress: () => window.location.reload(),
						},
					},
				);
			}
		})
		.catch(() => {});
}

/**
 * Land a validated creation receipt. A creation receipt reaches this tab three
 * ways: the design build's `data-app-materialized` frame, the blank-app
 * action's return value, and the answer of `POST /api/commcare/bring-in/create`
 * for an app brought in from CommCare HQ. All of them arrive here, so a new
 * app cannot land two different ways.
 *
 * The order is the contract. Identity and capability first, then the exact
 * sequence-1 blueprint under a remote-apply bracket (which is what keeps this
 * authoritative hydration out of undo and away from auto-save), then the URL
 * promotion from `/build/new`, and only then multiplayer, seeded at the same
 * cursor the document it just installed came from.
 *
 * The URL moves through `pushBuilderHistory`, the builder's own History-API
 * write path, NOT the Next router: a route change would swap
 * `BuilderProvider`'s `key={buildId}` and remount every store under it,
 * discarding the document this function just installed and severing a live run
 * to fetch state the client already holds.
 *
 * The last line is the app list. Installing in place means the history entry
 * behind this one is the list as it stood before the app existed, and
 * back/forward is served from the client Router Cache regardless of how fresh
 * the route itself is — so a user pressing Back would not see the app they just
 * made. `lib/ui/appListFreshness` records that; the list refreshes itself when
 * it is next shown, which is the one cure that touches neither the URL nor the
 * history stack.
 */
function installCreatedApp(
	activation: AppMaterializationActivation,
	docApi: BlueprintDocStore,
	sessionApi: BuilderSessionStoreApi,
	reconcilerCtx: ReconcilerContextValue | null,
): void {
	sessionApi.getState().activateCreatedApp(activation.appId, {
		projectId: activation.projectId,
		role: activation.role,
		canEdit: activation.canEdit,
	});
	const store = docApi.getState();
	store.beginRemoteApply();
	try {
		store.commitDoc(hydrateCreatedApp(activation));
	} finally {
		store.endRemoteApply();
	}
	pushBuilderHistory(`/build/${activation.appId}`, true);
	reconcilerCtx?.activate(activation.appId, activation.seq);
	markAppListStale();
}

/** Create a Chat instance with transport, data handling, and auto-resend config.
 *  Closures capture refs (not direct values) so they always read the latest
 *  store references: safe across re-renders within the same app session. */
function createChatInstance(
	init: ActiveThreadInit,
	initialInputRound: InputRound | null,
	legacyInputPause: boolean,
	activeChatRef: { current: Chat<NovaUIMessage> | null },
	ownerMountedRef: { current: boolean },
	docStoreRef: { current: BlueprintDocStore | null },
	sessionStoreRef: { current: BuilderSessionStoreApi | null },
	runIdRef: { current: string | undefined },
	holderNonceRef: { current: string | undefined },
	designSessionIdRef: { current: string | undefined },
	designProgressStore: DesignProgressStoreApi,
	reconcilerCtxRef: { current: ReconcilerContextValue | null },
	ownUserIdRef: { current: string | undefined },
	pendingAnswerAttachmentsRef: { current: AttachmentRef[] },
	threadHydrationStateRef: {
		current: "ready" | "pending" | "failed";
	},
	projectToast: ProjectToastEmitter,
	ownerScopeEpoch: number,
	onContextActivity: (active: boolean) => void,
	onInputRoundChange: () => void,
): Chat<NovaUIMessage> {
	// Staged answer files belong to this conversation alone.
	pendingAnswerAttachmentsRef.current = [];
	const continuation = createInputRoundContinuation(
		initialInputRound,
		legacyInputPause,
	);
	/* The per-send request fields (beyond `messages`). The blueprint is NEVER
	 * sent: the route loads the persisted doc server-side off the
	 * authorization read. We send only the `appId`.
	 *
	 * `appReady` here is ADVISORY: the route derives the authoritative
	 * build-vs-edit mode (charge, claim, resume, prompt) from the app row's
	 * own status and only compares this field against it for telemetry. It is
	 * still computed honestly, through the SAME `deriveChatAppReady` the cost
	 * chip renders (the session store's `buildUnfinished` latch is what keeps
	 * a mid-build send reading as build-mode after an askQuestions pause has
	 * cleared the events buffer), so a disagreement warn server-side means a
	 * real drift, not a known one. */
	const requestFields = () => {
		const doc = docStoreRef.current?.getState().doc;
		const session = sessionStoreRef.current;
		if (!session) return {};
		const sessionState = session.getState();
		const hasData = (doc?.moduleOrder.length ?? 0) > 0;
		return {
			threadId: init.threadId,
			runId: runIdRef.current,
			holderNonce: holderNonceRef.current,
			inputRoundId:
				continuation.round?.state === "pending"
					? continuation.round.id
					: undefined,
			appId: sessionState.appId,
			/* The thread's design lineage, when it has one: a build thread is
			 * session-targeted for its whole life, so the route needs the id on
			 * every send — the session resolves its own bound app. Learned from
			 * the thread's own row on activation or from the stream's
			 * `data-design-session` frame. */
			designSessionId: designSessionIdRef.current,
			expectedProjectId: expectedProjectIdForChatRequest(sessionState),
			appReady: deriveChatAppReady(sessionState, hasData),
		};
	};

	/* The filter's step count must be the Chat's LIVE state at each reconnect
	 * (a heal can re-activate with fresher hydration than `init.messages`),
	 * but the transport is constructed before the Chat exists, so it reads
	 * through this box, re-pointed at the instance below. */
	let hydratedMessages: () => readonly unknown[] = () => init.messages;
	const transport = new NovaChatTransport<NovaUIMessage>(
		{
			api: "/api/chat",
			maxConsecutiveErrors: 5,
			/* Unlike DefaultChatTransport there is no `body` option: the
			 * request is assembled here. The returned body REPLACES the default
			 * wholesale, so `messages` must be included explicitly, and so do
			 * the headers: the transport sends exactly what this returns, and a
			 * JSON POST without an explicit content-type goes out as
			 * `text/plain` (fetch's default for a string body). */
			prepareSendMessagesRequest: ({ api, messages, trigger, body }) => {
				if (
					!ownerMountedRef.current ||
					activeChatRef.current !== instance ||
					continuation.requiresReconciliation
				) {
					throw new Error("This conversation is no longer open.");
				}
				continuation.markSubmitted();
				return {
					api,
					headers: { "content-type": "application/json" },
					body: {
						messages,
						...requestFields(),
						/* `regenerate()` fires for an instance-death re-drive and omits
						 * the dead run's trailing assistant suffix. Its trigger carries the
						 * same wire flag for app and design-session threads. The route
						 * treats a re-drive's claim conflict as "someone else already
						 * re-drove this" and closes clean instead of queueing a
						 * duplicate run. */
						...(chatRequestIsRedrive(trigger, body) ? { redrive: true } : {}),
					},
				};
			},
		},
		() => hydratedMessages(),
	);

	const instance = new Chat<NovaUIMessage>({
		/* The thread id IS the chat id: the transport's cold reconnect
		 * (`resumeStream` → `reconnectToStream({chatId})`) hits
		 * `/api/chat/{chatId}/stream`, and the endpoint resolves a thread id
		 * to its live stream, so a page refresh resumes with zero extra
		 * wiring. */
		id: init.threadId,
		/* The hydrated transcript: history renders through the same
		 * ChatMessage path as live turns, and every send carries the whole
		 * conversation to the SA. */
		messages: init.messages,
		// Validates any message metadata the SDK parses on the client. Outbound
		// attachment metadata rides `sendMessage`; INBOUND, the server stamps
		// `{ model }` on every assistant message's start chunk, and that stamp is
		// load-bearing: it round-trips through this transcript back to the route,
		// where `sanitizeHistoricalReasoningParts` reads it to decide whether a
		// paused round's model-bound encrypted reasoning is still replayable.
		messageMetadataSchema,
		/* NovaChatTransport (WorkflowChatTransport under the hood) instead of
		 * DefaultChatTransport: when the POST's SSE ends WITHOUT a `finish`
		 * chunk: a network blip, a mid-run deploy hiccup, Cloud Run's
		 * 60-minute request cap: it reconnects to
		 * `/api/chat/{x-workflow-run-id}/stream?startIndex=<chunks received>`
		 * and resumes from the durable chunk log, instead of surfacing
		 * "Generation failed" while the run keeps going server-side. Only the
		 * transport is from the workflow package: the server side is Nova's
		 * own Postgres-backed endpoint, no workflow runtime involved.
		 *
		 * The Nova subclass covers barrier persistence's one wrinkle: a COLD
		 * resume (page refresh onto a live run) hydrated the completed steps
		 * from the thread row, so its full replay is windowed CLIENT-side
		 * against this Chat's own copy of the message the replay's `start`
		 * chunk names (`lib/chat/hydratedStepFilter`): no duplicated parts, no
		 * server-guessed boundary to race the hydration, and every transient
		 * `data-*` chunk (events, receipts) still replays. The send path's own
		 * broken-POST recovery is deliberately untouched: that client built
		 * its message from the wire and needs exact-index replay. */
		transport,
		sendAutomaticallyWhen: (args) => {
			if (!ownerMountedRef.current || activeChatRef.current !== instance)
				return false;
			/* Files staged with answers own the resume: `handleToolOutput`
			 * flushes them as the attachment-bearing user message the model
			 * needs, so the bare auto-resend must stand down or the turn would
			 * run without the files the answers reference. */
			if (pendingAnswerAttachmentsRef.current.length > 0) return false;
			const owner = sessionStoreRef.current?.getState();
			return (
				chatGenerationCanWrite(
					owner,
					ownerScopeEpoch,
					threadHydrationStateRef.current,
				) && continuation.claimAutomatic(args.messages)
			);
		},
		onData: (part) => {
			if (!ownerMountedRef.current || activeChatRef.current !== instance)
				return;
			const ownerSession = sessionStoreRef.current?.getState();
			/* A Chat transport can deliver a buffered chunk after its Project was
			 * reset. Its callbacks close over the generation that created it; never
			 * reinterpret source chunks under the destination session. */
			if (
				!chatCallbackCanPublish(
					ownerSession,
					ownerScopeEpoch,
					threadHydrationStateRef.current,
				)
			)
				return;
			const { type, data } = part as {
				type: string;
				data: Record<string, unknown>;
			};
			if (type === "data-input-round") {
				const parsed = inputRoundSchema.nullable().safeParse(data.round);
				if (parsed.success) {
					continuation.adopt(parsed.data);
					onInputRoundChange();
				}
				return;
			}
			if (type === "data-input-round-reconciliation") {
				const parsed = inputRoundReconciliationSchema.safeParse(data);
				if (parsed.success && parsed.data.threadId === init.threadId) {
					continuation.suspend();
					chatsNeedingReconciliation.add(instance);
					onInputRoundChange();
				}
				return;
			}
			if (type === "data-context-activity") {
				const phase = data.phase;
				if (phase === "start") onContextActivity(true);
				if (phase === "done") onContextActivity(false);
				return;
			}
			if (type === "data-conversation-event") {
				const error = conversationEventError(data);
				if (error?.fatal === true) {
					/* A design build's progress region has to say the run stopped:
					 * the transcript's error toast is the only other signal, and a
					 * stage line still reading "Building your app" over a dead run
					 * is the exact dishonesty §15.12 forbids. */
					const progress = designProgressStore.getState();
					if (
						designProgressTracksBuildFailure(
							progress,
							ownerSession?.buildUnfinished === true,
						)
					) {
						progress.markFailed(error.message, {
							recoverable: false,
						});
					}
				} else if (error !== null && !error.runContinues) {
					/* A RECOVERABLE error stops the run just as dead — the server
					 * settled and refunded; only a fresh send restarts it. Marking
					 * only fatal errors left the stage line spinning "Designing
					 * your app" over a toast that said retry (observed live). The
					 * unfinished build after materialization must halt too, including
					 * design/review work before a slice starts. An ordinary app-edit turn
					 * remains outside this progress region. */
					const progress = designProgressStore.getState();
					if (
						designProgressTracksBuildFailure(
							progress,
							ownerSession?.buildUnfinished === true,
						)
					) {
						progress.markFailed(error.message, {
							recoverable: true,
						});
					}
				}
			}
			if (type === "data-run-id") {
				runIdRef.current = data.runId as string;
				/* Set the reconciler's active run id BEFORE any frame can arrive,
				 * so a chat frame carrying this user's actorId + this runId is
				 * classified as a self-echo (and a runId-less peer-tab frame stays
				 * remote). */
				reconcilerCtxRef.current?.reconciler.setSelfActiveRunId(
					data.runId as string,
				);
				return;
			}
			if (type === "data-holder-nonce") {
				holderNonceRef.current = data.holderNonce as string;
				return;
			}
			if (type === "data-credit-refund") {
				/* Owner check: a shared thread's refresh-resume replays another
				 * member's run, refund chunk included: "you weren't charged" must
				 * only reach the actor who was. `userId` names the charged actor;
				 * a chunk without one (logged before the field existed) shows. */
				const refundedUser = data.userId as string | undefined;
				if (refundedUser && ownUserIdRef.current !== refundedUser) return;
				const amount = data.amount as number;
				// Reassurance, not an error: the failure itself is surfaced separately as
				// the generation-error toast (a data-conversation-event with an error
				// payload). Use "info" (neutral, auto-dismissing); the error toast is the
				// one that persists. The refund is server-authoritative and once-latched,
				// so this only fires once per failed run.
				projectToast(
					"info",
					"You weren't charged",
					`This run hit an error, so your ${amount} credits were refunded.`,
				);
				return;
			}

			const docApi = docStoreRef.current;
			const sessionApi = sessionStoreRef.current;
			if (!docApi || !sessionApi) return;

			/* The turn's design-session scope always refreshes durable thread
			 * lineage. It activates design progress only while the accepted build is
			 * unfinished: an ordinary edit of the materialized, completed app still
			 * names its originating design session, but that is routing context, not
			 * new design work. */
			if (type === "data-design-session") {
				const scope = parseDesignSessionScope(data);
				if (scope !== null) {
					designSessionIdRef.current = scope.designSessionId;
					if (
						designSessionScopeTracksProgress(
							scope,
							sessionApi.getState().buildUnfinished,
						)
					) {
						designProgressStore.getState().beginSession(scope);
					} else {
						designProgressStore.getState().reset();
					}
					if (scope.materializedAppId === null) {
						sessionApi.getState().markBuildUnfinished();
						if (window.location.pathname === "/build/new") {
							pushBuilderHistory(
								`/build/new?design=${encodeURIComponent(scope.designSessionId)}`,
								true,
							);
						}
					} else if (
						sessionStoreRef.current?.getState().appId !==
						scope.materializedAppId
					) {
						/* The session says genesis committed but this tab missed the
						 * activation receipt. Reload the authoritative app instead of
						 * leaving `/build/new` able to start a duplicate design. */
						window.location.replace(`/build/${scope.materializedAppId}`);
					}
				}
				return;
			}

			/* The durable progress projections (§15.4). Each is validated
			 * against this conversation's design session inside the store and
			 * dropped when it doesn't match, so an out-of-scope or
			 * unknown-version frame renders nothing rather than half a card. */
			if (designProgressStore.getState().applyProgressFrame(type, data)) {
				return;
			}
			/* The build finished: release the store's unfinished-build latch so
			 * `deriveChatAppReady` reads edit-mode from here on. Without the
			 * release, its `buildUnfinished && runCompletedAt === undefined`
			 * term re-arms once `acknowledgeCompletion` clears `runCompletedAt`
			 * (~3.5s after the celebration), and every later send would claim +
			 * charge as a BUILD. Falls through: the dispatcher consumes
			 * `data-done` too. */
			if (type === "data-done") {
				sessionApi.getState().markBuildFinished();
			}
			/* The doc-less sibling of `data-done`'s release: a purely
			 * conversational build turn still flips the app to `complete`
			 * server-side but has nothing to celebrate or reconcile, so the
			 * route emits this marker instead. Only the latch reacts; the
			 * dispatcher has no doc work to do for it. */
			if (type === "data-build-complete") {
				sessionApi.getState().markBuildFinished();
				return;
			}

			/* `data-app-materialized` is the one-shot authoritative birth
			 * handoff: the first meaningful workflow committed, and this frame
			 * carries identity, Project capability, the exact sequence-1
			 * blueprint, and its canonical digest together. A replay is
			 * idempotent, while a partial or cross-scope frame must not
			 * activate the dormant reconciler. */
			if (type === "data-app-materialized") {
				const activation = parseAppMaterializationReceipt(data);
				const current = sessionApi.getState();
				if (activation === null || current.projectId !== activation.projectId) {
					projectToast(
						"error",
						"Reload to finish opening this app",
						"Nova kept your work in this tab, but couldn't verify the new app's Project scope.",
						{
							persistent: true,
							action: {
								label: "Reload page",
								onPress: () => window.location.reload(),
							},
						},
					);
					return;
				}
				/* The strict receipt activates app scope. The root's ordinary
				 * committed progress frame arrives immediately before it; the
				 * store keeps a compatibility fold for older reconnect logs. */
				designProgressStore.getState().markMaterialized(activation.appId);
				if (current.appId === activation.appId) return; // replayed frame
				/* This tab now owns an UNFINISHED build. The RSC page only seeds
				 * the latch for tabs that LOADED a generating app; a `/build/new`
				 * tab must carry it from materialization or its later sends read
				 * as edit-mode the moment the phase derivation loses the run (an
				 * askQuestions pause clears the events buffer, and the committed
				 * modules make the doc read Ready). `data-done` above is the
				 * matching release. */
				sessionApi.getState().markBuildUnfinished();
				installCreatedApp(
					activation,
					docApi,
					sessionApi,
					reconcilerCtxRef.current,
				);
				verifyActivationDigest(activation, projectToast);
				return;
			}

			applyStreamEvent(
				type,
				data,
				docApi,
				sessionApi,
				reconcilerCtxRef.current?.reconciler ?? null,
				runIdRef.current,
				projectToast,
			);
		},
	});
	hydratedMessages = () => instance.messages;
	chatOwnerEpochs.set(instance, ownerScopeEpoch);
	chatInputRounds.set(instance, continuation);
	activeChatRef.current = instance;
	return instance;
}

// ── Component ────────────────────────────────────────────────────────────

interface ChatContainerProps {
	/** Whether the layout is in centered mode (Idle phase: chat is the main content). */
	centered: boolean;
	/** Whether the app was loaded from Postgres (not a new build).
	 *  Drives the empty-state prompt text. */
	isExistingApp: boolean;
	/** Thread-list projection, most recently active first: loaded by the RSC
	 *  page; refreshed client-side after each run. */
	threads?: ThreadMeta[];
	/** The most recently active thread, transcript included: what this
	 *  session opens into. Null/absent on a brand-new build. May carry the
	 *  loader's derived `resume_interrupted` stamp (an instance-killed run
	 *  detected on this load), which triggers the auto-re-drive. */
	initialThread?: LoadedThreadDoc | null;
	/** True when the page loaded an app whose BUILD is unfinished, a
	 *  `generating` app, or an interrupted build admitted for re-drive.
	 *  MOUNT-TIME only: it seeds the initial resume/re-drive capture below;
	 *  every later decision reads the session store's `buildUnfinished`
	 *  latch, which the page seeds with this same value
	 *  (`BuilderProvider.initialBuildUnfinished`) and which then tracks the
	 *  in-tab creation handoff and `data-done`. `thread_type` can't drive
	 *  either (it freezes at thread creation, so the app's first
	 *  conversation reads "build" forever). */
	appGenerating?: boolean;
	/** The signed-in user: a replayed run's credit-refund notice is shown
	 *  only to the actor who was actually charged. */
	currentUserId?: string;
	/** A cold load of an existing design session (`/build/new?design=<id>`).
	 *  The stage is the SERVER's derivation over the durable session plus its
	 *  orchestration head, so a resumed design says where it stopped instead
	 *  of showing nothing until the next turn streams a frame. The outline and
	 *  plan are not seeded: they exist only in the frames a run streams, and
	 *  inventing them would be the fake-progress §15.1 rules out. */
	initialDesignSession?: DesignSessionSeed | null;
	/** On a fresh `/build/new`: what the bring-in flow needs from the server,
	 *  the validated query of the first paint and the Projects the person may
	 *  add an app to. Absent everywhere else. */
	bringInSeed?: BringInSeed;
}

export function ChatContainer({
	centered,
	isExistingApp,
	threads,
	initialThread,
	appGenerating,
	currentUserId,
	initialDesignSession,
	bringInSeed,
}: ChatContainerProps) {
	const docStore = useContext(BlueprintDocContext);
	const sessionApi = useContext(BuilderSessionContext);
	const reconcilerCtx = useReconcilerContext();
	const projectToast = useProjectToast();
	const accessPhase = useAccessPhase();
	const appId = useAppId();
	const scopeEpoch = useProjectScopeEpoch();
	/* Viewers (view-only Project members) get a read-only conversation, the
	 * SA is the edit mechanism, so the composer hides. The write paths reject
	 * their edits server-side regardless. */
	const canEdit = useProjectCanEdit();
	const buildUnfinished = useBuildUnfinished();

	// ── Stable refs so Chat callbacks always read the latest stores ──────
	const docStoreRef = useRef(docStore);
	docStoreRef.current = docStore;
	const sessionStoreRef = useRef(sessionApi);
	sessionStoreRef.current = sessionApi;
	/* The reconciler context (reconciler + activation), read through a ref so
	 * the Chat callbacks always see the latest without recreating the Chat
	 * instance. */
	const reconcilerCtxRef = useRef(reconcilerCtx);
	reconcilerCtxRef.current = reconcilerCtx;
	const ownUserIdRef = useRef(currentUserId);
	ownUserIdRef.current = currentUserId;
	/** The LIVE unfinished-build signal, read at decision time. It lives in
	 *  the session store: seeded by the page's `initialBuildUnfinished`,
	 *  latched by a pre-app `data-design-session` frame, released by `data-done` /
	 *  `data-build-complete` or by a remote `app-status: complete` frame. A
	 *  component ref synced from the `appGenerating` prop cannot carry it:
	 *  the prop is frozen at page load (`/build/new` promotes via the History
	 *  API, no RSC re-render) and a per-render sync would clobber every
	 *  latch. */
	const liveBuildUnfinished = useCallback(
		() => sessionStoreRef.current?.getState().buildUnfinished ?? false,
		[],
	);
	const [, setInputRoundRevision] = useState(0);
	const refreshInputRound = useCallback(
		() => setInputRoundRevision((value) => value + 1),
		[],
	);
	const activeChatRef = useRef<Chat<NovaUIMessage> | null>(null);
	const runIdRef = useRef<string | undefined>(initialThread?.run_id);
	const holderNonceRef = useRef<string | undefined>(
		initialThread?.holder_nonce,
	);
	/** The active thread's design lineage: seeded from the loaded thread row,
	 *  re-stamped on every thread activation, and updated by the stream's
	 *  `data-design-session` frame. Undefined for app-born edit threads and
	 *  for a fresh `/build/new` conversation until its first turn's frame
	 *  arrives. A RESUMED design also seeds it from the page's own session, so
	 *  a send continues that design even if its transcript came back empty
	 *  rather than quietly starting a second one. */
	const designSessionIdRef = useRef<string | undefined>(
		initialThread?.design_session_id ??
			initialDesignSession?.designSessionId ??
			undefined,
	);
	/** This conversation's design-build progress: the stage, the reviewed
	 *  design outline, and which planned workflows have committed. One store
	 *  per mounted conversation, fed only by the durable frames the run
	 *  streams (plus the page-load seed below), reset on every thread swap. */
	const [designProgressStore] = useState(() => {
		const store = createDesignProgressStore();
		if (initialDesignSession)
			store.getState().seedSession(initialDesignSession);
		return store;
	});
	/** Thread switches intentionally reset the detailed progress projection.
	 * Keep only the bounded fact needed to restore an explicit Resume action
	 * when the user returns to a recoverably stopped accepted build. */
	const resumableDesignSessionIdsRef = useRef(
		new Set<string>(
			initialDesignSession?.stage === "incomplete"
				? [initialDesignSession.designSessionId]
				: [],
		),
	);
	const designProgress = useDesignProgressView(designProgressStore);
	const [contextCompacting, setContextCompacting] = useState(false);
	/** Whether the SSE transport was open on the previous render, used
	 *  to detect `ready`→`streaming` and `streaming`→`ready` transitions
	 *  for the `beginRun` / `endRun` handoff. Local to this component so
	 *  the session store never has to mirror the transport status as a
	 *  shadow field. Initial false matches the SDK's initial `status:
	 *  "ready"` so the very first render is a no-op. */
	const prevStreamOpenRef = useRef(false);
	const threadHydrationStateRef = useRef<"ready" | "pending" | "failed">(
		"ready",
	);

	// ── Threads ──────────────────────────────────────────────────────────

	/** The thread list: seeded by the RSC page, refreshed after each run. */
	const [threadMetas, setThreadMetas] = useState<ThreadMeta[]>(threads ?? []);
	/** The open thread's chat id awaiting a `resumeStream()`: set when a
	 *  hydrated thread has a run in flight, consumed once by the resume
	 *  effect below. */
	const pendingResumeRef = useRef<string | null>(
		initialThread?.active_stream_id ? initialThread.thread_id : null,
	);
	/** One-shot: the next `beginRun` belongs to a reconnected (live resume) or
	 *  RE-DRIVEN (instance death) BUILD run, so its build-vs-edit capture must
	 *  preserve "started as a build" even though canonical genesis means
	 *  committed modules are already in the loaded doc. Without the redrive
	 *  arm, a re-driven build would capture `runStartedWithData: true` off the
	 *  committed doc and render edit-mode chrome for the whole run. This
	 *  mount-time seed computes `(live || redrive) && unfinished-build` from
	 *  the page-frozen `appGenerating` prop, which equals the session store's
	 *  latch seed and is safe exactly here: no run can have moved the latch
	 *  before first render. Every later re-seed instead adopts
	 *  `opts.buildResume` inside `activateThread` (below), which callers
	 *  build via `authoritativeThreadActivationOptions` on the LIVE latch. */
	const pendingBuildResumeRef = useRef(
		(initialThread?.active_stream_id != null ||
			initialThread?.resume_interrupted === true) &&
			!!appGenerating,
	);
	/** Set to the resuming Chat's id when `resumeStream()` fires; consumed on
	 *  stream close to heal the refresh-races-finalize gap (see the status
	 *  effect below). */
	const resumeHealRef = useRef<string | null>(null);
	/** The open thread's chat id awaiting an instance-death RE-DRIVE, set
	 *  when a loader detected the thread's dead stream marker
	 *  (`resume_interrupted`) and the transcript's ask posture allows an
	 *  automatic re-run (`shouldAutoRedrive`), consumed once per activation
	 *  by the re-drive effect below. Mutually exclusive with a pending
	 *  resume (a dead marker's projection strips `active_stream_id`). */
	const pendingRedriveRef = useRef<string | null>(
		initialThread && shouldAutoRedrive(initialThread)
			? initialThread.thread_id
			: null,
	);
	/** One-shot per activation: healAfterResume may itself detect the dead
	 *  marker (its refetch runs after a resume/re-drive closed unanswered) and
	 *  trigger ONE more re-drive: this latch keeps a re-drive that keeps
	 *  failing pre-stream from ping-ponging with the heal into a retry loop.
	 *  The level-triggered server signal already retries on the NEXT load. */
	const healRedroveRef = useRef<string | null>(null);

	// ── From-scratch escape hatch (new builds only) ──────────────────────

	/* The two ways out of `/build/new` are mutually exclusive, and whichever
	 * the user picks first wins: latched synchronously, in the handler that
	 * starts it. Refs, not state: `StartFromScratch` stays clickable all the way
	 * through its collapse (deliberately: it must not flash disabled mid-fade),
	 * so a click landing in that window has to meet a latch that was already set
	 * when the message was sent, rather than wait on a re-render. */
	const [creatingStarterApp, setCreatingStarterApp] = useState(false);
	const agentEngagedRef = useRef(false);
	const creatingStarterAppRef = useRef(false);
	/** Set when a send failed before any app was minted: see the `chatError`
	 *  effect. Un-collapses the starter so the user isn't left with neither path. */
	const [sendFailedBeforeApp, setSendFailedBeforeApp] = useState(false);
	/** `createStarterApp` resolves against stores and a global toast that don't
	 *  unmount with us. Without this, abandoning a slow create (Back, or the
	 *  header logo) installs the new app into a screen the user has left, or
	 *  toasts a create failure onto a page that never had the button.
	 *  Re-armed in the effect body, not just the cleanup, so a StrictMode
	 *  mount→unmount→mount doesn't leave it stuck false. */
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	// ── Chat instance: recreated on session change or thread switch ──────

	/** The ONE thread-activation path: stamp the per-thread refs (run id for
	 *  free-continuation resumes, the pending resume + build-capture
	 *  one-shots) and build the Chat instance those refs feed. Every way a
	 *  conversation becomes active: mount, session change, thread switch,
	 *  New chat: goes through here so the refs can't drift out of step. */
	const activateThread = useCallback(
		(
			init: ActiveThreadInit,
			opts?: {
				runId?: string;
				holderNonce?: string;
				inputRound?: InputRound | null;
				legacyInputPause?: boolean;
				resume?: boolean;
				buildResume?: boolean;
				buildUnfinished?: boolean;
				redrive?: boolean;
				designSessionId?: string | null;
			},
		): Chat<NovaUIMessage> => {
			runIdRef.current = opts?.runId;
			holderNonceRef.current = opts?.holderNonce;
			designSessionIdRef.current = opts?.designSessionId ?? undefined;
			pendingResumeRef.current = opts?.resume ? init.threadId : null;
			pendingRedriveRef.current = opts?.redrive ? init.threadId : null;
			pendingBuildResumeRef.current = !!opts?.buildResume;
			/* A different conversation is a different design: its stage, outline,
			 * and slice progress belong to the run that streamed them. Re-open a
			 * known design scope immediately, before resume replay: a cold resume
			 * can start after the original `data-design-session` frame, and then
			 * later review/revision pulses would otherwise be dropped while the
			 * generic Builder status incorrectly kept saying "Building your app."
			 * A completed app keeps the id in `designSessionIdRef` for routing but
			 * does not reopen progress merely because its thread has lineage. */
			const priorProgress = designProgressStore.getState();
			rememberDesignBuildResumeEligibility(
				resumableDesignSessionIdsRef.current,
				priorProgress,
			);
			designProgressStore.getState().reset();
			if (opts?.designSessionId) {
				const materializedAppId =
					sessionStoreRef.current?.getState().appId ?? null;
				if (
					threadActivationNeedsIncompleteSeed({
						designSessionId: opts.designSessionId,
						buildUnfinished: opts.buildUnfinished === true,
						resume: opts.resume === true,
						redrive: opts.redrive === true,
						resumableDesignSessionIds: resumableDesignSessionIdsRef.current,
					})
				) {
					designProgressStore.getState().seedSession({
						designSessionId: opts.designSessionId,
						materializedAppId,
						stage: "incomplete",
						revision: 0,
					});
				} else if (
					designSessionScopeTracksProgress(
						{
							designSessionId: opts.designSessionId,
							materializedAppId,
						},
						opts.buildUnfinished === true,
					)
				) {
					designProgressStore.getState().beginSession({
						designSessionId: opts.designSessionId,
						materializedAppId,
					});
				}
			}
			return createChatInstance(
				init,
				opts?.inputRound ?? null,
				opts?.legacyInputPause === true,
				activeChatRef,
				mountedRef,
				docStoreRef,
				sessionStoreRef,
				runIdRef,
				holderNonceRef,
				designSessionIdRef,
				designProgressStore,
				reconcilerCtxRef,
				ownUserIdRef,
				pendingAnswerAttachmentsRef,
				threadHydrationStateRef,
				projectToast,
				scopeEpoch,
				setContextCompacting,
				refreshInputRound,
			);
		},
		[designProgressStore, projectToast, refreshInputRound, scopeEpoch],
	);

	/* The session store is recreated inside `BuilderSessionProvider` on every
	 * buildId change (the parent `BuilderProvider` keys on buildId, unmounting
	 * and remounting all children). Its reference is the canonical per-app
	 * identity. Clear stale local state from the previous app: run ID and
	 * the Chat instance. (The mount initializer reads the refs the component
	 * seeded above rather than restamping them.) */
	/* Attachments the user staged WHILE ANSWERING a question round. An answer
	 * itself rides the tool output (no user message), so its files buffer here
	 * — extraction keeps running server-side the whole time — and flush as one
	 * attachment-bearing user message the moment the round's last answer
	 * lands. That message is what both pipelines already understand (the SA
	 * resolves the extracts; a design session extends its source package), so
	 * the model reads the files exactly where the answers reference them. The
	 * chat-instance factory clears it: a new conversation must not inherit
	 * files staged against another one's round. */
	const pendingAnswerAttachmentsRef = useRef<AttachmentRef[]>([]);
	const prevSessionRef = useRef(sessionApi);
	const [chat, setChat] = useState(() =>
		createChatInstance(
			{
				threadId: initialThread?.thread_id ?? uuidv4(),
				messages: (initialThread?.messages ?? []) as NovaUIMessage[],
			},
			initialThread?.input_round ?? null,
			initialThread?.input_round == null && initialThread?.run_paused === true,
			activeChatRef,
			mountedRef,
			docStoreRef,
			sessionStoreRef,
			runIdRef,
			holderNonceRef,
			designSessionIdRef,
			designProgressStore,
			reconcilerCtxRef,
			ownUserIdRef,
			pendingAnswerAttachmentsRef,
			threadHydrationStateRef,
			projectToast,
			scopeEpoch,
			setContextCompacting,
			refreshInputRound,
		),
	);

	// The retained state value wins when StrictMode probes the initializer twice.
	activeChatRef.current = chat;

	if (sessionApi !== prevSessionRef.current) {
		prevSessionRef.current = sessionApi;
		setChat(activateThread({ threadId: uuidv4(), messages: [] }));
	}

	// ── Chat hook: the core reason this component exists ─────────────────
	// useChat produces React state (messages, status) that changes on every
	// streamed token. By calling it HERE instead of in BuilderLayout, those
	// per-token re-renders only affect ChatSidebar, not the entire app.
	const {
		messages,
		sendMessage,
		addToolOutput,
		setMessages,
		status,
		error: chatError,
		clearError,
		stop,
		resumeStream,
		regenerate,
	} = useChat({ chat });
	/* Context activity is a transient stream hint, not durable session state. A
	 * process loss can strand its closing hint, so every terminal transport state
	 * releases the override and reveals the ordinary derived status again. */
	useEffect(() => {
		if (status !== "submitted" && status !== "streaming") {
			setContextCompacting(false);
		}
	}, [status]);
	const stopRef = useRef(stop);
	stopRef.current = stop;
	const messagesRef = useRef(messages);
	messagesRef.current = messages;
	const designStreamOpenRef = useRef(false);

	const inputRound = chatInputRounds.get(chat)?.round ?? null;
	const continuationNeedsReload =
		chatInputRounds.get(chat)?.requiresReconciliation === true;
	const sourceRejection =
		status === "error" && chatError instanceof SourceAdmissionRejectionError
			? chatError
			: null;

	/* Only the server's committed input invitation parks the progress region.
	 * A question part can arrive before the persistence barrier completes. Retire the
	 * previous turn's progress only on the CLOSED -> OPEN transport edge. Calling
	 * `noteTurnOpened` after every streamed message update would erase the live
	 * review/revision/planning pulse between its two-second frames and make the
	 * status fall back to first-turn copy during long reasoning stretches. */
	useEffect(() => {
		const streamOpen = status === "submitted" || status === "streaming";
		const store = designProgressStore.getState();
		if (streamOpen && !designStreamOpenRef.current) store.noteTurnOpened();
		designStreamOpenRef.current = streamOpen;
		store.setAwaitingInput(
			!streamOpen &&
				inputRound?.state === "pending" &&
				(inputRound.kind === "questions" || inputRound.kind === "message"),
		);
	}, [designProgressStore, inputRound, status]);
	const chatRef = useRef(chat);
	chatRef.current = chat;
	const activeThreadReadsRef = useRef(new Set<AbortController>());
	const sourceRetryRef = useRef<AbortController | null>(null);
	const [preparingRejectedSources, setPreparingRejectedSources] =
		useState(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Each chat and Project epoch owns its preparation request lifetime.
	useEffect(() => {
		setPreparingRejectedSources(false);
		return () => {
			sourceRetryRef.current?.abort();
			sourceRetryRef.current = null;
		};
	}, [chat, scopeEpoch]);
	const pendingProjectThreadReloadRef = useRef<{
		epoch: number;
		threadId: string;
		retainedMessages: NovaUIMessage[];
	} | null>(null);
	const [threadScopeReloading, setThreadScopeReloading] = useState(false);
	const [threadScopeHydrationFailed, setThreadScopeHydrationFailed] =
		useState(false);
	useEffect(
		() => () => {
			for (const controller of activeThreadReadsRef.current) controller.abort();
			activeThreadReadsRef.current.clear();
		},
		[],
	);

	/* A same-app Project move keeps this component mounted. Retire attachment
	 * refs (ids + filenames + extracts) and every in-flight transcript read in
	 * the synchronous reset stack; app-owned text may remain as a masked bridge
	 * until the destination-authorized thread reload lands. */
	useEffect(() => {
		if (!reconcilerCtx) return;
		return reconcilerCtx.subscribeProjectScopeReset((nextEpoch) => {
			sourceRetryRef.current?.abort();
			sourceRetryRef.current = null;
			for (const controller of activeThreadReadsRef.current) controller.abort();
			activeThreadReadsRef.current.clear();
			const retired = retireProjectAttachmentRefs(messagesRef.current);
			void stopRef.current?.();
			if (prevStreamOpenRef.current) {
				/* `resetProjectScope` already removed the source event payload. Pair
				 * the transport's open run bracket before suppressing the later status
				 * edge, so destination edits do not remain undo-paused. */
				sessionStoreRef.current?.getState().endRun();
			}
			prevStreamOpenRef.current = false;
			pendingResumeRef.current = null;
			pendingRedriveRef.current = null;
			resumeHealRef.current = null;
			pendingProjectThreadReloadRef.current = {
				epoch: nextEpoch,
				threadId: chatRef.current.id,
				retainedMessages: retired,
			};
			threadHydrationStateRef.current = "pending";
			/* `useChat` owns both the rendered projection and Chat's retained send
			 * history. Flush the stripped projection before the reset returns so an
			 * exit frame cannot retain a source asset id or filename. */
			flushSync(() => {
				setMessages(retired);
				setPreparingRejectedSources(false);
				setThreadScopeHydrationFailed(false);
				setThreadScopeReloading(true);
			});
		});
	}, [reconcilerCtx, setMessages]);

	/* Once destination view authority is established, replace the masked bridge
	 * with the authoritative stored thread. S02c3 remaps any attachment ids in
	 * that server row as part of the Project move; this client never guesses. An
	 * optimistic trailing user-text suffix absent from that read is the sole
	 * exception: preserve its app-owned text without any source metadata. */
	useEffect(() => {
		const pending = pendingProjectThreadReloadRef.current;
		if (
			accessPhase !== "authorized" ||
			!pending ||
			pending.epoch !== scopeEpoch
		)
			return;
		const session = sessionStoreRef.current?.getState();
		if (
			session?.accessPhase !== "authorized" ||
			session.scopeEpoch !== pending.epoch
		)
			return;
		const appId = session.appId;
		if (!appId) {
			pendingProjectThreadReloadRef.current = null;
			setChat(
				activateThread({
					threadId: pending.threadId,
					messages: pending.retainedMessages,
				}),
			);
			setThreadScopeReloading(false);
			setThreadScopeHydrationFailed(false);
			threadHydrationStateRef.current = "ready";
			return;
		}
		/* Re-own the safe bridge before authorized controls can dispatch. Keep the
		 * composer/tool answers disabled until the authoritative fetch settles so
		 * it cannot overwrite a turn sent into this temporary instance. */
		setChat(
			activateThread({
				threadId: pending.threadId,
				messages: pending.retainedMessages,
			}),
		);
		const controller = new AbortController();
		activeThreadReadsRef.current.add(controller);
		const ownsRead = () => {
			const current = sessionStoreRef.current?.getState();
			return (
				!controller.signal.aborted &&
				current?.accessPhase === "authorized" &&
				current.scopeEpoch === pending.epoch &&
				current.appId === appId
			);
		};
		void fetch(
			`/api/apps/${appId}/threads/${encodeURIComponent(pending.threadId)}`,
			{ cache: "no-store", signal: controller.signal },
		)
			.then(async (res) => {
				if (!ownsRead()) return;
				if (res.status === 404) {
					pendingProjectThreadReloadRef.current = null;
					setChat(
						activateThread({
							threadId: pending.threadId,
							messages: pending.retainedMessages,
						}),
					);
					setThreadScopeReloading(false);
					setThreadScopeHydrationFailed(false);
					threadHydrationStateRef.current = "ready";
					return;
				}
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const { thread } = (await res.json()) as { thread: LoadedThreadDoc };
				if (!ownsRead()) return;
				pendingProjectThreadReloadRef.current = null;
				setChat(
					activateThread(
						{
							threadId: thread.thread_id,
							messages: mergeRetainedUserTextSuffix(
								thread.messages as NovaUIMessage[],
								pending.retainedMessages,
							),
						},
						authoritativeThreadActivationOptions(thread, liveBuildUnfinished()),
					),
				);
				setThreadScopeReloading(false);
				setThreadScopeHydrationFailed(false);
				threadHydrationStateRef.current = "ready";
			})
			.catch(() => {
				if (!ownsRead()) return;
				/* Do not leave the old-epoch Chat active behind an authorized UI when
				 * the destination read itself failed. Re-own the attachment-free bridge
				 * for rendering under this epoch while its callbacks remain blocked; a
				 * page reload (or a later Project-scope refresh) retries the authoritative
				 * transcript. */
				pendingProjectThreadReloadRef.current = null;
				setChat(
					activateThread({
						threadId: pending.threadId,
						messages: pending.retainedMessages,
					}),
				);
				/* A same-id bridge is safe to display, but never safe to submit: the
				 * server's equal-part-count merge can prefer this stripped message and
				 * permanently erase S02c3's remapped attachment metadata. Stay blocked
				 * until a full page reload can hydrate the authoritative transcript. */
				threadHydrationStateRef.current = "failed";
				setThreadScopeHydrationFailed(true);
				projectToast(
					"warning",
					"Reload to restore this conversation",
					"Nova couldn't verify this conversation's files, so sending stays paused to protect them.",
					{
						persistent: true,
						action: {
							label: "Reload page",
							onPress: () => window.location.reload(),
						},
					},
				);
			})
			.finally(() => activeThreadReadsRef.current.delete(controller));
		return () => {
			controller.abort();
			activeThreadReadsRef.current.delete(controller);
		};
	}, [
		accessPhase,
		scopeEpoch,
		activateThread,
		projectToast,
		liveBuildUnfinished,
	]);

	// ── Live-run resume ───────────────────────────────────────────────────
	/* A hydrated thread with a run in flight reconnects HERE: `resumeStream`
	 * asks the transport to `reconnectToStream({chatId})`: the thread id:
	 * and the endpoint replays the live stream from its first chunk, then
	 * tails it. From the user's side a refresh mid-run changes nothing: the
	 * response keeps streaming. A thread whose run finished between the page
	 * load and this effect answers a bare `finish` (a clean no-op). */
	useEffect(() => {
		if (pendingResumeRef.current !== chat.id) return;
		pendingResumeRef.current = null;
		resumeHealRef.current = chat.id;
		resumeStream();
	}, [chat, resumeStream]);

	/* The instance-death RE-DRIVE. A loader that healed this thread's dead
	 * stream marker proved a run claimed the turn and died mid-answer (a
	 * deploy kill, an OOM: the reaper already refunded it). Re-run the turn
	 * through the normal POST/claim/charge machinery so, from the user's
	 * side, the response simply arrives. `regenerate()` trims a trailing
	 * assistant message from the SENT history. Under barrier persistence
	 * that is the dead run's PARTIAL, which the re-drive's claim also removes
	 * from the stored record (a partial is never the turn's answer; the
	 * fresh run's response is). The shapes that must NOT be trimmed never
	 * arm this ref: `shouldAutoRedrive` excludes an answered ask round
	 * (whose trailing message holds the user's answers) and a genuinely
	 * paused one. The one-shot ref can't loop: a re-driven run that fails
	 * again finalizes cleanly, so no future load sees another heal. A design
	 * build uses the same regenerate path: the auto-redrive gate above
	 * has already excluded any message carrying answered design questions, so
	 * trimming the dead assistant suffix preserves all valid evidence while
	 * preventing failed output from becoming the next run's fold seed. The heal
	 * ref covers the lost-race close (another session's re-drive won the
	 * claim): this send bails clean, the refetch attaches to the winner. */
	useEffect(() => {
		if (pendingRedriveRef.current !== chat.id) return;
		pendingRedriveRef.current = null;
		resumeHealRef.current = chat.id;
		void regenerate();
	}, [chat, regenerate]);

	/* The post-resume heal: ONE authoritative refetch per activation, fired
	 * whenever a resume or re-drive closes. Under barrier persistence the
	 * transcript's shape can't decide whether healing is needed (every
	 * persisted part is in a closed state, so a dead run's partial answer is
	 * indistinguishable from a finished one by looking), so the close itself
	 * is the trigger and the refetched server stamps
	 * (`resume_interrupted` / `run_paused` / a live marker) drive what
	 * happens next. This is also the bound on a barrier write that lagged or
	 * failed behind the chunk log: the refetch adopts whatever the thread
	 * row now holds. */
	const healAfterResume = useCallback(
		async (authoritativeOnly = false) => {
			if (!mountedRef.current || activeChatRef.current !== chat) return;
			const start = sessionStoreRef.current?.getState();
			if (start?.accessPhase !== "authorized") return;
			const target = threadResumeHealTarget(
				start.appId,
				designSessionIdRef.current,
			);
			if (target === null) return;
			const readEpoch = start.scopeEpoch;
			const controller = new AbortController();
			activeThreadReadsRef.current.add(controller);
			const ownsRead = () => {
				const current = sessionStoreRef.current?.getState();
				return (
					!controller.signal.aborted &&
					mountedRef.current &&
					activeChatRef.current === chat &&
					current?.accessPhase === "authorized" &&
					current.scopeEpoch === readEpoch &&
					(target.kind === "app"
						? current.appId === target.id
						: current.appId === undefined &&
							designSessionIdRef.current === target.id)
				);
			};
			try {
				const res = await fetch(threadResumeHealPath(target, chat.id), {
					cache: "no-store",
					signal: controller.signal,
				});
				if (!res.ok || !ownsRead()) return;
				const { thread, materializedAppId } = (await res.json()) as {
					thread: LoadedThreadDoc;
					materializedAppId?: string | null;
				};
				if (!ownsRead()) return;
				/* A pre-app run may have materialized and finished between the RSC
				 * page read and this post-resume heal. The app page is now the only
				 * complete authority: it hydrates the canonical Blueprint as well as
				 * this session-targeted thread, so do not leave the user in an
				 * app-less shell with merely the recovered transcript. */
				if (target.kind === "design-session" && materializedAppId) {
					window.location.replace(`/build/${materializedAppId}`);
					return;
				}
				/* A LIVE marker here means another session's run owns this thread
				 * right now: the shape a lost re-drive race leaves behind (this
				 * send bailed clean while the winner streams). Attach to it: swap in
				 * the fetched transcript and resume the winner's stream by thread
				 * id, exactly as a page load over a live run would. Adoption keeps a
				 * richer LOCAL assistant copy here too: the stored row can lag an
				 * answer this client already rendered in full (a lost terminal
				 * write), and the winner's stream replays its own turn, never the
				 * older one's missing tail. */
				if (authoritativeOnly) {
					setChat(
						activateThread(
							{
								threadId: thread.thread_id,
								messages: thread.messages as NovaUIMessage[],
							},
							authoritativeThreadActivationOptions(
								thread,
								liveBuildUnfinished(),
								{ allowRedrive: false },
							),
						),
					);
					return;
				}
				if (thread.active_stream_id != null) {
					setChat(
						activateThread(
							{
								threadId: thread.thread_id,
								messages: adoptTranscriptKeepingRicherLocal(
									thread.messages as NovaUIMessage[],
									messagesRef.current,
								),
							},
							authoritativeThreadActivationOptions(
								thread,
								liveBuildUnfinished(),
							),
						),
					);
					return;
				}
				/* The refetch DETECTED a dead marker: the run this heal followed
				 * died without answering (the resume attached to a stream that was
				 * never finalized, or the re-drive itself was killed). Re-drive it
				 * exactly as openThread would: once per activation
				 * (`healRedroveRef`); if that re-drive dies too, the next page load
				 * sees the level-triggered signal and tries again. */
				if (
					thread.resume_interrupted === true &&
					healRedroveRef.current !== chat.id
				) {
					healRedroveRef.current = chat.id;
					setChat(
						activateThread(
							{
								threadId: thread.thread_id,
								messages: thread.messages as NovaUIMessage[],
							},
							authoritativeThreadActivationOptions(
								thread,
								liveBuildUnfinished(),
							),
						),
					);
					return;
				}
				/* Even a terminal/empty projection authoritatively clears run-holder
				 * capability. Keep a local optimistic transcript when the server has no
				 * messages, but re-own it through the same activation seam. With no
				 * live stream left to re-deliver anything, adoption must not
				 * DOWNGRADE the view: a shared assistant message keeps the richer
				 * local copy (`adoptTranscriptKeepingRicherLocal`) when the stored
				 * row lags what this client already rendered. */
				setChat(
					activateThread(
						{
							threadId: thread.thread_id,
							messages:
								thread.messages.length > 0
									? adoptTranscriptKeepingRicherLocal(
											thread.messages as NovaUIMessage[],
											messagesRef.current,
										)
									: messagesRef.current,
						},
						authoritativeThreadActivationOptions(
							thread,
							liveBuildUnfinished(),
							{
								allowRedrive: false,
							},
						),
					),
				);
			} catch {
				/* Best-effort: the conversation still works; the response shows on
				 * the next open. */
			} finally {
				activeThreadReadsRef.current.delete(controller);
			}
		},
		[chat, activateThread, liveBuildUnfinished],
	);

	// ── Thread switching ──────────────────────────────────────────────────

	const openThread = useCallback(
		async (threadId: string): Promise<boolean> => {
			if (threadHydrationStateRef.current !== "ready") return false;
			if (threadId === chat.id) return true;
			const start = sessionStoreRef.current?.getState();
			if (!start?.appId || start.accessPhase !== "authorized") return false;
			const appId = start.appId;
			const readEpoch = start.scopeEpoch;
			const controller = new AbortController();
			activeThreadReadsRef.current.add(controller);
			const ownsRead = () => {
				const current = sessionStoreRef.current?.getState();
				return (
					!controller.signal.aborted &&
					current?.accessPhase === "authorized" &&
					current.scopeEpoch === readEpoch &&
					current.appId === appId
				);
			};
			let thread: LoadedThreadDoc;
			try {
				const res = await fetch(
					`/api/apps/${appId}/threads/${encodeURIComponent(threadId)}`,
					{ cache: "no-store", signal: controller.signal },
				);
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				({ thread } = (await res.json()) as { thread: LoadedThreadDoc });
				if (!ownsRead()) return false;
			} catch {
				if (!ownsRead()) return false;
				projectToast(
					"error",
					"Couldn't open the conversation",
					"Check your connection and try again.",
				);
				return false;
			} finally {
				activeThreadReadsRef.current.delete(controller);
			}
			/* Abort the current thread's client-side stream read (the run, if
			 * any: continues server-side and stays resumable from its row). */
			stopRef.current?.();
			setChat(
				activateThread(
					{
						threadId: thread.thread_id,
						messages: thread.messages as NovaUIMessage[],
					},
					authoritativeThreadActivationOptions(
						thread,
						/* The live unfinished-build signal (not thread_type, which
						 * freezes at creation): an edit run resumed in the app's
						 * original build-typed thread must keep the edit-mode
						 * capture. */
						liveBuildUnfinished(),
					),
				),
			);
			return true;
		},
		[chat, activateThread, projectToast, liveBuildUnfinished],
	);

	const startNewChat = useCallback(() => {
		if (threadHydrationStateRef.current !== "ready") return;
		if (messages.length === 0) return; // already a fresh conversation
		stopRef.current?.();
		setChat(activateThread({ threadId: uuidv4(), messages: [] }));
	}, [messages.length, activateThread]);

	// ── Chat effects ─────────────────────────────────────────────────────

	/* Drive run boundaries from chat-transport status. `submitted` +
	 * `streaming` mean the SSE stream is open. On the first transition
	 * into either, `beginRun` clears the events buffer + runCompletedAt
	 * and pauses doc undo. On the transition back to `ready`, `endRun`
	 * clears the events buffer and resumes doc undo.
	 *
	 * Transition detection uses a local ref: the session store has no
	 * `agentActive` field to read from. The buffer is the "a run is in
	 * progress" signal (non-empty between beginRun and endRun); we just
	 * need to know WHEN to flip it, which is the status edge.
	 *
	 * `endRun` is a pure stream-close: whether the run was "completed"
	 * in the celebration sense is decided by the dispatcher's
	 * `data-done` handler via `markRunCompleted()`. So askQuestions
	 * runs, clarifying text, and edit-tool responses close silently
	 * without any animation. */
	// biome-ignore lint/correctness/useExhaustiveDependencies: scopeEpoch intentionally re-runs the owner gate at the synchronous Project boundary
	useEffect(() => {
		if (!sessionApi) return;
		if (
			!chatCallbackCanPublish(
				sessionApi.getState(),
				chatOwnerEpochs.get(chat) ?? -1,
				threadHydrationStateRef.current,
			)
		)
			return;
		const streamOpen = status === "submitted" || status === "streaming";
		const wasOpen = prevStreamOpenRef.current;
		prevStreamOpenRef.current = streamOpen;
		if (streamOpen && !wasOpen) {
			/* A reconnected BUILD run must not read the already-committed
			 * modules as pre-existing data: consume the one-shot override. */
			const startedWithData = pendingBuildResumeRef.current ? false : undefined;
			pendingBuildResumeRef.current = false;
			sessionApi
				.getState()
				.beginRun(
					startedWithData === undefined ? undefined : { startedWithData },
				);
		} else if (!streamOpen && wasOpen) {
			sessionApi.getState().endRun();
			/* The run is over: clear the reconciler's active run id. Every batch
			 * the run committed is registered (`batchId ∈ awaitingEcho` covers its
			 * late echoes), so the runId fallback is no longer needed, and leaving
			 * it set would misclassify a LATER same-user frame that carries the
			 * same run id (MCP's deriveRunId continues the app's stored run_id
			 * inside a sliding window) as a self-echo, skipping its apply/rebase. */
			reconcilerCtxRef.current?.reconciler.setSelfActiveRunId(undefined);
			// A fresh build mounts with undo paused (it generates first). When the
			// run ends the app is live/editable, so release the store's one-time
			// birth pause: this is what makes undo work after a build without a
			// page reload. Idempotent: a no-op once tracking is already live, so
			// calling it on every run-end is safe.
			docStoreRef.current?.getState().startTracking();
			/* A closed resume/re-drive always refetches the thread once: the
			 * transcript's shape can't say whether this close delivered
			 * everything (see `healAfterResume`), so the server's stamps
			 * decide. */
			if (resumeHealRef.current === chat.id) {
				resumeHealRef.current = null;
				void healAfterResume();
			}
		}
	}, [status, sessionApi, chat, healAfterResume, scopeEpoch]);

	useEffect(() => {
		if (status === "streaming" || status === "submitted") return;
		if (!chatsNeedingReconciliation.delete(chat)) return;
		void healAfterResume(true);
	}, [chat, status, healAfterResume]);

	/* Surface stream-level failures (network drops, spend cap, auth,
	 * server crashes) that never got a chance to produce a
	 * server-side conversation error event. Synthesize one client-side
	 * and push it onto the buffer: the lifecycle derivation then picks
	 * it up identically to a server-emitted error. Toast is fired here
	 * because the synthetic event doesn't flow through the dispatcher's
	 * conversation-event handler. */
	// biome-ignore lint/correctness/useExhaustiveDependencies: scopeEpoch intentionally re-runs the owner gate at the synchronous Project boundary
	useEffect(() => {
		if (!chatError || !sessionApi || activeChatRef.current !== chat) return;
		if (
			chatError instanceof InputRoundReconciliationError &&
			chatError.reconciliation.threadId === chat.id
		) {
			chatInputRounds.get(chat)?.suspend();
			refreshInputRound();
			void healAfterResume(true);
			return;
		}
		const message = parseApiErrorMessage(chatError.message);
		const session = sessionApi.getState();
		if (
			!chatCallbackCanPublish(
				session,
				chatOwnerEpochs.get(chat) ?? -1,
				threadHydrationStateRef.current,
			)
		)
			return;
		const runId = runIdRef.current ?? "client-error";
		if (chatError instanceof SourceAdmissionRejectionError) {
			if (!session.appId) {
				agentEngagedRef.current = false;
				setSendFailedBeforeApp(true);
			}
			const progress = designProgressStore.getState();
			if (designProgressTracksBuildFailure(progress, session.buildUnfinished))
				progress.markFailed(message, { recoverable: true });
			return;
		}
		session.pushEvent({
			kind: "conversation",
			runId,
			ts: Date.now(),
			/* Synthetic client-side events use `Number.MAX_SAFE_INTEGER`
			 * as a sentinel `seq` so they can't collide with server-
			 * issued seq numbers (which are monotonic from 0). This
			 * event is client-only and never persisted to the log; the
			 * sentinel makes "injected, not from the wire" obvious to
			 * any future log-ordering code. */
			seq: Number.MAX_SAFE_INTEGER,
			/* The chat route is the only surface that can produce this
			 * synthetic event (client-side network-failure fallback on a
			 * chat call), so `source: "chat"` is correct. Not persisted:
			 * the schema just requires the field be present. */
			source: "chat",
			payload: {
				type: "error",
				error: { type: "network", message, fatal: true },
			},
		});
		projectToast("error", "Generation failed", message);
		const progress = designProgressStore.getState();
		if (designProgressTracksBuildFailure(progress, session.buildUnfinished)) {
			progress.markFailed(message, {
				recoverable: false,
			});
		}

		/* A pre-stream rejection (out of credits, a build already running in
		 * another tab, a 5xx) fails before the route mints an app, leaving the
		 * user on `/build/new` with nothing. Re-arm the from-scratch path they were
		 * offered a moment ago: the send had latched it shut, and without this
		 * the only ways out are a reload or navigating away. A failure that got
		 * far enough to materialize an app already announced it via
		 * `data-app-materialized`, so `appId` is set and the escape hatch
		 * correctly stays closed. */
		if (!session.appId) {
			agentEngagedRef.current = false;
			setSendFailedBeforeApp(true);
		}
	}, [
		chat,
		chatError,
		healAfterResume,
		projectToast,
		refreshInputRound,
		scopeEpoch,
		sessionApi,
	]);

	/* Refresh the thread list after each run settles. The server is the
	 * writer (the route persists the turn at claim and the response at
	 * finalize), so a re-read is the one honest way to reflect it, it also
	 * picks up threads co-editors created since the page loaded. Best-effort:
	 * a failed read keeps the current list. */
	// biome-ignore lint/correctness/useExhaustiveDependencies: messages.length is a fire-time guard, not a trigger; sessionApi read at fire time
	useEffect(() => {
		if (status !== "ready" || messages.length === 0) return;
		const appId = sessionStoreRef.current?.getState().appId;
		if (!appId) return;
		const start = sessionStoreRef.current?.getState();
		if (start?.accessPhase !== "authorized") return;
		const readEpoch = start.scopeEpoch;
		const controller = new AbortController();
		activeThreadReadsRef.current.add(controller);
		const ownsRead = () => {
			const current = sessionStoreRef.current?.getState();
			return (
				!controller.signal.aborted &&
				current?.accessPhase === "authorized" &&
				current.scopeEpoch === readEpoch &&
				current.appId === appId
			);
		};
		fetch(`/api/apps/${appId}/threads`, {
			cache: "no-store",
			signal: controller.signal,
		})
			.then(async (res) => {
				if (!res.ok || !ownsRead()) return;
				const { threads: fresh } = (await res.json()) as {
					threads: ThreadMeta[];
				};
				if (ownsRead()) setThreadMetas(fresh);
			})
			.catch(() => {})
			.finally(() => activeThreadReadsRef.current.delete(controller));
		return () => {
			controller.abort();
			activeThreadReadsRef.current.delete(controller);
		};
	}, [status]);

	const handleAnswerAttachments = useCallback(
		(refs: AttachmentRef[]) => {
			if (activeChatRef.current !== chat) return;
			const round = chatInputRounds.get(chat)?.round;
			if (round?.state !== "pending" || round.kind !== "questions") return;
			const seen = new Set(
				pendingAnswerAttachmentsRef.current.map((ref) => ref.assetId),
			);
			pendingAnswerAttachmentsRef.current = [
				...pendingAnswerAttachmentsRef.current,
				...refs.filter((ref) => !seen.has(ref.assetId)),
			];
		},
		[chat],
	);

	const handleSend = useCallback(
		({
			text,
			attachments,
		}: {
			text: string;
			attachments?: AttachmentRef[];
		}) => {
			if (
				activeChatRef.current !== chat ||
				chatInputRounds.get(chat)?.requiresReconciliation ||
				chat.error instanceof SourceAdmissionRejectionError
			)
				return;
			const session = sessionStoreRef.current?.getState();
			if (
				!chatGenerationCanWrite(
					session,
					scopeEpoch,
					threadHydrationStateRef.current,
				)
			)
				return;
			if (!text.trim() && !attachments?.length) return;
			if (
				!claimDesignAgentPath({
					blankAppCreationInProgress: creatingStarterAppRef.current,
					agentEngaged: agentEngagedRef,
					clearSendFailure: () => setSendFailedBeforeApp(false),
				})
			) {
				return;
			}
			// Attachments ride as asset-id refs in message METADATA, not file parts.
			// The route's resolveAttachments expands each ref into the stored extract
			// (documents) or image bytes (vision) before the SA. A turn with no
			// attachments sends plain text, with no metadata, exactly as before.
			sendMessage({
				text,
				metadata: attachments?.length ? { attachments } : undefined,
			});
		},
		[chat, scopeEpoch, sendMessage],
	);

	const retrySourceSubmission = useCallback(
		async (withoutFiles: boolean) => {
			const ownsSubmission = () =>
				activeChatRef.current === chat &&
				chat.error === sourceRejection &&
				chatGenerationCanWrite(
					sessionStoreRef.current?.getState(),
					scopeEpoch,
					threadHydrationStateRef.current,
				);
			if (!sourceRejection || sourceRetryRef.current || !ownsSubmission())
				return;
			const controller = new AbortController();
			sourceRetryRef.current = controller;
			try {
				if (!withoutFiles) {
					setPreparingRejectedSources(true);
					const documents = new Set(
						chat.messages.flatMap((message) =>
							(message.metadata?.attachments ?? [])
								.filter(
									(ref) =>
										isDocumentKind(ref.kind) &&
										sourceRejection.rejection.references.some(
											(item) =>
												item.messageId === message.id &&
												item.assetId === ref.assetId,
										),
								)
								.map((ref) => ref.assetId),
						),
					);
					// Only this explicit recovery action prepares sources. The existing
					// endpoint reuses ready bytes and can regenerate a missing extract.
					for (const assetId of documents) {
						if (controller.signal.aborted || !ownsSubmission()) return;
						const extract = await triggerAssetExtraction(assetId, {
							signal: controller.signal,
						});
						if (extract.status !== "ready") break;
					}
				}
				if (controller.signal.aborted || !ownsSubmission()) return;
				if (
					!claimDesignAgentPath({
						blankAppCreationInProgress: creatingStarterAppRef.current,
						agentEngaged: agentEngagedRef,
						clearSendFailure: () => setSendFailedBeforeApp(false),
					})
				)
					return;
				if (withoutFiles)
					setMessages(
						removeRejectedSources(chat.messages, sourceRejection.rejection),
					);
				clearError();
				await sendMessage();
			} finally {
				if (sourceRetryRef.current === controller) {
					sourceRetryRef.current = null;
					setPreparingRejectedSources(false);
				}
			}
		},
		[chat, clearError, scopeEpoch, sendMessage, setMessages, sourceRejection],
	);

	const retryInputContinuation = useCallback(() => {
		const session = sessionStoreRef.current?.getState();
		if (
			status !== "error" ||
			activeChatRef.current !== chat ||
			chatInputRounds.get(chat)?.requiresReconciliation === true ||
			!(
				trailingTypedDesignWaitContinuation(
					messagesRef.current,
					chatInputRounds.get(chat)?.round,
				) ||
				answeredInputRound(
					messagesRef.current,
					chatInputRounds.get(chat)?.round ?? null,
				)
			) ||
			!chatGenerationCanWrite(
				session,
				scopeEpoch,
				threadHydrationStateRef.current,
			)
		) {
			projectToast(
				"error",
				"Couldn't retry the message",
				"Reload the page, then send your message again.",
			);
			return;
		}
		if (
			!claimDesignAgentPath({
				blankAppCreationInProgress: creatingStarterAppRef.current,
				agentEngaged: agentEngagedRef,
				clearSendFailure: () => setSendFailedBeforeApp(false),
			})
		) {
			return;
		}
		clearError();
		/* Resubmit the exact retained reply, whether its answers live in a tool
		 * part or an optimistic user message. The pending round remains attached. */
		void sendMessage(undefined);
	}, [chat, clearError, projectToast, scopeEpoch, sendMessage, status]);

	const continuePeerReview = useCallback(() => {
		const session = sessionStoreRef.current?.getState();
		if (
			activeChatRef.current !== chat ||
			chatInputRounds.get(chat)?.round?.state !== "pending" ||
			chatInputRounds.get(chat)?.round?.kind !== "review" ||
			!chatGenerationCanWrite(
				session,
				scopeEpoch,
				threadHydrationStateRef.current,
			) ||
			!designReviewCanContinue(designProgressStore.getState(), status)
		)
			return;
		clearError();
		void sendMessage({ text: "Please continue the unfinished peer review." });
	}, [chat, clearError, designProgressStore, scopeEpoch, sendMessage, status]);

	const resumeAcceptedBuild = useCallback(() => {
		const session = sessionStoreRef.current?.getState();
		if (
			!chatGenerationCanWrite(
				session,
				scopeEpoch,
				threadHydrationStateRef.current,
			) ||
			!designBuildCanResume(
				designProgressStore.getState(),
				isExistingApp && session?.buildUnfinished === true,
				status,
			)
		) {
			/* The card promised a resume; a guard that has since gone stale
			 * (hydration lost, scope changed, a run already claimed) must say
			 * so rather than swallow the click. */
			projectToast(
				"error",
				"Couldn't start the resume",
				"Reload the page, then use Resume build again.",
			);
			return;
		}
		clearError();
		/* No message is appended: the accepted revision/plan already carry all
		 * construction meaning. `redrive` asks the route to claim and resume that
		 * exact frozen attempt without turning recovery into a design instruction. */
		void sendMessage(undefined, { body: { redrive: true } });
	}, [
		clearError,
		designProgressStore,
		isExistingApp,
		projectToast,
		scopeEpoch,
		sendMessage,
		status,
	]);

	const handleToolOutput = useCallback(
		async (params: { tool: string; toolCallId: string; output: unknown }) => {
			if (activeChatRef.current !== chat) return;
			const session = sessionStoreRef.current?.getState();
			if (
				!chatGenerationCanWrite(
					session,
					scopeEpoch,
					threadHydrationStateRef.current,
				)
			)
				return;
			const continuation = chatInputRounds.get(chat);
			if (
				params.tool === "askQuestions" &&
				!continuation?.acceptsAnswer(params.toolCallId)
			)
				return;
			continuation?.retryAnswer(params.toolCallId);
			await addToolOutput(params);
			if (
				activeChatRef.current !== chat ||
				!chatGenerationCanWrite(
					sessionStoreRef.current?.getState(),
					scopeEpoch,
					threadHydrationStateRef.current,
				)
			)
				return;
			/* The round's last answer just landed. If files were staged with the
			 * answers, resume the turn OURSELVES with the attachment-bearing
			 * user message (the auto-resend stands down while the buffer is
			 * non-empty): the server resolves the refs into stored extracts —
			 * waiting on any still-running extraction — and a design session
			 * extends its source package from the same message. The text is the
			 * plain manifest of what the user did, nothing invented. */
			const buffered = pendingAnswerAttachmentsRef.current;
			if (
				params.tool === "askQuestions" &&
				buffered.length > 0 &&
				answeredInputRound(chat.messages, continuation?.round ?? null)
			) {
				pendingAnswerAttachmentsRef.current = [];
				const names = buffered.map((ref) => ref.filename).join(", ");
				sendMessage({
					text: `Attached: ${names}`,
					metadata: { attachments: buffered },
				});
			}
		},
		[addToolOutput, chat, scopeEpoch, sendMessage],
	);

	/**
	 * Lands one raw creation receipt.
	 * `landed`: installed in this tab. `leaving`: the tab is loading the app's
	 * own page. `unverified`: neither could be done here, and a toast says so.
	 *
	 * Same strict boundary the SA's creation frame passes through, for the same
	 * reason: identity, capability, blueprint, and cursor are one authority,
	 * and multiplayer must never be activated from a partial one. A tab's
	 * stores, its lookup manifest and its presence belong to its Project, so a
	 * receipt for another Project is never installed here: a blank app is
	 * created in the session's Project, so for it that is a fault; an app
	 * brought in may go to any Project the person chose, so for it the tab
	 * loads that app's own page, which takes the app's own Project.
	 */
	const landCreatedAppReceipt = useCallback(
		(
			raw: Record<string, unknown>,
			origin: "blank" | "brought-in",
		): "landed" | "leaving" | "unverified" => {
			const activation = parseAppMaterializationReceipt(raw);
			const docApi = docStoreRef.current;
			const sessionApi = sessionStoreRef.current;
			const current = sessionApi?.getState();
			const unverified = (): "unverified" => {
				if (origin === "blank") {
					projectToast(
						"error",
						"Reload to finish opening this app",
						"Nova created your app, but couldn't verify its Project scope in this tab. It's waiting in your app list.",
						{
							persistent: true,
							action: {
								label: "Reload page",
								onPress: () => window.location.reload(),
							},
						},
					);
				} else {
					projectToast(
						"error",
						UNVERIFIED_LANDING_TITLE,
						UNVERIFIED_LANDING_BODY,
						{
							persistent: true,
							action: {
								label: BRING_IN_ACTIONS.goToYourApps,
								onPress: () => window.location.assign("/"),
							},
						},
					);
				}
				return "unverified";
			};
			if (
				activation === null ||
				!docApi ||
				!sessionApi ||
				current === undefined ||
				current.scopeEpoch !== scopeEpoch
			)
				return unverified();
			if (origin === "blank" && current.projectId !== activation.projectId)
				return unverified();
			if (
				origin === "brought-in" &&
				bringInNeedsPage(activation, current.projectId)
			) {
				/* Load the app's own Project and placement records. A retry
				 * can reach an app someone has already edited. */
				window.location.assign(`/build/${activation.appId}`);
				return "leaving";
			}
			/* No navigation: this installs the app the client was just handed,
			 * in the tree that is already mounted. */
			installCreatedApp(
				activation,
				docApi,
				sessionApi,
				reconcilerCtxRef.current,
			);
			// A blank app and a same-Project bring-in stay in the new-app
			// provider. Neither has a chat run whose end would enable Undo.
			docApi.getState().startTracking();
			verifyActivationDigest(activation, projectToast);
			return "landed";
		},
		[projectToast, scopeEpoch],
	);

	const handleCreateStarterApp = useCallback(() => {
		if (agentEngagedRef.current || creatingStarterAppRef.current) return;
		const session = sessionStoreRef.current?.getState();
		if (
			session?.accessPhase !== "authorized" ||
			!session.canEdit ||
			!session.projectId ||
			session.scopeEpoch !== scopeEpoch
		)
			return;
		const expectedProjectId = session.projectId;
		creatingStarterAppRef.current = true;
		setCreatingStarterApp(true);
		createStarterApp(expectedProjectId).then(
			(result) => {
				/* The app was created either way; we just no longer own the screen. */
				if (!mountedRef.current) return;
				const release = () => {
					creatingStarterAppRef.current = false;
					setCreatingStarterApp(false);
				};
				if (!result.success) {
					release();
					projectToast("error", "Couldn't create the app", result.error);
					return;
				}
				/* The blueprint arriving is what carries the builder out of its
				 * centered new-build state, so release the latches only after it
				 * lands (or after the toast says it could not). */
				landCreatedAppReceipt(
					result.receipt as unknown as Record<string, unknown>,
					"blank",
				);
				release();
			},
			/* The action itself never rejects: it returns its failures. Landing
			 * here means the Server Action CALL didn't complete (offline, a deploy
			 * mid-flight), so there's nothing to unwrap, and, since the write may
			 * well have landed before the response was lost, no way to know whether
			 * an app exists. `createApp` takes no idempotency key, so a blind retry
			 * can mint a second one; say so rather than inviting it. */
			() => {
				if (!mountedRef.current) return;
				creatingStarterAppRef.current = false;
				setCreatingStarterApp(false);
				projectToast(
					"error",
					"Couldn't confirm the app was created",
					"Check your connection, then look in your app list before trying again. The app may already be there.",
				);
			},
		);
	}, [landCreatedAppReceipt, projectToast, scopeEpoch]);

	/* The second way out of `/build/new` without describing an app: the
	 * bring-in picker, a History-API push inside the mounted tree, so Back
	 * returns to the composer. Inert under the same two latches as a blank
	 * app. */
	const handleBringIn = useCallback(() => {
		if (agentEngagedRef.current || creatingStarterAppRef.current) return;
		pushBuilderHistory(bringInHref({ kind: "choose" }));
	}, []);

	/* The bring-in flow takes the card where the layout is centred, the build is
	 * no app yet, no message exists, and the address is the picker or an app.
	 * A design in progress in the tab never loses its conversation to a typed
	 * address. The tab's own role is no condition: an app is brought in to a
	 * Project the person chooses, which the seed's Projects decide. */
	const bringInSearch = useBuilderSearchFrom(bringInSeed?.initialSearch ?? "");
	const bringInShown =
		bringInSeed !== undefined &&
		centered &&
		!isExistingApp &&
		messages.length === 0 &&
		bringInLocation(bringInSearch).kind !== "none";

	// ── Derived values ───────────────────────────────────────────────────

	/* Viewers (view-only Project members) get a read-only conversation, the
	 * composer hides. */
	const readOnly = !canEdit;

	/* The SA is in play the moment a message exists: `useChat` appends the
	 * user's turn optimistically, so this flips on the same tick as the send.
	 * Staging or extracting a document does NOT flip it: extraction lives on
	 * the composer (`onReadingChange`), never on `messages`. A send that never
	 * reached a run gives the escape hatch back. */
	const agentEngaged = messages.length > 0 && !sendFailedBeforeApp;

	/* Only on a brand-new build, and only where the composer itself is offered:
	 * a surface that can't send can't create either. `/build/new` is seeded
	 * from the active Project's server-resolved role, so a viewer never sees this
	 * authoring action; the create route remains the enforcement authority. */
	const showFromScratch = centered && !isExistingApp && !readOnly;
	const designProgressOwnsStatus = designProgressOwnsActivityStatus(
		designProgress,
		status,
	);

	return (
		<ChatSidebar
			key="chat"
			centered={centered}
			startFromScratch={
				showFromScratch ? (
					<StartFromScratch
						agentEngaged={agentEngaged}
						creating={creatingStarterApp}
						onCreate={handleCreateStarterApp}
						onBringIn={handleBringIn}
					/>
				) : undefined
			}
			takeover={
				bringInShown && bringInSeed !== undefined ? (
					<BringInFlow
						seed={bringInSeed}
						landCreatedAppReceipt={landCreatedAppReceipt}
						projectToast={projectToast}
					/>
				) : undefined
			}
			composerBusy={
				creatingStarterApp ||
				threadScopeReloading ||
				continuationNeedsReload ||
				sourceRejection !== null
			}
			interactionBlocked={
				threadScopeReloading ||
				continuationNeedsReload ||
				sourceRejection !== null
			}
			interactionBlockedRecovery={
				continuationNeedsReload
					? {
							title: "Conversation updated",
							message:
								"This conversation has changed. Reload to open its latest state.",
							actionLabel: "Reload page",
							onAction: () => window.location.reload(),
						}
					: threadScopeHydrationFailed
						? {
								title: "Conversation paused",
								message:
									"Reload Nova to verify this conversation's files before sending.",
								actionLabel: "Reload page",
								onAction: () => window.location.reload(),
							}
						: sourceRejection && canEdit && !readOnly
							? {
									title: "Message not sent",
									message: sourceRejection.message,
									actionLabel: preparingRejectedSources
										? "Reading files"
										: "Read files and retry",
									actionDisabled: preparingRejectedSources,
									onAction: () => {
										void retrySourceSubmission(false);
									},
									secondaryAction: {
										label: "Send without files",
										onAction: () => {
											void retrySourceSubmission(true);
										},
									},
								}
							: status === "error" &&
									(trailingTypedDesignWaitContinuation(messages, inputRound) ||
										answeredInputRound(messages, inputRound))
								? {
										title: "Reply not sent",
										message: "Your reply is still here. Try sending it again.",
										actionLabel: "Try again",
										onAction: retryInputContinuation,
									}
								: canEdit &&
										!readOnly &&
										inputRound?.state === "pending" &&
										inputRound.kind === "review" &&
										designReviewCanContinue(
											designProgressStore.getState(),
											status,
										)
									? {
											title: "Review paused",
											message:
												"Your app and the review so far are saved. There is more to check before the app is ready.",
											actionLabel: "Continue",
											onAction: continuePeerReview,
										}
									: canEdit &&
											!readOnly &&
											designBuildCanResume(
												designProgressStore.getState(),
												isExistingApp && buildUnfinished,
												status,
											)
										? {
												title: "Build paused",
												message:
													"Resume the same accepted plan from its last durable workflow. No design or completed work will be changed.",
												actionLabel: "Resume build",
												onAction: resumeAcceptedBuild,
											}
										: undefined
			}
			pendingWorkRecovery={
				appId &&
				canEdit &&
				!readOnly &&
				!threadScopeReloading &&
				!buildUnfinished ? (
					<PendingChatWork
						key={`${appId}:${chat.id}:${scopeEpoch}`}
						appId={appId}
						threadId={chat.id}
						status={status}
						revisions={reconcilerCtx?.reconciler}
						onContinue={(text) => handleSend({ text })}
					/>
				) : undefined
			}
			messages={messages}
			status={status}
			onSend={handleSend}
			onAnswerAttachments={handleAnswerAttachments}
			addToolOutput={handleToolOutput}
			pendingQuestionToolCallIds={
				inputRound?.state === "pending" && inputRound.kind === "questions"
					? inputRound.toolCallIds
					: []
			}
			readOnly={readOnly}
			readOnlyNotice={
				!canEdit
					? isExistingApp
						? "You have view-only access to this app. Ask a Project admin for edit access to make changes."
						: "You have view-only access to this Project. Ask a Project admin for edit access to create an app."
					: undefined
			}
			threads={threadMetas}
			activeThreadId={chat.id}
			onSelectThread={openThread}
			onNewChat={startNewChat}
			designProgressDetails={
				designProgress.active ? (
					<DesignProgressDetails view={designProgress} />
				) : undefined
			}
			designProgressStatus={
				designProgressOwnsStatus ? (
					<DesignProgressStatus view={designProgress} />
				) : undefined
			}
			initialBuildLocked={designProgressLocksInitialBuild(
				designProgress,
				buildUnfinished,
			)}
			awaitingTypedInput={
				chatInputRounds.get(chat)?.awaitsTypedMessage === true ||
				(!isExistingApp &&
					designProgress.active &&
					(designProgress.stage === "incomplete" ||
						designProgress.stage === "failed"))
			}
			/* The design session owns the one activity row until the complete
			 * frame and transport close. Its details collapse after materialization,
			 * but its status remains the authoritative current slice/build phase. */
			activityStatusHidden={designProgressOwnsStatus}
			activityOverride={
				contextCompacting
					? {
							state: "progress",
							label: "Organizing what we’ve covered",
						}
					: null
			}
		/>
	);
}
