// @vitest-environment happy-dom

import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, assert, expect, it, vi } from "vitest";
import { testMediaAssetId } from "@/__tests__/helpers/uuid";
import { ScrollRegistryProvider } from "@/components/builder/contexts/ScrollRegistryContext";
import * as mediaClient from "@/components/builder/media/mediaClient";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import {
	moveFixture,
	PATIENTS,
	REGISTRATION,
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
import type { Module } from "@/lib/domain";
import { builtinIconRef } from "@/lib/domain/builtinIcons";
import { useCanEdit } from "@/lib/session/hooks";
import {
	BuilderSessionProvider,
	useBuilderSessionApi,
} from "@/lib/session/provider";
import { toastStore } from "@/lib/ui/toastStore";
import { useUndoRedo } from "../builderActions";

const editor = { projectId: "clinic", role: "editor", canEdit: true };
const icon: mediaClient.MediaAssetView = {
	id: testMediaAssetId("register"),
	kind: "image",
	status: "ready",
	contentHash: "a".repeat(64),
	sizeBytes: 320,
	mimeType: "image/png",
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
	extension: ".mp3",
	originalFilename: "registrar.mp3",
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

function removedFiles(filesByCode: Saved["filesByCode"] = uploads) {
	const doc = moveFixture();
	doc.modules[PATIENTS].dormantRegistrationMedia = {
		formUuid: REGISTRATION,
		postSubmit: "case-list",
		filesByCode,
	};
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
		state().modules[PATIENTS].dormantRegistrationMedia?.filesByCode;
	function commit(edit: Mutation) {
		act(() => {
			expect(result.current.edits.commitMany([edit]).ok).toBe(true);
		});
	}
	const removal = removeUnusedRegisterFiles(state(), PATIENTS);
	assert(removal);
	commit(removal);
	expect(state().takeCommandBatches()).toEqual([[removal]]);
	expect(files()).toEqual({});
	const cleared = state();
	const inverse = cleared.undoBatch();
	assert(inverse);

	function expectUnchanged() {
		expect(state()).toBe(cleared);
		expect(state().undoBatch()).toEqual(inverse);
		expect(state().canRedo).toBe(false);
		expect(state().peekCommandBatches()).toEqual([]);
	}

	async function undoWith(reply: Response, whilePending?: () => void) {
		const held = Promise.withResolvers<Response>();
		fetcher.mockReturnValueOnce(held.promise);
		const start = lookups.mock.results.length;
		try {
			act(result.current.header.undo);
			expectUnchanged();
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
		undoWith,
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
	expect(request.searchParams.get("appId")).toBe(h.state().appId);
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

it("leaves a newer edit and its Undo step in place when the lookup finishes", async () => {
	const h = removedFiles();
	const before = h.state();
	const rename = { kind: "setAppName", name: "Clinics" } as const;
	await h.undoWith(page(icon, audio), () => h.commit(rename));
	expect(h.state().appName).toBe(rename.name);
	expect(h.state().modules[PATIENTS]).toEqual(before.modules[PATIENTS]);
	expect(h.state().undoBatch()).toEqual([
		{ kind: "setAppName", name: before.appName },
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
	const h = removedFiles(files);
	h.commit({ kind: "setAppName", name: "Clinics" });
	act(h.result.current.header.undo);
	expect(h.state().undoBatch()).toEqual(h.inverse);
	act(h.result.current.header.undo);
	expect(h.files()).toEqual(files);
	expect(h.fetcher).not.toHaveBeenCalled();
});
