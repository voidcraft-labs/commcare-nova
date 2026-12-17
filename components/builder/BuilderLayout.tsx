/**
 * BuilderLayout: thin structural shell for the builder page.
 *
 * Owns only:
 * - Phase-dependent layout structure (centered chat vs sidebar mode)
 * - Keyboard shortcuts (delegated to engine methods)
 * - Flipbook scroll sync (DOM measurement coordination during mode switches)
 * - The scroll-to-field callback registration
 * - BuilderReferenceProvider wrapping (the URL-aware reference context):
 *   extracted into its own child so the `useLocation()` subscription for
 *   reference resolution doesn't cascade into layout re-renders on every
 *   `router.replace` for selection changes.
 *
 * All content, data subscriptions, and interactive behavior live in
 * self-sufficient child components:
 * - BuilderHeader: logo, Preview toggle (centered), undo/redo, save,
 *   export, account
 * - BuilderContentArea: sidebar wrappers, breadcrumb strip, preview, chat
 * - ChatContainer: useChat lifecycle, stream effects
 * - GenerationProgress: generation stage/error/status
 * - StructureSidebar: fully propless
 * - IdentityMoveDialog: the one dialog a change that moves where CommCare
 *   HQ keeps published answers waits in
 * - PlacementConflictReplayRegistration: hands the reconciler the handler
 *   that offers again the edits a publish's placements overtook
 * - BroughtInLandingToast: the one toast of an app brought in from CommCare
 *   HQ whose landing loaded this page
 *
 * BuilderLayout subscribes to one store field: `phase`. All other store
 * subscriptions live in the child components listed above. This means
 * BuilderLayout re-renders only on app lifecycle transitions, not on
 * messages, keystrokes, or clicks.
 */
