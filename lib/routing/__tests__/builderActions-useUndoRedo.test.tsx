// @vitest-environment happy-dom

import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, assert, expect, it, vi } from "vitest";
import { testMediaAssetId } from "@/__tests__/helpers/uuid";
import { ScrollRegistryProvider } from "@/components/builder/contexts/ScrollRegistryContext";
import * as mediaClient from "@/components/builder/media/mediaClient";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import {
	COMPUTED_REMARK,
	commitWithMoves,
	FOLLOWUP,
	foldPublish,
	ownHold,
	ownOf,
	publishedDoc,
	read,
	recordCurrentHolds,
	setRemark,
} from "@/lib/doc/__tests__/heldHistoryFixture";
import {
	moveFixture,
	PATIENTS,
	REGISTRATION,
	verdict,
} from "@/lib/doc/__tests__/placementMoveFixture";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { useBlueprintDocApi } from "@/lib/doc/hooks/useBlueprintDoc";
import { useBlueprintMutations } from "@/lib/doc/hooks/useBlueprintMutations";
import {
	BlueprintDocProvider,
	BlueprintEditableContext,
} from "@/lib/doc/provider";
import type { Mutation } from "@/lib/doc/types";
import { removeUnusedRegisterFiles } from "@/lib/doc/unusedRegisterFiles";
import type { BlueprintDoc, Module } from "@/lib/domain";
import { builtinIconRef } from "@/lib/domain/builtinIcons";
import { useCanEdit } from "@/lib/session/hooks";
import {
	BuilderSessionProvider,
	useBuilderSessionApi,
} from "@/lib/session/provider";
import { toastStore } from "@/lib/ui/toastStore";
import { useUndoRedo } from "../builderActions";
import { useRegisterFileRestore } from "../useRegisterFileRestore";

const editor = { projectId: "clinic", role: "editor", canEdit: true };
const icon: mediaClient.MediaAssetView = {
	id: testMediaAssetId("register"),
	kind: "image",
	status: "ready",
	contentHash: "a".repeat(64),
	sizeBytes: 320,
	mimeType: "image/png",
	mediaFormat: "png",
	formatLabel: "PNG",
	playsOn: ["web-apps", "android"],
	extension: ".png",
	originalFilename: "register.png",
	createdAt: "2026-10-01T00:00:00Z",
};
const audio: mediaClient.MediaAssetView = {
	...icon,
	id: testMediaAssetId("spoken-label"),
	kind: "audio",
	contentHash: "b".repeat(64),
	mimeType: "audio/mpeg",
	mediaFormat: "mp3",
	formatLabel: "MP3",
	extension: ".mp3",
	originalFilename: "registrar.mp3",
};
const amr: mediaClient.MediaAssetView = {
	...audio,
	id: testMediaAssetId("android-spoken-label"),
	contentHash: "c".repeat(64),
	mimeType: "audio/amr",
	mediaFormat: "amr",
	formatLabel: "AMR",
	playsOn: ["android"],
	extension: ".amr",
	originalFilename: "registrar.amr",
};
const uploads = { en: { icon: icon.id }, es: { audioLabel: audio.id } };
const page = (...assets: mediaClient.MediaAssetView[]) =>
	Response.json({ assets, nextCursor: null });

afterEach(() => {
	vi.restoreAllMocks();
	toastStore.clear();
});

function EditAccess({ children }: { children: ReactNode }) {
	const canEdit = useCanEdit();
	return (
		<BlueprintEditableContext value={canEdit}>
			{children}
		</BlueprintEditableContext>
	);
}

type Saved = NonNullable<Module["dormantRegistrationMedia"]>;

