/**
 * BuilderProvider: the top-level provider stack for the builder route.
 *
 * Mounts the complete provider tree for a specific buildId and hydrates
 * the session + doc stores depending on whether the session is a new build
 * or an existing-app load.
 *
 * The provider tree (outer -> inner) is:
 *   BlueprintDocProvider          doc store (entities, undo/redo)
 *   BuilderSessionProvider        lifecycle + ephemeral UI state
 *   ScrollRegistryProvider        imperative scroll plumbing
 *   EditGuardProvider             select-guard predicate stack
 *   CaseListWorkspaceProvider  : the single case-list workspace controller,
 *                                 shared by the center canvas + the right rail
 *   BuilderFormEngineProvider  : stateful running-form controller
 *   SyncBridge                  wires doc store ref into session store
 *   LocationRecoveryEffect      repairs stale URL selection mid-session
 *   HqChangesCheck              asks CommCare HQ once whether the app changed there
 *   PreviewCaseDatabaseProvider : Project-scoped case snapshot
 *   PreviewLookupDataProvider   : Project-scoped lookup snapshot
 *   AppNoticesProvider          this member's undismissed migration notices
 *   LoadAppHydrator             clears loading flag for existing apps
 *   {children}
 *
 * Lifecycle:
 * - `/` -> `/build/{id}`: provider mounts, fresh stores, loads app
 * - `/build/A` -> `/build/B`: buildId changes, fresh stores, loads B
 * - `/build/*` -> `/`: provider unmounts, stores are garbage collected
 * - `/build/new` generation: buildId stays 'new' (replaceState), no reset
 */
"use client";

import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { CaseListWorkspaceProvider } from "@/components/builder/case-list-config/CaseListWorkspaceProvider";
import { EditGuardProvider } from "@/components/builder/contexts/EditGuardContext";
import { ScrollRegistryProvider } from "@/components/builder/contexts/ScrollRegistryContext";
import { DeploymentTargetProvider } from "@/components/builder/DeploymentTargetProvider";
import { HqChangesCheck } from "@/components/builder/HqChangesCheck";
import { LocationRecoveryEffect } from "@/components/builder/LocationRecoveryEffect";
import { BuilderLocalizationProvider } from "@/components/builder/localization/BuilderLocalizationProvider";
import { BuilderLookupCatalogProvider } from "@/components/builder/lookup/BuilderLookupCatalogProvider";
import { AppNoticesProvider } from "@/components/builder/notices/AppNoticesContext";
import type { BuilderNotices } from "@/components/builder/notices/appNoticeModel";
import { ProjectDataWorkspaceProvider } from "@/components/builder/project-data/ProjectDataWorkspaceLazyProvider";
import { PresenceProvider } from "@/lib/collab/PresenceProvider";
import type { PreviewTargetFacts } from "@/lib/collab/previewTargetFactsFrame";
import { ReconcilerProvider } from "@/lib/collab/ReconcilerProvider";
import type { PlacementHold } from "@/lib/doc/placementHolds";
import {
	BlueprintDocContext,
	BlueprintDocProvider,
	BlueprintEditableContext,
} from "@/lib/doc/provider";
import type { Uuid } from "@/lib/domain";
import type { PersistableDoc } from "@/lib/domain/blueprint";
import type { PreviewSessionUser } from "@/lib/preview/engine/identity";
import { BuilderFormEngineProvider } from "@/lib/preview/engine/provider";
import { PreviewCaseDatabaseProvider } from "@/lib/preview/engine/useCaseDatabaseSnapshot";
import { PreviewLookupDataProvider } from "@/lib/preview/engine/useLookupPreviewData";
import { SearchDeviceValuesRecorder } from "@/lib/preview/hooks/SearchDeviceValuesRecorder";
import { StandingSearchKeeper } from "@/lib/preview/hooks/StandingSearchKeeper";
import { AndroidPreviewMember } from "@/lib/preview/hooks/useSelectedPreviewIdentity";
import { useCanEdit } from "@/lib/session/hooks";
import {
	BuilderSessionContext,
	BuilderSessionProvider,
} from "@/lib/session/provider";
import { PreviewSearchConfigurationProvider } from "./PreviewSearchConfiguration";