"use client";
import {
	memo,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import {
	BROUGHT_IN_MARKER_KEY,
	type BringInSeed,
} from "@/components/bring-in/useBringIn";
import { BuilderAccessGate } from "@/components/builder/AccessStatus";
import { BuilderContentArea } from "@/components/builder/BuilderContentArea";
import { BuilderHeader } from "@/components/builder/BuilderHeader";
import { BuilderReferenceProvider } from "@/components/builder/BuilderReferenceProvider";
import { CommCareConnectionProvider } from "@/components/builder/CommCareConnectionContext";
import { CaseTargetDraftProvider } from "@/components/builder/case-operations/CaseTargetDraftContext";
import { useRegisterScrollCallback } from "@/components/builder/contexts/ScrollRegistryContext";
import { useRegisterPlacementConflictReplay } from "@/components/builder/placementConflictReplay";
import { IdentityMoveDialog } from "@/components/builder/shared/IdentityMoveDialog";
import { useBuilderShortcuts } from "@/components/builder/useBuilderShortcuts";
import { Spinner } from "@/components/shadcn/spinner";
import { useProjectToast } from "@/lib/collab/useProjectToast";
import type { CommCareSettingsPublic } from "@/lib/db/settings";
import type { ThreadDoc, ThreadMeta } from "@/lib/db/types";
import { useAppStructure } from "@/lib/doc/hooks/useAppStructure";
import { BlueprintDocContext } from "@/lib/doc/provider";
import type { DesignSessionSeed } from "@/lib/generation/designProgressWire";
import {
	BRING_IN_ACTIONS,
	BROUGHT_IN_TOAST_TITLE,
	broughtInToastBody,
} from "@/lib/publish/bringInCopy";
import { useNavigate } from "@/lib/routing/hooks";
import { pushBuilderHistory } from "@/lib/routing/useClientPath";
import { BuilderPhase } from "@/lib/session/builderTypes";
import { useAppId, useBuilderPhase } from "@/lib/session/hooks";
import { useBuilderSessionApi } from "@/lib/session/provider";
import { useKeyboardShortcuts } from "@/lib/ui/hooks/useKeyboardShortcuts";
import { toastStore } from "@/lib/ui/toastStore";
import type { SetPreviewing } from "./usePreviewModeTransition";

/** Extra space above the scroll target so the field isn't flush with the
 *  cursor mode overlay. Two values: a compact margin for plain selection,
 *  and an expanded margin when a TipTap inline editor is active. */
const SCROLL_MARGIN = 20;
const SCROLL_MARGIN_WITH_TOOLBAR = 60;

/** Keep the shortcut manager's reactive state at a leaf. Undo/redo,
 * preview, and access changes need fresh handlers, but none of them changes
 * the Builder's structural shell. */
const BuilderShortcutRegistration = memo(function BuilderShortcutRegistration({
	onSetPreviewing,
}: {
	onSetPreviewing: SetPreviewing;
}) {
	const shortcuts = useBuilderShortcuts(onSetPreviewing);
	useKeyboardShortcuts("builder-layout", shortcuts);
	return null;
});

interface BuilderLayoutProps {
	/** Thread-list projection: loaded by the RSC page, passed through to
	 *  ChatContainer. */
	threads?: ThreadMeta[];
	/** The most recently active thread, transcript included: the
	 *  conversation this session opens into. */
	initialThread?: ThreadDoc | null;
	/** True when the page loaded a `generating` app: a live-thread resume
	 *  reconnects to an initial BUILD run. */
	appGenerating?: boolean;
	/** The signed-in user, for owner-scoped chat notices. */
	currentUserId?: string;
	/** True when the app was loaded from Postgres (not a new build).
	 *  Drives the chat empty-state copy. */
	isExistingApp?: boolean;
	/** CommCare HQ settings read by the RSC page. Provided to the whole
	 *  builder tree as `CommCareConnectionContext`: PublishPanel (in the
	 *  header band) and App setup's Publishing section both read it. */
	commcareSettings?: CommCareSettingsPublic;
	/** A resumed pre-app design (`/build/new?design=<id>`): its id and the
	 *  stage the server derived from the durable orchestration, so the
	 *  conversation opens saying where the design actually stopped. */
	initialDesignSession?: DesignSessionSeed | null;
	/** On a fresh `/build/new`: the bring-in flow's first-paint query and the
	 *  Projects the person may add an app to, passed down to the conversation. */
	bringInSeed?: BringInSeed;
}

export const BuilderLayout = memo(function BuilderLayout({
	threads,
	initialThread,
	appGenerating,
	currentUserId,
	isExistingApp,
	commcareSettings,
	initialDesignSession,
	bringInSeed,
}: BuilderLayoutProps) {
	const docStore = useContext(BlueprintDocContext);
	const phase = useBuilderPhase();
	const sessionStore = useBuilderSessionApi();

	// ── Flipbook scroll sync ──────────────────────────────────────────────
	// Toggling preview preserves scroll position so the same field stays
	// at the same pixel offset. This is the one piece of cross-component
	// coordination that BuilderLayout still owns because it needs to measure
	// the DOM before the mode switch and correct scroll during the sidebar
	// width animation that follows.

	const pendingScrollAnchorRef = useRef<{
		fieldUuid: string;
		offsetTop: number;
	} | null>(null);

	const [scrollAnchor, setScrollAnchor] = useState<{
		fieldUuid: string;
		offsetTop: number;
		allUuids: string[];
	} | null>(null);

	/** Capture scroll anchor before the preview toggle, then delegate
	 *  the actual flip to the session store's atomic setPreviewing.
	 *
	 *  This DOM-nudge restore corrects the LIVE canvas (the outer
	 *  `PreviewShell` scroller, which `document.querySelector` returns and
	 *  whose fields are all in the DOM). The EDIT canvas is a virtualized
	 *  list with its own inner scroller and off-screen rows, so it can't be
	 *  restored this way: it remembers its own scroll position per form and
	 *  re-applies it via the virtualizer's `initialOffset` on mount (see
	 *  `VirtualFormList`). */
	const handleSetPreviewing = useCallback<SetPreviewing>(
		(on, at) => {
			/* Early exit on same-value: avoids DOM measurement + scroll anchor
			 * thrash on a redundant toggle. The session store also guards
			 * against same-value no-ops internally, but by that point we've
			 * already run querySelectorAll + getBoundingClientRect +
			 * setScrollAnchor, which triggers a re-render and a
			 * useLayoutEffect that mutates scrollTop. */
			if (on === sessionStore.getState().previewing) return;

			const scrollContainer = document.querySelector(
				"[data-preview-scroll-container]",
			) as HTMLElement | null;
			if (scrollContainer) {
				const containerRect = scrollContainer.getBoundingClientRect();
				const fieldEls = Array.from(
					scrollContainer.querySelectorAll("[data-field-uuid]"),
				);
				for (let i = 0; i < fieldEls.length; i++) {
					const rect = fieldEls[i].getBoundingClientRect();
					if (rect.bottom > containerRect.top) {
						setScrollAnchor({
							fieldUuid: fieldEls[i].getAttribute("data-field-uuid") ?? "",
							offsetTop: rect.top - containerRect.top,
							allUuids: fieldEls.map(
								(el) => el.getAttribute("data-field-uuid") ?? "",
							),
						});
						break;
					}
				}
			}

			sessionStore.getState().setPreviewing(on, at);
		},
		[sessionStore],
	);

	/* Restore scroll position after mode switch. */
	useLayoutEffect(() => {
		if (!scrollAnchor) return;
		setScrollAnchor(null);

		const scrollContainer = document.querySelector(
			"[data-preview-scroll-container]",
		) as HTMLElement | null;
		if (!scrollContainer) return;

		let targetEl = scrollContainer.querySelector(
			`[data-field-uuid="${scrollAnchor.fieldUuid}"]`,
		) as HTMLElement | null;

		if (!targetEl) {
			/* Anchor hidden in new mode: bidirectional search for nearest visible. */
			const anchorIdx = scrollAnchor.allUuids.indexOf(scrollAnchor.fieldUuid);
			for (let dist = 1; dist < scrollAnchor.allUuids.length; dist++) {
				const backIdx = anchorIdx - dist;
				if (backIdx >= 0) {
					targetEl = scrollContainer.querySelector(
						`[data-field-uuid="${scrollAnchor.allUuids[backIdx]}"]`,
					) as HTMLElement | null;
					if (targetEl) break;
				}
				const fwdIdx = anchorIdx + dist;
				if (fwdIdx < scrollAnchor.allUuids.length) {
					targetEl = scrollContainer.querySelector(
						`[data-field-uuid="${scrollAnchor.allUuids[fwdIdx]}"]`,
					) as HTMLElement | null;
					if (targetEl) break;
				}
			}
		}

		if (targetEl) {
			const containerRect = scrollContainer.getBoundingClientRect();
			const currentOffset =
				targetEl.getBoundingClientRect().top - containerRect.top;
			scrollContainer.scrollTop += currentOffset - scrollAnchor.offsetTop;

			pendingScrollAnchorRef.current = {
				fieldUuid:
					targetEl.getAttribute("data-field-uuid") ?? scrollAnchor.fieldUuid,
				offsetTop: scrollAnchor.offsetTop,
			};
			setTimeout(() => {
				pendingScrollAnchorRef.current = null;
			}, 250);
		}
	}, [scrollAnchor]);

	/* ResizeObserver correction during sidebar width animation. `phase` is
	 * included as a dep to re-attach when the scroll container mounts (it
	 * doesn't exist during Idle/Generating phases). isReady is derived
	 * directly from phase; hasModules is read imperatively since the effect
	 * re-runs on phase change anyway. */
	useEffect(() => {
		const isReady =
			phase === BuilderPhase.Ready || phase === BuilderPhase.Completed;
		/* `hasModules` comes from the doc store: it owns blueprint entity data.
		 * Reading imperatively (no subscription) since we only branch on the
		 * condition at effect time; the effect re-runs on phase change. */
		const hasModules = (docStore?.getState().doc.moduleOrder.length ?? 0) > 0;
		if (!isReady || !hasModules) return;

		const scrollContainer = document.querySelector(
			"[data-preview-scroll-container]",
		) as HTMLElement | null;
		if (!scrollContainer) return;

		const observer = new ResizeObserver(() => {
			const anchor = pendingScrollAnchorRef.current;
			if (!anchor) return;

			const el = scrollContainer.querySelector(
				`[data-field-uuid="${anchor.fieldUuid}"]`,
			) as HTMLElement | null;
			if (!el) return;

			const containerRect = scrollContainer.getBoundingClientRect();
			const currentOffset = el.getBoundingClientRect().top - containerRect.top;
			scrollContainer.scrollTop += currentOffset - anchor.offsetTop;
		});

		observer.observe(scrollContainer);
		return () => observer.disconnect();
	}, [docStore, phase]);

	// ── Scroll-to-field callback ─────────────────────────────────────

	const scrollAnimationRef = useRef<number | null>(null);
	const scrollToField = useCallback(
		(
			fieldUuid: string,
			overrideTarget?: HTMLElement,
			behavior: ScrollBehavior = "smooth",
			hasToolbar = false,
		) => {
			if (scrollAnimationRef.current !== null) {
				cancelAnimationFrame(scrollAnimationRef.current);
				scrollAnimationRef.current = null;
			}

			const fieldEl = document.querySelector(
				`[data-field-uuid="${fieldUuid}"]`,
			) as HTMLElement | null;
			const scrollContainer = fieldEl?.closest(
				"[data-preview-scroll-container]",
			) as HTMLElement | null;
			if (!fieldEl || !scrollContainer) return;

			// `overrideTarget` must be within `scrollContainer` (see ScrollCallback):
			// it's measured against it. Defaults to the field row.
			const el = overrideTarget ?? fieldEl;
			const paddingTop = scrollContainer.style.paddingTop
				? Number.parseInt(scrollContainer.style.paddingTop, 10)
				: 0;
			const margin = hasToolbar ? SCROLL_MARGIN_WITH_TOOLBAR : SCROLL_MARGIN;
			const measureTarget = (): number => {
				const containerRect = scrollContainer.getBoundingClientRect();
				const elRect = el.getBoundingClientRect();
				const absoluteOffset =
					elRect.top - containerRect.top + scrollContainer.scrollTop;
				return Math.max(0, absoluteOffset - paddingTop - margin);
			};

			if (behavior === "instant") {
				scrollContainer.scrollTop = measureTarget();
				return;
			}

			const duration = 300;
			const startTime = performance.now();
			const startTop = scrollContainer.scrollTop;

			const step = (now: number) => {
				const elapsed = now - startTime;
				const progress = Math.min(elapsed / duration, 1);
				const eased = 1 - (1 - progress) ** 3;
				const targetTop = measureTarget();
				scrollContainer.scrollTop = startTop + (targetTop - startTop) * eased;

				if (progress < 1) {
					scrollAnimationRef.current = requestAnimationFrame(step);
				} else {
					scrollAnimationRef.current = null;
				}
			};
			scrollAnimationRef.current = requestAnimationFrame(step);
		},
		[],
	);

	useRegisterScrollCallback(scrollToField);

	// ── Keyboard shortcuts ──────────────────────────────────────────────

	// ── Navigate to first form when generation completes ──────────────

	const navigate = useNavigate();
	/* Read the two top-level order arrays together: `useAppStructure`
	 * returns a shallow-stable `{moduleOrder, formOrder}` pair so the
	 * navigate-to-first-form effect only re-fires when one of them
	 * actually changes reference. */
	const { moduleOrder: docModuleOrder, formOrder: docFormOrder } =
		useAppStructure();

	const prevPhaseRef = useRef(phase);
	useEffect(() => {
		const wasGenerating = prevPhaseRef.current === BuilderPhase.Generating;
		if (wasGenerating && phase === BuilderPhase.Completed) {
			const firstModuleUuid = docModuleOrder[0];
			const firstFormUuid = firstModuleUuid
				? docFormOrder[firstModuleUuid]?.[0]
				: undefined;
			if (firstModuleUuid && firstFormUuid) {
				navigate.openForm(firstModuleUuid, firstFormUuid);
			}
		}
		prevPhaseRef.current = phase;
	}, [phase, docModuleOrder, docFormOrder, navigate]);

	// ── Render ──────────────────────────────────────────────────────────

	const isCentered = phase === BuilderPhase.Idle;

	if (phase === BuilderPhase.Loading) {
		return (
			<CommCareConnectionProvider settings={commcareSettings}>
				<BuilderShortcutRegistration onSetPreviewing={handleSetPreviewing} />
				<BroughtInLandingToast />
				<div className="h-full flex flex-col overflow-hidden">
					<BuilderHeader onSetPreviewing={handleSetPreviewing} />
					{/* Not a second lockup. The header above is already showing the mark,
					    and the mark breathes: two of them on one screen turns presence
					    into a loop. A blueprint on its way is an ordinary wait. */}
					<div className="flex-1 flex items-center justify-center">
						<Spinner className="size-8 text-nova-text-muted" />
					</div>
				</div>
			</CommCareConnectionProvider>
		);
	}

	return (
		<CommCareConnectionProvider settings={commcareSettings}>
			<BuilderShortcutRegistration onSetPreviewing={handleSetPreviewing} />
			<BroughtInLandingToast />
			<BuilderReferenceProvider>
				<CaseTargetDraftProvider>
					{/* `data-builder-tree` marks the subtree that `BuilderProvider`'s
					    `key={buildId}` would rebuild. Creation installs its app in
					    place precisely so this node survives, and the end-to-end test
					    stamps it to prove that; the header cannot serve, since it is
					    mounted above both route groups and survives a route change
					    whether or not the builder does. */}
					<div
						data-builder-tree
						className="h-full flex flex-col overflow-hidden"
					>
						{/* Fills the shared band with the builder's own controls: Preview
						 *  dead centre, the document tools on the right. It renders nothing
						 *  in place; the band itself is mounted above both route groups. */}
						<BuilderHeader onSetPreviewing={handleSetPreviewing} />

						<BuilderAccessGate>
							{/* Content area: self-sufficient, owns sidebar/preview/chat layout */}
							<BuilderContentArea
								isCentered={isCentered}
								isExistingApp={!!isExistingApp}
								threads={threads}
								initialThread={initialThread}
								appGenerating={appGenerating}
								currentUserId={currentUserId}
								initialDesignSession={initialDesignSession}
								bringInSeed={bringInSeed}
							/>
						</BuilderAccessGate>
						{/* One per builder: an edit, undo or redo that moves where
						    CommCare HQ keeps published answers waits here for the
						    person before it commits. */}
						<IdentityMoveDialog />
						<PlacementConflictReplayRegistration />
					</div>
				</CaseTargetDraftProvider>
			</BuilderReferenceProvider>
		</CommCareConnectionProvider>
	);
});

/** The marker read and kept: `forgetBroughtInMarker` removes it once it has done its work. */
function forgetBroughtInMarker(): void {
	try {
		window.sessionStorage.removeItem(BROUGHT_IN_MARKER_KEY);
	} catch {
		// A browser that refuses storage holds no marker to remove.
	}
}

/** What the landing of an app brought into another Project wrote before the tab left for its page. */
function readBroughtInMarker():
	| { readonly kind: "none" }
	| { readonly kind: "unreadable" }
	| {
			readonly kind: "marker";
			readonly appId: string;
			readonly domain: string;
			readonly name: string;
	  } {
	let raw: string | null;
	try {
		raw = window.sessionStorage.getItem(BROUGHT_IN_MARKER_KEY);
	} catch {
		return { kind: "none" };
	}
	if (raw === null) return { kind: "none" };
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return { kind: "unreadable" };
	}
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return { kind: "unreadable" };
	const keys = Object.keys(value).sort().join(",");
	const { appId, domain, name } = value as Record<string, unknown>;
	if (
		keys !== "appId,domain,name" ||
		typeof appId !== "string" ||
		typeof domain !== "string" ||
		typeof name !== "string"
	)
		return { kind: "unreadable" };
	return { kind: "marker", appId, domain, name };
}