function removedFiles({
	doc: base = moveFixture(),
	filesByCode = uploads,
	grouped = [],
}: {
	doc?: BlueprintDoc;
	filesByCode?: Saved["filesByCode"];
	grouped?: Mutation[];
} = {}) {
	const doc = editDoc(base, (draft) => {
		draft.modules[PATIENTS].dormantRegistrationMedia = {
			formUuid: REGISTRATION,
			postSubmit: "case-list",
			filesByCode,
		};
	});
	assertAdmittedDoc(doc);
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValue(new Error("Unexpected file request"));
	// Observe the actual adapter's promise so even an ignored reply is joined.
	const lookups = vi.spyOn(mediaClient, "fetchAssetsByIds");
	const { result, unmount } = renderHook(
		() => ({
			header: useUndoRedo(),
			shortcuts: useUndoRedo(),
			checkRestore: useRegisterFileRestore(),
			edits: useBlueprintMutations().inline,
			store: useBlueprintDocApi(),
			session: useBuilderSessionApi(),
		}),
		{
			wrapper: ({ children }) => (
				<BlueprintDocProvider initialDoc={toPersistableDoc(doc)}>
					<BuilderSessionProvider init={{ ...editor, appId: doc.appId }}>
						<EditAccess>
							<ScrollRegistryProvider>{children}</ScrollRegistryProvider>
						</EditAccess>
					</BuilderSessionProvider>
				</BlueprintDocProvider>
			),
		},
	);
	const { store, session } = result.current;
	const state = store.getState;
	const files = () =>
		state().doc.modules[PATIENTS].dormantRegistrationMedia?.filesByCode;
	function commit(...edits: Mutation[]) {
		act(() => {
			expect(result.current.edits.commitMany(edits)).toEqual({ ok: true });
		});
	}
	const removal = removeUnusedRegisterFiles(state().doc, PATIENTS);
	assert(removal);
	act(() => {
		recordCurrentHolds(store);
		commitWithMoves(store, [removal, ...grouped]);
	});
	const [queued] = state().takeCommandBatches();
	expect(queued.filter((edit) => edit.kind !== "holdPlacements")).toEqual([
		removal,
		...grouped,
	]);
	if (state().doc.forms[REGISTRATION]) expect(files()).toEqual({});
	const cleared = state();
	const inverse = cleared.currentHistoryRecord("undo");
	assert(inverse);

	function expectUnchanged(before = cleared) {
		expect(state()).toBe(before);
		expect(state().currentHistoryRecord("undo")).toBe(inverse);
		expect(state().canRedo).toBe(false);
		expect(state().peekCommandBatches()).toEqual([]);
	}

	async function checkWith(
		reply: Response,
		run: () => void,
		whilePending?: () => void,
	) {
		const held = Promise.withResolvers<Response>();
		fetcher.mockReturnValueOnce(held.promise);
		const start = lookups.mock.results.length;
		const before = state();
		try {
			act(run);
			expectUnchanged(before);
			expect(fetcher).toHaveBeenCalledTimes(start + 1);
			whilePending?.();
		} finally {
			await act(async () => {
				held.resolve(reply);
				for (const { value } of lookups.mock.results.slice(start)) {
					if (reply.ok) await value;
					else await expect(value).rejects.toThrow();
				}
			});
		}
	}

	return {
		result,
		unmount,
		state,
		session,
		fetcher,
		commit,
		files,
		inverse,
		removal,
		checkWith,
		undoWith: (reply: Response, whilePending?: () => void) =>
			checkWith(reply, result.current.header.undo, whilePending),
		expectUnchanged,
	};
}

it("keeps Undo and autosave untouched when a cached spoken label has been deleted", async () => {
	const h = removedFiles();
	act(() => h.session.getState().recordAssetMeta([icon, audio]));
	await h.undoWith(page(icon));
	const [url, init] = h.fetcher.mock.calls[0];
	const request = new URL(String(url), "https://nova.example");
	expect(request.pathname).toBe("/api/media/library");
	expect(request.searchParams.get("appId")).toBe(h.state().doc.appId);
	expect(request.searchParams.getAll("id").sort()).toEqual(
		[icon.id, audio.id].sort(),
	);
	expect(init?.cache).toBe("no-store");
	h.expectUnchanged();
	expect(toastStore.toasts).toMatchObject([
		{
			severity: "warning",
			message: expect.stringContaining("no longer available"),
		},
	]);
});

it("can retry a failed lookup and restores exactly once across shortcuts and the header", async () => {
	const h = removedFiles();
	await h.undoWith(Response.json({ error: "Offline" }, { status: 503 }));
	h.expectUnchanged();
	expect(toastStore.toasts).toMatchObject([
		{ severity: "warning", message: expect.stringContaining("try again") },
	]);

	await h.undoWith(page(audio, icon), () => {
		act(h.result.current.shortcuts.undo);
		h.expectUnchanged();
	});
	expect(h.fetcher).toHaveBeenCalledTimes(2);
	expect(h.files()).toEqual(uploads);
	expect(h.state().takeCommandBatches()).toEqual([h.inverse]);
	expect(h.state().canUndo).toBe(false);
	act(h.result.current.header.redo);
	expect(h.state().takeCommandBatches()).toEqual([[h.removal]]);
	expect(h.fetcher).toHaveBeenCalledTimes(2);
});