/** Existing-app data captured in one authorized server transaction. Keeping
 *  the cursor and capability tuple in one prop prevents independently stale
 *  RSC values from becoming separate client authorities. */
export interface InitialBuilderAccess {
	readonly projectId: string;
	readonly role: string;
	readonly canEdit: boolean;
	readonly baseSeq: number;
	/** The hold each target's latest recording wrote, read in the same
	 *  transaction (`AppReadSnapshot.recordedHolds`). A new build has none. */
	readonly recordedHolds?: readonly PlacementHold[];
	readonly publishedQuestions?: readonly Uuid[];
}

// ── Provider ────────────────────────────────────────────────────────────

/**
 * BuilderProvider: mounts the entire builder provider stack for a
 * specific buildId and hydrates the session store.
 *
 * `key={buildId}` on the inner component forces a full unmount/remount
 * when the build identity changes, so every nested provider gets a fresh
 * instance and stale cross-store references can't leak across sessions.
 */
export function BuilderProvider({
	buildId,
	children,
	initialDoc,
	initialAccess,
	initialBuildUnfinished,
	initialProjectSpace,
	initialTargetFacts,
	initialNotices,
	userId,
	androidPreviewMember,
	androidPreviewPersona,
}: {
	buildId: string;
	children: ReactNode;
	/** Server-fetched transport copy: ordinary records satisfy React Flight;
	 *  `BlueprintDocProvider` synchronously normalizes them before the first
	 *  document read so the first render sees populated, prototype-safe state. */
	initialDoc?: PersistableDoc;
	/** Atomic Project capability + cursor snapshot. A new build receives its
	 *  active-Project role with `baseSeq: 0`; its reconciler is still dormant
	 *  until creation. */
	initialAccess?: InitialBuilderAccess;
	/** Seed the session store's unfinished-build latch: true when the page
	 *  loaded a `generating` app or an interrupted build admitted for
	 *  re-drive, so the tab's first send already reads as build-mode. */
	initialBuildUnfinished?: boolean;
	/** The CommCare HQ project space preview identity answers with, when the
	 *  app has reached one. Mounted inside, above the form engine. */
	initialProjectSpace?: string | null;
	/** What that project space keeps of the settings Preview plays, under
	 *  the same rule; `null` where Preview holds no facts. */
	initialTargetFacts?: PreviewTargetFacts | null;
	/** The app's migration notices, loaded in the same request as the app.
	 *  Absent for a build with no app yet, which has none. */
	initialNotices?: BuilderNotices;
	/** The session user id: the reconciler's echo classification keys on it. */
	userId?: string;
	androidPreviewMember?: PreviewSessionUser;
	androidPreviewPersona?: string;
}) {
	return (
		<BuilderProviderInner
			key={buildId}
			buildId={buildId}
			initialDoc={initialDoc}
			initialAccess={initialAccess}
			initialBuildUnfinished={initialBuildUnfinished}
			initialProjectSpace={initialProjectSpace}
			initialTargetFacts={initialTargetFacts}
			initialNotices={initialNotices}
			userId={userId}
			androidPreviewMember={androidPreviewMember}
			androidPreviewPersona={androidPreviewPersona}
		>
			{children}
		</BuilderProviderInner>
	);
}

// ── Inner provider ──────────────────────────────────────────────────────

/**
 * Inner provider: owns the provider stack. Wrapped by `BuilderProvider`
 * so the `key={buildId}` swap happens at the boundary; everything below
 * this component is guaranteed to be a fresh tree per build session.
 */
