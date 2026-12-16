/**
 * PublishPanel: the self-contained flow for putting an app somewhere real.
 *
 * Owns the unified Publish dialog (HQ upload, JSON, or CCZ) and its open
 * state. Colocated so the trigger and
 * the dialog live in the same component: no state coordination through
 * BuilderLayout needed.
 *
 * The client-side surface speaks only the domain shape (`BlueprintDoc`).
 * Any domain → CommCare wire conversion happens server-side at the
 * compile / upload routes, which are the only legitimate external
 * emission boundaries.
 */
"use client";
import {
	memo,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { useCommCareConnection } from "@/components/builder/CommCareConnectionContext";
import {
	PublishDialog,
	type PublishDownloadOutcome,
	type PublishProjectSpaceCompatibilityOutcome,
	preloadPublishDialog,
} from "@/components/builder/PublishDialog";
import { PublishButton } from "@/components/ui/PublishButton";
import { useReconcilerContext } from "@/lib/collab/context";
import { useProjectToast } from "@/lib/collab/useProjectToast";
import type { CommCareServer } from "@/lib/deployment";
import type { ProjectSpaceConfirmationChecks } from "@/lib/deployment/confirmations";
import type { RemoteChangeDiscard } from "@/lib/deployment/types";
import { BlueprintDocContext } from "@/lib/doc/provider";
import {
	decodeExportAdvisories,
	EXPORT_ADVISORY_HEADER,
} from "@/lib/publish/exportAdvisories";
import {
	decodeManualImportGuide,
	MANUAL_IMPORT_GUIDE_HEADER,
} from "@/lib/publish/manualImportGuide";
import {
	decodeProjectSpaceCompatibilityReport,
	PROJECT_SPACE_COMPATIBILITY_REPORT_HEADER,
	type ProjectSpaceCompatibilityReport,
} from "@/lib/publish/projectSpaceCompatibility";
import { buildUrl } from "@/lib/routing/location";
import { pushBuilderHistory } from "@/lib/routing/useClientPath";
import {
	type HqChangesBroughtIn,
	useCanEdit,
	useClearHqChangesBroughtIn,
	useClearPublishDialogRequest,
	useHqChangesBroughtIn,
	usePublishDialogRequest,
} from "@/lib/session/hooks";
import { useBuilderSessionApi } from "@/lib/session/provider";
import { apiFailureToastBody, describeApiFailure } from "@/lib/ui/apiFailure";
import type { ToastOptions, ToastSeverity } from "@/lib/ui/toastStore";

/**
 * Download a Blob under `filename` via a transient object URL. Centralizes the
 * create → click → revoke lifecycle both download handlers share so the revoke is
 * never forgotten: a leaked object URL pins the blob in memory.
 */
function triggerBlobDownload(blob: Blob, filename: string): void {
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	a.click();
	URL.revokeObjectURL(url);
}

/**
 * POST a persistable doc to a compile endpoint and download the file it
 * returns. The two download choices differ only in endpoint, the failure-toast
 * noun, and how the filename's extension is derived from the response blob:
 * the request shape, the `res.ok` branch, the blob download, and the
 * network-failure toast are identical, so they live here once. Both endpoints
 * return the artifact bytes on success and JSON on failure, so we branch on
 * `res.ok` and never read the error body as a blob.
 *
 * A rejection reads its `{ error, details }` body and surfaces the actual
 * findings: the boundary gate's per-issue messages name what's wrong and
 * where, so the toast shows those lines rather than a generic "failed".
 */
async function downloadArtifact(opts: {
	installationProfileUuid?: string;
	appId: string;
	server?: CommCareServer;
	/** The project space a CCZ is made for; the import file takes none. */
	domain?: string;
	privateData?: boolean;
	manualLookupInstaller?: boolean;
	endpoint: string;
	/** Noun for the failure toast, e.g. `"the .ccz file"` / `"the JSON file"`. */
	fileLabel: string;
	filename: string;
	signal: AbortSignal;
	isCurrent: () => boolean;
	toast: (
		severity: ToastSeverity,
		title: string,
		message?: string,
		options?: ToastOptions,
	) => string;
}): Promise<PublishDownloadOutcome> {
	try {
		const res = await fetch(opts.endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			// The route loads the authorized blueprint and resolves the chosen
			// project space.
			body: JSON.stringify({
				appId: opts.appId,
				...(opts.installationProfileUuid && {
					installationProfileUuid: opts.installationProfileUuid,
				}),
				...(opts.server ? { server: opts.server } : {}),
				...(opts.domain ? { domain: opts.domain } : {}),
				...(opts.privateData && { privateData: true }),
				...(opts.manualLookupInstaller && { manualLookupInstaller: true }),
			}),
			signal: opts.signal,
		});
		if (!opts.isCurrent()) {
			void res.body?.cancel();
			return { ok: false };
		}
		if (!res.ok) {
			const body = await res.json().catch(() => null);
			if (!opts.isCurrent()) return { ok: false };
			const failure = describeApiFailure(
				body,
				`Could not generate ${opts.fileLabel}.`,
			);
			/* With detail lines, the server's headline titles the toast and the
			 * findings fill the body; without them, fall back to a generic title
			 * so the headline isn't repeated as its own body. */
			const toastBody = apiFailureToastBody(failure);
			opts.toast(
				"error",
				failure.details.length > 0 ? failure.message : "Download failed",
				toastBody.message,
				{ lines: toastBody.lines },
			);
			return { ok: false };
		}
		const projectSpaceCompatibility = decodeProjectSpaceCompatibilityReport(
			res.headers.get(PROJECT_SPACE_COMPATIBILITY_REPORT_HEADER),
		);
		// What the file could not carry. Read before the body, discarded
		// silently if it is unreadable: the bytes already arrived and no
		// advisory is worth turning a finished download into a failure.
		const advisories = decodeExportAdvisories(
			res.headers.get(EXPORT_ADVISORY_HEADER),
		);
		// The import file's manual steps, read the same way: a missing or
		// unreadable header shows none, and the README in the file holds them.
		const manualImportGuide = decodeManualImportGuide(
			res.headers.get(MANUAL_IMPORT_GUIDE_HEADER),
		);
		if (res.headers.get("Content-Type")?.startsWith("application/json")) {
			const body = await res.json();
			if (!opts.isCurrent()) return { ok: false };
			const id = body?.artifact?.id;
			if (
				typeof id !== "string" ||
				!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)
			)
				throw new Error(
					"Nova could not open this download. You can prepare the file again.",
				);
			const link = document.createElement("a");
			link.href = `/api/compile/downloads/${id}`;
			link.download = opts.filename;
			link.click();
		} else {
			const blob = await res.blob();
			if (!opts.isCurrent()) return { ok: false };
			triggerBlobDownload(blob, opts.filename);
		}
		return {
			ok: true,
			projectSpaceCompatibility,
			advisories,
			manualImportGuide,
		};
	} catch (error) {
		if (
			opts.signal.aborted ||
			!opts.isCurrent() ||
			(error instanceof DOMException && error.name === "AbortError")
		)
			return { ok: false };
		opts.toast(
			"error",
			"Download failed",
			`Could not generate ${opts.fileLabel}.`,
		);
		return { ok: false };
	}
}