it("checks the entire Register setting restored with a removed form", async () => {
	const h = removedFiles({
		grouped: [{ kind: "removeForm", uuid: REGISTRATION }],
	});
	expect(h.state().doc.forms[REGISTRATION]).toBeUndefined();
	expect(h.files()).toBeUndefined();
	// Removing the form dropped its setting. The inverse restores the block
	// through a module patch instead of the dedicated file edit.
	const patch = h.inverse.find((edit) => edit.kind === "updateModule");
	expect(patch).toMatchObject({
		uuid: PATIENTS,
		patch: { dormantRegistrationMedia: { filesByCode: uploads } },
	});
	await h.undoWith(page(icon));
	h.expectUnchanged();
	await h.undoWith(page(icon, audio));
	expect(h.state().doc.forms[REGISTRATION]).toBeDefined();
	expect(h.files()).toEqual(uploads);
	expect(h.state().takeCommandBatches()).toEqual([h.inverse]);
});

const addWebApps: Mutation = {
	kind: "setAppSettings",
	settings: { runsOnlyOn: null },
};
const amrLabel = { es: { audioLabel: amr.id } };
function removedAndroidLabel(...grouped: Mutation[]) {
	const doc = editDoc(moveFixture(), (draft) => {
		draft.appSettings.runsOnlyOn = "android";
	});
	return removedFiles({ doc, filesByCode: amrLabel, grouped });
}

it("refuses to restore a ready AMR label after a peer adds Web Apps", async () => {
	const h = removedAndroidLabel();
	const peer = verdict(h.state().doc, [addWebApps]);
	assert(peer.ok);
	act(() => {
		h.state().beginRemoteApply();
		try {
			h.state().commitDoc(peer.nextDoc, peer.mutations);
		} finally {
			h.state().endRemoteApply();
		}
	});
	const both = h.state();
	expect(both.doc.appSettings.runsOnlyOn).toBeUndefined();
	await h.undoWith(page(amr));
	h.expectUnchanged(both);
	expect(toastStore.toasts).toMatchObject([
		{ severity: "warning", message: expect.stringMatching(/Web Apps.*AMR/) },
	]);
});

it("restores the same AMR label when Undo also returns to Android only", async () => {
	const h = removedAndroidLabel(addWebApps);
	expect(h.state().doc.appSettings.runsOnlyOn).toBeUndefined();
	await h.undoWith(page(amr));
	expect(h.state().doc.appSettings.runsOnlyOn).toBe("android");
	expect(h.files()).toEqual(amrLabel);
	expect(h.state().takeCommandBatches()).toEqual([h.inverse]);
});

it("restores files while keeping the placement a later publish recorded", async () => {
	const doc = publishedDoc();
	const h = removedFiles({
		doc,
		grouped: [setRemark(doc, COMPUTED_REMARK)],
	});
	const moved = ownHold(h.state().doc);
	expect(moved).not.toEqual(ownHold(doc));
	act(() => recordCurrentHolds(h.result.current.store));
	const step = h.state().historyStepBatch("undo");
	assert(step?.droppedHoldChange);
	expect(step.batch).not.toBe(h.inverse);
	await h.undoWith(page(icon, audio));
	expect(h.files()).toEqual(uploads);
	expect(ownHold(h.state().doc)).toEqual(moved);
	expect(h.state().takeCommandBatches()).toEqual([step.batch]);
});

function waitingForMove() {
	const doc = moveFixture();
	const computed = verdict(doc, [setRemark(doc, COMPUTED_REMARK)]);
	assert(computed.ok);
	const h = removedFiles({
		doc: computed.nextDoc,
		grouped: [setRemark(doc, read("remark"))],
	});
	// A publish records the direct write in Case Management. Undo would
	// restore the calculation, which must move to Save to Case.
	act(() => {
		foldPublish(h.result.current.store, [
			{
				target: "case-operation",
				formUuid: FOLLOWUP,
				operationUuid: ownOf(doc),
				placement: { kind: "basic", slot: "own" },
			},
		]);
	});
	const published = h.state();
	act(h.result.current.header.undo);
	const pending = h.session.getState().pendingIdentityMove;
	assert(pending?.origin === "undo");
	h.expectUnchanged(published);
	expect(h.fetcher).not.toHaveBeenCalled();
	const confirm = () => {
		const { checkRestore, edits } = h.result.current;
		checkRestore(pending, () => {
			edits.commitStated(pending.batch, pending.origin);
		});
	};
	return { ...h, confirm, published };
}

