"use client";

import { useContext, useLayoutEffect, useMemo } from "react";
import { fetchAssetsByIds } from "@/components/builder/media/mediaClient";
import { useProjectToast } from "@/lib/collab/useProjectToast";
import { builderWriteAdmission } from "@/lib/doc/builderWriteAdmission";
import { useLookupCommitState } from "@/lib/doc/lookupCommitContext";
import type { PendingIdentityMove } from "@/lib/doc/pendingIdentityMove";
import {
	BlueprintDocContext,
	type BlueprintDocStore,
	BlueprintEditableContext,
} from "@/lib/doc/provider";
import type { HistoryAction } from "@/lib/doc/store";
import type { Mutation } from "@/lib/doc/types";
import { isBuiltinIconRef } from "@/lib/domain/builtinIcons";
import { useOptionalBuilderSessionApi } from "@/lib/session/provider";

function restoredUploads(batch: readonly Mutation[]) {
	const files = new Map<string, "image" | "audio">();
	for (const edit of batch) {
		if (
			edit.kind !== "updateModule" ||
			edit.unusedRegisterFiles?.operation !== "restore"
		)
			continue;
		const { filesByCode } = edit.unusedRegisterFiles.saved;
		for (const { icon, audioLabel } of Object.values(filesByCode)) {
			if (icon && !isBuiltinIconRef(icon)) files.set(icon, "image");
			if (audioLabel) files.set(audioLabel, "audio");
		}
	}
	return files;
}

const RETRY =
	"I couldn't check the Register files. Your edits are unchanged. You can try again.";

async function checkFiles(
	files: ReadonlyMap<string, "image" | "audio">,
	appId: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	try {
		const rows = await fetchAssetsByIds([...files.keys()], appId, signal);
		const ready = new Map<string, string>();
		for (const row of rows) {
			if (row.status === "ready") ready.set(row.id, row.kind);
		}
		for (const [id, kind] of files) {
			if (ready.get(id) !== kind)
				return "A Register file is no longer available in this Project. I left your edits in place. You can keep editing your app.";
		}
	} catch {
		return RETRY;
	}
}

// The header and keyboard shortcuts share one history cursor per document.
const checks = new WeakMap<BlueprintDocStore, AbortController>();

/** Removing the last link frees a file for deletion, even in another tab.
 * A session's cached rows cannot prove the upload is still in the Project.
 * Run the usual write gate only for the exact step the person asked for.
 * A grouped step can also wait in the move dialog, so check again there. */
export function useRegisterFileRestore() {
	const store = useContext(BlueprintDocContext);
	const session = useOptionalBuilderSessionApi();
	const canEdit = useContext(BlueprintEditableContext);
	const lookupCommitState = useLookupCommitState();
	const toast = useProjectToast();

	const guard = useMemo(() => {
		let request: AbortController | undefined;
		function run(
			target: HistoryAction | PendingIdentityMove,
			commit: () => void,
		) {
			if (!store) return;
			const state = store.getState();
			const pending = typeof target === "string" ? null : target;
			const origin = typeof target === "string" ? target : target.origin;
			const readStep =
				origin === "undo"
					? state.undoBatch
					: origin === "redo"
						? state.redoBatch
						: undefined;
			const step = readStep?.();
			const batch = pending?.batch ?? step;
			if (!batch) return;
			const files = restoredUploads(batch);
			if (files.size === 0) return commit();

			const title =
				origin === "undo"
					? "Can't undo"
					: origin === "redo"
						? "Can't redo"
						: "Couldn't restore Register files";
			const start = session?.getState();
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
				start.appId !== state.appId ||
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
			// dialog retires this request. The caller reruns the commit gate.
			const stopDoc = store.subscribe(() => controller.abort());
			const stopSession = session.subscribe((current) => {
				if (
					current.scopeEpoch !== start.scopeEpoch ||
					current.projectId !== start.projectId ||
					current.appId !== start.appId ||
					current.accessPhase !== "authorized" ||
					!current.canEdit ||
					current.pendingIdentityMove !== pending
				)
					controller.abort();
			});
			void checkFiles(files, start.appId, controller.signal).then((message) => {
				stopDoc();
				stopSession();
				if (checks.get(store) === controller) checks.delete(store);
				if (controller.signal.aborted || step !== readStep?.()) return;
				if (message) {
					if (pending && readStep) start.clearPendingIdentityMove();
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