/**
 * The toast an app brought in from CommCare HQ lands with, where its landing
 * loaded this page: the flow wrote a one-time marker before the tab left
 * `/build/new` for another Project's app. Read on mount, never during render,
 * and removed once the toast is shown, or at once where it is unreadable or
 * names another app; shown only for the app this page opened. A leaf of its
 * own, so the app id it reads re-renders only it.
 *
 * The toast belongs to this builder's Project scope, which the reconciler
 * activates in its own effect, after this one on the page's first commit, and
 * the toast store refuses a scoped toast before then. So a toast the store
 * refused waits for the scope's activation, and the marker stays until it is
 * shown, so a remount before then shows it too.
 */
function BroughtInLandingToast() {
	const appId = useAppId();
	const projectToast = useProjectToast();
	useEffect(() => {
		if (appId === undefined) return;
		const marker = readBroughtInMarker();
		if (marker.kind === "none") return;
		if (marker.kind === "unreadable") {
			forgetBroughtInMarker();
			/* The value is the browser's to lose, and the Publishing card still
			 * says where the app came from. */
			console.warn("[bring-in] landing marker unreadable");
			return;
		}
		if (marker.appId !== appId) {
			forgetBroughtInMarker();
			return;
		}
		let shown = false;
		const show = () => {
			if (shown) return;
			const id = projectToast(
				"info",
				BROUGHT_IN_TOAST_TITLE,
				broughtInToastBody(marker.name, marker.domain),
				{
					persistent: true,
					action: {
						label: BRING_IN_ACTIONS.seeWhatCameIn,
						onPress: () =>
							pushBuilderHistory(`/build/${appId}/setup/publishing`),
					},
				},
			);
			if (!toastStore.toasts.some((toast) => toast.id === id)) return;
			shown = true;
			forgetBroughtInMarker();
		};
		show();
		if (shown) return;
		const stopWaiting = toastStore.subscribeProjectScopeRetirement((scope) => {
			if (scope !== null) show();
		});
		return () => {
			stopWaiting();
		};
	}, [appId, projectToast]);
	return null;
}

/**
 * Registers the placement-conflict handler with the reconciler. A leaf of
 * its own, so the lookup-catalog and access reads it needs re-render only
 * it, never the layout.
 */
function PlacementConflictReplayRegistration() {
	useRegisterPlacementConflictReplay();
	return null;
}