function BuilderProviderInner({
	buildId,
	children,
	initialDoc,
	initialAccess,
	initialBuildUnfinished,
	initialProjectSpace,
	initialTargetFacts,
	initialNotices,
	userId,
	androidPreviewMember,
	androidPreviewPersona,
}: {
	buildId: string;
	children: ReactNode;
	initialDoc?: PersistableDoc;
	initialAccess?: InitialBuilderAccess;
	initialBuildUnfinished?: boolean;
	/** The CommCare HQ project space preview identity answers with. */
	initialProjectSpace?: string | null;
	/** What that project space keeps of the settings Preview plays. */
	initialTargetFacts?: PreviewTargetFacts | null;
	initialNotices?: BuilderNotices;
	userId?: string;
	androidPreviewMember?: PreviewSessionUser;
	androidPreviewPersona?: string;
}) {
	/* Pre-compute session store init so `derivePhase` returns the correct
	 * phase on the very first render: `Loading` for existing apps, `Idle`
	 * for new builds. The session store captures these values in its lazy
	 * `useState` initializer and never re-reads them. */
	const hasExistingData = Boolean(initialDoc);
	const sessionInit = useState(() => ({
		loading: hasExistingData,
		appId: buildId === "new" ? undefined : buildId,
		projectId: initialAccess?.projectId,
		role: initialAccess?.role,
		/* Every production route supplies its server-resolved access tuple. Keep
		 * missing test/embedding data fail-closed instead of manufacturing edit
		 * authority on the client. */
		canEdit: initialAccess?.canEdit ?? false,
		buildUnfinished: initialBuildUnfinished ?? false,
		androidPreviewHost: androidPreviewMember !== undefined,
		previewPersonaUuid: androidPreviewPersona,
	}))[0];

	/* The builder provider stack below the two stores, wrapped in
	 * `ReconcilerProvider` (which reads both stores + owns the single
	 * reconciler + EventSource). */
	const inner = (
		<ScrollRegistryProvider>
			<EditGuardProvider>
				<BuilderLocalizationProvider>
					<CaseListWorkspaceProvider>
						{/* The single Project data controller. Distinct from
						 *  `BuilderLookupCatalogProvider` above, which supplies the
						 *  field picker its rows-free catalog: this one owns the
						 *  workspace's reads, drafts, and conflict state, and every
						 *  consumer falls back to an idle state without it, so a
						 *  missing mount is a permanent spinner, not a crash. */}
						<ProjectDataWorkspaceProvider>
							{/* ABOVE the form engine, which calls
							 *  `useSelectedPreviewIdentityState()` in its own body, so the
							 *  deployment context must already be established. */}
							<DeploymentTargetProvider
								initialProjectSpace={initialProjectSpace ?? null}
								initialTargetFacts={initialTargetFacts ?? null}
							>
								<PreviewSearchConfigurationProvider>
									<BuilderFormEngineProvider>
										<SyncBridge />
										<LocationRecoveryEffect />
										{/* Asks CommCare HQ once, after the builder is drawn,
										 *  whether the app changed there. Renders nothing and
										 *  nothing waits on it. */}
										{androidPreviewMember === undefined ? (
											<HqChangesCheck />
										) : null}
										<PreviewCaseDatabaseProvider>
											<PreviewLookupDataProvider>
												{/* Works out each pressed search's device values on
												 *  the session, whichever screen is showing. */}
												<SearchDeviceValuesRecorder />
												{/* Runs the Search the worker stands on again
												 *  for each edited app, whichever screen is
												 *  showing. */}
												<StandingSearchKeeper />
												<AppNoticesProvider initial={initialNotices}>
													{initialDoc ? <LoadAppHydrator /> : null}
													{children}
												</AppNoticesProvider>
											</PreviewLookupDataProvider>
										</PreviewCaseDatabaseProvider>
									</BuilderFormEngineProvider>
								</PreviewSearchConfigurationProvider>
							</DeploymentTargetProvider>
						</ProjectDataWorkspaceProvider>
					</CaseListWorkspaceProvider>
				</BuilderLocalizationProvider>
			</EditGuardProvider>
		</ScrollRegistryProvider>
	);

	if (androidPreviewMember !== undefined) {
		return (
			<BlueprintDocProvider
				appId={buildId}
				initialDoc={initialDoc}
				startTracking={false}
			>
				<BuilderSessionProvider init={sessionInit}>
					<BlueprintEditableContext value={false}>
						<AndroidPreviewMember value={androidPreviewMember}>
							{inner}
						</AndroidPreviewMember>
					</BlueprintEditableContext>
				</BuilderSessionProvider>
			</BlueprintDocProvider>
		);
	}

	return (
		<BlueprintDocProvider
			appId={buildId === "new" ? undefined : buildId}
			initialDoc={initialDoc}
			startTracking={Boolean(initialDoc)}
		>
			<BuilderSessionProvider init={sessionInit}>
				<BlueprintEditableBridge>
					<ReconcilerProvider
						appId={buildId === "new" ? undefined : buildId}
						baseSeq={initialAccess?.baseSeq ?? 0}
						recordedHolds={initialAccess?.recordedHolds}
						publishedQuestions={initialAccess?.publishedQuestions}
						userId={userId ?? ""}
					>
						{/* The presence layer rides the reconciler's single
						 *  EventSource (`subscribePresence`) and reads `useLocation`,
						 *  so it mounts inside the reconciler + below the stores.
						 *  It reads the LIVE app id from the session store (not
						 *  `buildId`), so a new build's creator heartbeats the instant
						 *  the SA mints the app. */}
						<BuilderLookupCatalogProvider>
							<PresenceProvider userId={userId ?? ""}>{inner}</PresenceProvider>
						</BuilderLookupCatalogProvider>
					</ReconcilerProvider>
				</BlueprintEditableBridge>
			</BuilderSessionProvider>
		</BlueprintDocProvider>
	);
}

