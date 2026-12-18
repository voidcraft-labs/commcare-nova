"use client";

import { useContext, useLayoutEffect, useMemo } from "react";
import {
	fetchAssetsByIds,
	type MediaAssetView,
} from "@/components/builder/media/mediaClient";
import { useProjectToast } from "@/lib/collab/useProjectToast";
import { builderWriteAdmission } from "@/lib/doc/builderWriteAdmission";
import { prepareMutationCandidate } from "@/lib/doc/commitVerdicts";
import { useLookupCommitState } from "@/lib/doc/lookupCommitContext";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import type { PendingIdentityMove } from "@/lib/doc/pendingIdentityMove";
import {
	BlueprintDocContext,
	type BlueprintDocStore,
	BlueprintEditableContext,
} from "@/lib/doc/provider";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { isBuiltinIconRef } from "@/lib/domain/builtinIcons";
import { declaredPlatforms, type Platform } from "@/lib/domain/platforms";
import { assetUnavailableReason } from "@/lib/media/platformPlayback";
import { useOptionalBuilderSessionApi } from "@/lib/session/provider";
import { type ReadyHistoryStep, registerRestoreMenus } from "./historyStep";

/** Restoring a deleted form or menu can restore its Register files via a
 * module patch or a whole module. Only the links the final document adds
 * need a lookup, however the inverse spelled them. */
function restoredUploads(
	before: BlueprintDoc,
	after: BlueprintDoc,
	menus: ReadonlySet<Uuid>,
) {
	const files = new Map<string, "image" | "audio">();
	if (before.modules === after.modules) return files;
	for (const uuid of menus) {
		const saved = after.modules[uuid]?.dormantRegistrationMedia?.filesByCode;
		if (!saved) continue;
		const prior = before.modules[uuid]?.dormantRegistrationMedia?.filesByCode;
		if (saved === prior) continue;
		for (const [code, { icon, audioLabel }] of Object.entries(saved)) {
			if (icon && icon !== prior?.[code]?.icon && !isBuiltinIconRef(icon))
				files.set(icon, "image");
			if (audioLabel && audioLabel !== prior?.[code]?.audioLabel)
				files.set(audioLabel, "audio");
		}
	}
	return files;
}

const RETRY =
	"I couldn't check the Register files. Your edits are unchanged. You can try again.";

async function checkFiles(
	files: ReadonlyMap<string, "image" | "audio">,
	platforms: readonly Platform[],
	appId: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	try {
		const rows = await fetchAssetsByIds([...files.keys()], appId, signal);
		const byId = new Map<string, MediaAssetView>(
			rows.map((row) => [row.id, row]),
		);
		for (const [id, kind] of files) {
			const row = byId.get(id);
			if (row?.status !== "ready" || row.kind !== kind)
				return "A Register file is no longer available in this Project. I left your edits in place. You can keep editing your app.";
			const reason = assetUnavailableReason(row, platforms);
			if (reason)
				return `I couldn't restore the Register files. ${reason}. Your edits are unchanged.`;
		}
	} catch {
		return RETRY;
	}
}

// The header and keyboard shortcuts share one history cursor per document.
const checks = new WeakMap<BlueprintDocStore, AbortController>();
type RestoreTarget = ReadyHistoryStep | PendingIdentityMove;

/** Removing the last link frees a file for deletion, even in another tab.
 * A session's cached rows cannot prove the upload is still in the Project.
 * Run the usual write gate only for the exact step the person asked for.
 * For a step that waits in the move dialog, check on confirmation. */
export function useRegisterFileRestore() {
	const store = useContext(BlueprintDocContext);
	const session = useOptionalBuilderSessionApi();
	const canEdit = useContext(BlueprintEditableContext);
	const lookupCommitState = useLookupCommitState();
	const toast = useProjectToast();

	const guard = useMemo(() => {
		let request: AbortController | undefined;
		function run(target: RestoreTarget, commit: () => void) {
			if (!store) return;
			const state = store.getState();
			const pending = "batch" in target ? target : null;
			const { origin, history } = target;
			const start = session?.getState();
			if (pending && start?.pendingIdentityMove !== pending) return;
			const menus =
				"menus" in target ? target.menus : registerRestoreMenus(target.batch);
			if (menus.size === 0) return commit();
			const { doc, recordedHolds } = history ?? state;
			const current = () => {
				const live = store.getState();
				return (
					live.doc === doc &&
					live.recordedHolds === recordedHolds &&
					(!history ||
						((origin === "undo" || origin === "redo") &&
							live.currentHistoryRecord(origin) === history.recorded))
				);
			};
			const title =
				origin === "undo"
					? "Can't undo"
					: origin === "redo"
						? "Can't redo"
						: "Couldn't restore Register files";
			const retireStaleStep = () => {
				if (pending) start?.clearPendingIdentityMove();
				toast("warning", title, "Your app changed. You can try again.");
			};
			if (!current()) return retireStaleStep();
			// A history step already has its exact admitted candidate. Only a
			// non-history move needs a projection of its batch at confirmation.
			let candidate = history?.nextDoc;
			if (!candidate) {
				if (!pending) return;
				candidate = prepareMutationCandidate(
					doc,
					admitMutationBatch(pending.batch),
				).nextDoc;
			}
			const files = restoredUploads(doc, candidate, menus);
			if (files.size === 0) return commit();
			const admission = builderWriteAdmission({
				canEdit: canEdit && start?.canEdit === true,
				lookupCommitState,
				identityMovePending: start?.pendingIdentityMove !== pending,
			});
			if (!admission.ok) {
				toast("warning", title, admission.messages.join(" "));
				return;
			}
			if (
				!session ||
				!start?.appId ||
				start.appId !== doc.appId ||
				start.accessPhase !== "authorized"
			) {
				toast("warning", title, RETRY);
				return;
			}
			if (checks.get(store)?.signal.aborted === false) return;
			const controller = new AbortController();
			request = controller;
			checks.set(store, controller);
			// Even a temporary loss of edit access or cancellation of the
			// dialog retires this request. A new document or admission
			// context also invalidates the entire prepared step.
			const sameSession = () => {
				const live = session.getState();
				return (
					live.scopeEpoch === start.scopeEpoch &&
					live.projectId === start.projectId &&
					live.appId === start.appId &&
					live.accessPhase === "authorized" &&
					live.canEdit &&
					live.pendingIdentityMove === pending
				);
			};
			const { signal } = controller;
			const stillCurrent = () => {
				if (signal.aborted || !sameSession()) return false;
				if (current()) return true;
				controller.abort();
				// Release the write gate immediately, but only for this dialog.
				if (pending && history && sameSession()) retireStaleStep();
				return false;
			};
			const stopDoc = store.subscribe(stillCurrent);
			const stopSession = session.subscribe(() => {
				if (!sameSession()) controller.abort();
			});
			const platforms = declaredPlatforms(candidate);
			const check = checkFiles(files, platforms, start.appId, signal);
			void check.then((message) => {
				stopDoc();
				stopSession();
				if (checks.get(store) === controller) checks.delete(store);
				if (!stillCurrent()) return;
				if (message) {
					if (pending && history) start.clearPendingIdentityMove();
					toast("warning", title, message);
					return;
				}
				commit();
			});
		}
		return { run, cancel: () => request?.abort() };
	}, [store, session, canEdit, lookupCommitState, toast]);
	useLayoutEffect(() => guard.cancel, [guard]);
	return guard.run;
}