it("checks for deletion at confirmation when Undo would also move published answers", async () => {
	const h = waitingForMove();
	await h.checkWith(page(icon), h.confirm);
	expect(h.session.getState().pendingIdentityMove).toBeNull();
	h.expectUnchanged(h.published);
});

it.each(["history", "recording"])(
	"discards a stale confirmation when only the %s changes",
	(change) => {
		const h = waitingForMove();
		act(() => {
			if (change === "history") h.state().clearHistory();
			else recordCurrentHolds(h.result.current.store);
		});
		const before = h.state();
		expect(before.doc).toBe(h.published.doc);
		act(h.confirm);
		expect(h.session.getState().pendingIdentityMove).toBeNull();
		expect(h.fetcher).not.toHaveBeenCalled();
		expect(h.state()).toBe(before);
		expect(h.state().peekCommandBatches()).toEqual([]);
	},
);

it("releases a stale Undo dialog during the lookup without closing its replacement", async () => {
	const h = waitingForMove();
	let refreshed = h.published;
	let replacement = h.session.getState().pendingIdentityMove;
	await h.checkWith(page(icon, audio), h.confirm, () => {
		act(() => recordCurrentHolds(h.result.current.store));
		refreshed = h.state();
		expect(refreshed.doc).toBe(h.published.doc);
		expect(h.session.getState().pendingIdentityMove).toBeNull();
		act(h.result.current.header.undo);
		replacement = h.session.getState().pendingIdentityMove;
		expect(replacement?.origin).toBe("undo");
	});
	h.expectUnchanged(refreshed);
	expect(h.session.getState().pendingIdentityMove).toBe(replacement);
	expect(toastStore.toasts).toMatchObject([
		{ severity: "warning", message: expect.stringContaining("app changed") },
	]);
});

it("leaves a pending change unapplied after the dialog is cancelled", async () => {
	const h = waitingForMove();
	await h.checkWith(page(icon, audio), h.confirm, () => {
		act(h.session.getState().clearPendingIdentityMove);
	});
	h.expectUnchanged(h.published);
	expect(h.session.getState().pendingIdentityMove).toBeNull();
	expect(toastStore.toasts).toEqual([]);
});

it("leaves a newer edit and its Undo step in place when the lookup finishes", async () => {
	const h = removedFiles();
	const before = h.state();
	const rename = { kind: "setAppName", name: "Clinics" } as const;
	await h.undoWith(page(icon, audio), () => h.commit(rename));
	expect(h.state().doc.appName).toBe(rename.name);
	expect(h.state().doc.modules[PATIENTS]).toEqual(before.doc.modules[PATIENTS]);
	expect(h.state().currentHistoryRecord("undo")).toEqual([
		{ kind: "setAppName", name: before.doc.appName },
	]);
	expect(h.state().peekCommandBatches()).toEqual([[rename]]);
});

it.each(["viewer", "refreshed access", "unmount"])(
	"ignores a late successful reply after %s",
	async (change) => {
		const h = removedFiles();
		await h.undoWith(page(icon, audio), () => {
			if (change === "unmount") {
				h.unmount();
				expect(h.fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
				return;
			}
			act(() => {
				const session = h.session.getState();
				if (change === "viewer") {
					session.applyAccessSnapshot({
						...editor,
						role: "viewer",
						canEdit: false,
					});
				} else {
					session.beginAccessRefresh();
					session.resetProjectScope();
					session.applyAccessSnapshot(editor);
				}
			});
		});
		h.expectUnchanged();
		expect(toastStore.toasts).toEqual([]);
	},
);

it("undoes ordinary edits and restores built-in icons synchronously without a file request", () => {
	const files = { en: { icon: builtinIconRef("register") } };
	const h = removedFiles({ filesByCode: files });
	h.commit({ kind: "setAppName", name: "Clinics" });
	act(h.result.current.header.undo);
	expect(h.state().currentHistoryRecord("undo")).toBe(h.inverse);
	act(h.result.current.header.undo);
	expect(h.files()).toEqual(files);
	expect(h.fetcher).not.toHaveBeenCalled();
});
