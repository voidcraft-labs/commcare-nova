/**
 * The submissions a Preview run's device holds until it syncs, which every
 * later signed opening of the run lays over the restore. The plausible
 * failures: an entry kept past a sync, another run's entries read as this
 * run's, or a long run losing its first submission.
 */
import { describe, expect, it } from "vitest";
import { createBuilderSessionStore } from "@/lib/session/store";

describe("a Preview run's unsynced submissions", () => {
	it("uses receipt order when responses arrive out of order", () => {
		const { getState } = createBuilderSessionStore();
		const {
			previewSessionId: run,
			previewJournalGeneration: generation,
			notePreviewSubmission,
		} = getState();
		notePreviewSubmission(run, generation, "later", {
			order: "2",
			hasCaseAliases: true,
		});
		notePreviewSubmission(run, generation, "earlier", {
			order: "1",
			hasCaseAliases: true,
		});
		expect(getState().previewUnsyncedEntries).toEqual({
			run,
			generation,
			last: "later",
			order: "2",
			hasCaseAliases: true,
		});
	});

	it("starts a fresh journal at Sync and ignores unacknowledged pre-Sync replies", () => {
		const { getState } = createBuilderSessionStore();
		const {
			previewSessionId: run,
			previewJournalGeneration: generation,
			notePreviewSubmission,
		} = getState();
		notePreviewSubmission(run, generation, "before-sync", { order: "31" });
		getState().markPreviewDeviceSynced(Date.now());
		const fresh = getState().previewJournalGeneration;
		expect(fresh).not.toBe(generation);
		notePreviewSubmission(run, generation, "late-reply", {
			order: "32",
			hasCaseAliases: true,
		});
		expect(getState().previewUnsyncedEntries).toBeUndefined();
		notePreviewSubmission(run, fresh, "after-sync", { order: "1" });
		expect(getState().previewUnsyncedEntries).toEqual({
			run,
			generation: fresh,
			last: "after-sync",
			order: "1",
		});
	});
});