/**
 * Memoized to prevent parent-cascade re-renders from BuilderSubheader.
 * BuilderSubheader re-renders on breadcrumb/navigation changes (correct),
 * but PublishPanel's inputs (the connection context, which changes only
 * around a connection check) are unchanged across navigations: the cascade
 * is pure waste (profiler: 16ms wasted).
 */
export const PublishPanel = memo(function PublishPanel() {
	const docStore = useContext(BlueprintDocContext);
	const session = useBuilderSessionApi();
	const canEdit = useCanEdit();
	const {
		server,
		availableDomains,
		refresh: refreshHqConnection,
		isRefreshing: isRefreshingHqConnection,
		refreshFailed: hqConnectionRefreshFailed,
	} = useCommCareConnection();
	const reconciler = useReconcilerContext();
	const projectToast = useProjectToast();
	const [publishDialogOpen, setPublishDialogOpen] = useState(false);
	const [publishDialogMounted, setPublishDialogMounted] = useState(false);
	/** The project space a pending open request named, held locally so it
	 *  survives past the store request's one-shot clear and is retired on
	 *  close (or on an ordinary manual open, which preseeds nothing). */
	const [requestedDomain, setRequestedDomain] = useState<string | undefined>(
		undefined,
	);
	/** The publish over a change the request named, held with its domain. */
	const [requestedDiscard, setRequestedDiscard] = useState<
		RemoteChangeDiscard | undefined
	>(undefined);
	/** This tab's own bring-in of changes made in CommCare HQ, which the
	 *  dialog opens on after the reload its commit forced. */
	const [requestedBroughtIn, setRequestedBroughtIn] = useState<
		HqChangesBroughtIn | undefined
	>(undefined);
	const publishDialogRequest = usePublishDialogRequest();
	const clearPublishDialogRequest = useClearPublishDialogRequest();
	const heldBroughtIn = useHqChangesBroughtIn();
	const clearHeldBroughtIn = useClearHqChangesBroughtIn();
	const downloadControllersRef = useRef(new Set<AbortController>());
	useEffect(
		() =>
			reconciler?.subscribeProjectScopeReset(() => {
				for (const controller of downloadControllersRef.current)
					controller.abort();
				downloadControllersRef.current.clear();
				setPublishDialogOpen(false);
			}),
		[reconciler],
	);
	useEffect(
		() => () => {
			for (const controller of downloadControllersRef.current)
				controller.abort();
			downloadControllersRef.current.clear();
		},
		[],
	);

	const runDownload = useCallback(
		async (
			options: Omit<
				Parameters<typeof downloadArtifact>[0],
				"signal" | "isCurrent" | "toast"
			>,
		): Promise<PublishDownloadOutcome> => {
			const start = session.getState();
			if (start.accessPhase !== "authorized") return { ok: false };
			const epoch = start.scopeEpoch;
			const controller = new AbortController();
			downloadControllersRef.current.add(controller);
			const isCurrent = () => {
				const current = session.getState();
				return (
					!controller.signal.aborted &&
					current.accessPhase === "authorized" &&
					current.scopeEpoch === epoch
				);
			};
			try {
				const saved = await reconciler?.reconciler.waitForHumanSaveBarrier();
				if (!isCurrent()) return { ok: false };
				if (saved?.kind !== "saved") {
					projectToast(
						"error",
						"Download isn't ready",
						"Nova hasn't finished saving your latest changes. You can try again once they're saved.",
					);
					return { ok: false };
				}
				return await downloadArtifact({
					...options,
					signal: controller.signal,
					isCurrent,
					toast: projectToast,
				});
			} finally {
				downloadControllersRef.current.delete(controller);
			}
		},
		[projectToast, session, reconciler],
	);

	/**
	 * Snapshot the current persistable doc for the upload dialog. Called
	 * imperatively when the user clicks Upload: no subscription, no
	 * re-renders during form entry.
	 *
	 * PublishPanel is only rendered when a real app is loaded: the Publish
	 * button is hidden until `hasData` on the layout becomes true, and the
	 * dialog is gated behind that button. If this callback somehow runs with an
	 * unmounted doc store, it's a programming error: throw loudly rather
	 * than fabricate an empty doc that would push a zero-module app.
	 */
	const getAppId = useCallback((): string => {
		const s = docStore?.getState().doc;
		if (!s?.appId) {
			throw new Error(
				"PublishPanel.getAppId called before the app was persisted",
			);
		}
		return s.appId;
	}, [docStore]);

	const handleDownloadCcz = useCallback(
		async (target: {
			readonly installationProfileUuid?: string;
			readonly server: CommCareServer;
			readonly domain: string;
		}): Promise<PublishDownloadOutcome> => {
			const s = docStore?.getState().doc;
			if (!s || s.moduleOrder.length === 0 || !s.appId) return { ok: false };
			// The compile endpoint returns the `.ccz` bytes inline: one request, no
			// separate download round-trip. The archive is made for the project
			// space the dialog chose.
			return runDownload({
				appId: s.appId,
				server: target.server,
				domain: target.domain,
				installationProfileUuid: target.installationProfileUuid,
				endpoint: "/api/compile",
				fileLabel: "the .ccz file",
				filename: `${s.appName || "app"}.ccz`,
			});
		},
		[docStore, runDownload],
	);

	const handleDownloadJson = useCallback(
		async (
			downloadServer?: CommCareServer,
			domain?: string,
			privateData?: boolean,
		): Promise<PublishDownloadOutcome> => {
			const s = docStore?.getState().doc;
			if (!s || s.moduleOrder.length === 0 || !s.appId) return { ok: false };
			return runDownload({
				appId: s.appId,
				server: downloadServer,
				domain,
				...(privateData && { privateData: true }),
				manualLookupInstaller: canEdit,
				endpoint: "/api/compile/json",
				fileLabel: "the CommCare HQ import file",
				// The import file is always a ZIP: the app, its companions, and the
				// README that walks through the import.
				filename: `${s.appName || "app"}.zip`,
			});
		},
		[canEdit, docStore, runDownload],
	);

	const loadProjectSpaceCompatibility = useCallback(
		async (
			domain: string | undefined,
			signal: AbortSignal,
		): Promise<PublishProjectSpaceCompatibilityOutcome> => {
			const start = session.getState();
			const appId = docStore?.getState().doc.appId;
			if (start.accessPhase !== "authorized" || !appId) {
				return {
					ok: false,
					message: "Project-space compatibility isn't available right now",
				};
			}
			const scopeEpoch = start.scopeEpoch;
			try {
				const saved = await reconciler?.reconciler.waitForHumanSaveBarrier();
				const afterSave = session.getState();
				if (
					signal.aborted ||
					afterSave.accessPhase !== "authorized" ||
					afterSave.scopeEpoch !== scopeEpoch
				) {
					return { ok: false, message: "The compatibility check was canceled" };
				}
				if (saved?.kind !== "saved") {
					return {
						ok: false,
						message:
							"Nova hasn't finished saving your latest changes. You can try again once they're saved.",
					};
				}
				const response = await fetch(
					"/api/commcare/project-space-compatibility",
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ appId, ...(domain && { domain }) }),
						signal,
					},
				);
				const current = session.getState();
				if (
					signal.aborted ||
					current.accessPhase !== "authorized" ||
					current.scopeEpoch !== scopeEpoch
				) {
					return {
						ok: false,
						message: "The compatibility check was canceled",
					};
				}
				const body = (await response.json().catch(() => null)) as
					| ({
							project_space_compatibility?: ProjectSpaceCompatibilityReport;
							error?: string;
					  } & Partial<ProjectSpaceConfirmationChecks>)
					| null;
				if (!response.ok || !body?.project_space_compatibility) {
					return {
						ok: false,
						message:
							body?.error ??
							"Nova couldn't check whether this project space can run the app. Try again in this window",
					};
				}
				return {
					ok: true,
					report: body.project_space_compatibility,
					/* What a publish there will ask the person to confirm, so the
					 * dialog shows the rows before the first press. */
					confirmations: {
						plan_features: body.plan_features ?? [],
						flat_location_fixture: body.flat_location_fixture ?? null,
						connect_forwarder: body.connect_forwarder ?? null,
						form_entry_sync_off: body.form_entry_sync_off ?? null,
						commtrack_off: body.commtrack_off ?? null,
						placement_moves: body.placement_moves ?? null,
					},
				};
			} catch (error) {
				if (
					signal.aborted ||
					(error instanceof DOMException && error.name === "AbortError")
				) {
					return { ok: false, message: "The compatibility check was canceled" };
				}
				return {
					ok: false,
					message:
						"Nova couldn't check whether this project space can run the app. Try again in this window",
				};
			}
		},
		[docStore, session, reconciler],
	);

	/* Stable callbacks prevent cascading re-renders through PublishDialog when
	 * PublishPanel re-renders from parent cascade.
	 * Without these, inline arrow functions create new refs on every render,
	 * causing avoidable work throughout the dialog tree. */
	const handleOpenPublish = useCallback(() => {
		const current = session.getState();
		if (current.accessPhase === "authorized") {
			setPublishDialogMounted(true);
			setRequestedDomain(undefined);
			setRequestedDiscard(undefined);
			setRequestedBroughtIn(undefined);
			setPublishDialogOpen(true);
		}
	}, [session]);
	const handleClosePublish = useCallback(() => {
		for (const controller of downloadControllersRef.current) controller.abort();
		downloadControllersRef.current.clear();
		setRequestedDomain(undefined);
		setRequestedDiscard(undefined);
		setRequestedBroughtIn(undefined);
		setPublishDialogOpen(false);
	}, []);

	/* The Publishing section's "Publish again": a one-shot session-store
	 * request, because the section and this panel live in different render
	 * trees. Consumed here whether or not it can open, so an unauthorized
	 * moment doesn't leave a stale request that fires on the next render. */
	useEffect(() => {
		if (publishDialogRequest === null) return;
		const request = publishDialogRequest;
		clearPublishDialogRequest();
		if (session.getState().accessPhase !== "authorized") return;
		setPublishDialogMounted(true);
		setRequestedDomain(request.domain);
		setRequestedDiscard(request.discard);
		setRequestedBroughtIn(undefined);
		setPublishDialogOpen(true);
	}, [publishDialogRequest, clearPublishDialogRequest, session]);
	/* A bring-in the Publish dialog sent landed, and the reload its commit
	 * forced closed the dialog (this panel stands only while app access is
	 * resolved): the dialog opens again on its destination step, saying the
	 * changes are in. */
	useEffect(() => {
		if (heldBroughtIn === null || heldBroughtIn.home !== "publish") return;
		if (session.getState().accessPhase !== "authorized") return;
		clearHeldBroughtIn();
		setPublishDialogMounted(true);
		setRequestedDomain(heldBroughtIn.domain);
		setRequestedDiscard(undefined);
		setRequestedBroughtIn(heldBroughtIn);
		setPublishDialogOpen(true);
	}, [heldBroughtIn, clearHeldBroughtIn, session]);
	/* Check connection reads the connection through the context, never the
	 * Next router: a router refresh would put back Next's own address over
	 * one the History API wrote, such as an app created in this tab. */
	const handleRefreshHqConnection = useCallback(() => {
		void refreshHqConnection();
	}, [refreshHqConnection]);

	/* A plain History-API push rather than `useNavigate`: that hook carries
	 * a `useLocation` subscription, which would re-render this memo-isolated
	 * panel (and the whole dialog tree under it) on every selection change
	 * and doc edit. The base path is read at call time because the new-build
	 * flow rewrites it once the server mints the appId. Preview is exited
	 * first — App setup renders only in edit mode, so landing on its URL
	 * while previewing would show a blank canvas. */
	const handleOpenPublishing = useCallback(() => {
		session.getState().setPreviewing(false);
		const parts = window.location.pathname.split("/").filter(Boolean);
		pushBuilderHistory(
			buildUrl(`/${parts.slice(0, 2).join("/")}`, {
				kind: "app-setup",
				section: "publishing",
			}),
		);
	}, [session]);

	return (
		<>
			<PublishButton
				onClick={handleOpenPublish}
				onPointerEnter={preloadPublishDialog}
				onFocus={preloadPublishDialog}
			/>
			{/* Dialog stays mounted for Base UI exit animations. Stable onClose
			 * prevents re-renders when the dialog is closed (the common case). */}
			{publishDialogMounted ? (
				<PublishDialog
					open={publishDialogOpen}
					onClose={handleClosePublish}
					getAppId={getAppId}
					/* The context already answers a stable empty list when no key is
					 * configured, so this is identity-stable across renders. */
					availableDomains={availableDomains}
					connectionServer={server}
					canUploadToHq={canEdit}
					requestedDomain={requestedDomain}
					requestedDiscard={requestedDiscard}
					requestedBroughtIn={requestedBroughtIn}
					onOpenPublishing={handleOpenPublishing}
					isRefreshingHqConnection={isRefreshingHqConnection}
					hqConnectionRefreshFailed={hqConnectionRefreshFailed}
					onRefreshHqConnection={handleRefreshHqConnection}
					onLoadProjectSpaceCompatibility={loadProjectSpaceCompatibility}
					onDownloadJson={handleDownloadJson}
					onDownloadCcz={handleDownloadCcz}
				/>
			) : null}
		</>
	);
});
