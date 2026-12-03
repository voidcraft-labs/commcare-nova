/**
 * The submissions a Preview run's device holds until it syncs, which every
 * later signed opening of the run lays over the restore. The plausible
 * failures: an entry kept past a sync, another run's entries read as this
 * run's, or a long run losing its first submission.
 */
import { describe, expect, it } from "vitest";
import { createBuilderSessionStore } from "@/lib/session/store";

describe("a Preview run's unsynced submissions", () => {
	it("keeps each entry of its run once, in order, until the device syncs", () => {
		const store = createBuilderSessionStore();
		const run = store.getState().previewSessionId;
		store.getState().notePreviewSubmission(run, "first");
		store.getState().notePreviewSubmission(run, "second");
		store.getState().notePreviewSubmission(run, "first");
		expect(store.getState().previewUnsyncedEntries).toEqual({
			run,
			first: "first",
			last: "second",
		});
		store.getState().markPreviewDeviceSynced(Date.now());
		expect(store.getState().previewUnsyncedEntries).toBeUndefined();
		store.getState().notePreviewSubmission(run, "first");
		expect(store.getState().previewUnsyncedEntries).toBeUndefined();
		store.getState().notePreviewSubmission(run, "after-sync");
		expect(store.getState().previewUnsyncedEntries).toEqual({
			run,
			first: "after-sync",
			last: "after-sync",
		});
	});

	it("keeps a fixed-size receipt range for a long run", () => {
		const store = createBuilderSessionStore();
		store.getState().notePreviewSubmission("earlier-run", "old");
		store.getState().notePreviewSubmission("this-run", "new");
		expect(store.getState().previewUnsyncedEntries).toEqual({
			run: "this-run",
			first: "new",
			last: "new",
		});
		for (let i = 0; i < 65; i++)
			store.getState().notePreviewSubmission("this-run", `entry-${i}`);
		expect(store.getState().previewUnsyncedEntries).toEqual({
			run: "this-run",
			first: "new",
			last: "entry-64",
		});
	});
});