/** Reactive edit gate for every mutation hook. The session's access tuple is
 *  the only authority; a reload can pause, downgrade, or restore editing
 *  without remounting the document store. */
function BlueprintEditableBridge({ children }: { children: ReactNode }) {
	const canEdit = useCanEdit();
	return (
		<BlueprintEditableContext value={canEdit}>
			{children}
		</BlueprintEditableContext>
	);
}

// ── Hydrators & bridge ──────────────────────────────────────────────────

/**
 * SyncBridge: installs the doc store reference on the session store
 * after the provider tree mounts. Non-React callers (e.g. `switchConnectMode`,
 * `beginAgentWrite`, `endAgentWrite`) reach the doc through this reference
 * instead of importing it directly.
 *
 * The `BuilderFormEngineProvider` installs its own doc-store reference
 * via a sibling effect; SyncBridge doesn't touch the form controller.
 */
function SyncBridge() {
	const docStore = useContext(BlueprintDocContext);
	const sessionStore = useContext(BuilderSessionContext);

	useEffect(() => {
		if (!docStore || !sessionStore) return;
		sessionStore.getState()._setDocStore(docStore);
		return () => {
			sessionStore.getState()._setDocStore(null);
		};
	}, [docStore, sessionStore]);

	return null;
}

/**
 * LoadAppHydrator: finalizes session store lifecycle for existing-app
 * loads. The session store was created with `loading=true` and `appId`
 * pre-seeded, so `derivePhase` returned `Loading` on the first render.
 * This effect clears the loading flag to transition to `Ready` (the doc
 * store was already hydrated synchronously by `BlueprintDocProvider`
 * from `initialBlueprint`, so entity data is available).
 *
 * Runs once per mount (gated by `hydratedRef`).
 */
function LoadAppHydrator() {
	const sessionStore = useContext(BuilderSessionContext);
	const hydratedRef = useRef(false);

	useEffect(() => {
		if (hydratedRef.current || !sessionStore) return;
		hydratedRef.current = true;

		/* appId was pre-seeded via `SessionStoreInit`; only the loading
		 * flag needs clearing to transition from Loading → Ready. */
		sessionStore.getState().setLoading(false);
	}, [sessionStore]);

	return null;
}
