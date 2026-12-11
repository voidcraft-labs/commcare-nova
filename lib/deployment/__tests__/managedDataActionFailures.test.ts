/**
 * Contract: an assignment review step and the start of a workbook upload
 * answer a refusal (the review or the upload is no longer what the person
 * chose, a storage limit, an ended sign-in) in its own words, and answer a
 * failure that refuses nothing (the database or CommCare HQ did not answer)
 * as one the person can try again, logged for Nova to look into. The
 * services behind each action are controlled here; their own refusals are
 * proven against Postgres in `managedLookupObservation.postgres.test.ts`.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { LookupError } from "@/lib/lookup/errors";
import { MANAGEMENT_REVIEW_MOVED } from "@/lib/publish/managedData";
import { LOOKUP_WORKBOOK_UPLOAD_UNAVAILABLE } from "../lookupWorkbookUploadAccess";
import {
	beginAssignedWorkbookReviewAction,
	beginLookupWorkbookUploadAction,
	confirmAssignedWorkbookReviewAction,
	inspectAssignedWorkbookReviewAction,
} from "../managedDataActions";
import { DeploymentSessionEndedError } from "../sessionManagementGrant";

const mocks = vi.hoisted(() => ({
	getSession: vi.fn(),
	resolveProjectAccess: vi.fn(),
	beginAssignedWorkbookReview: vi.fn(),
	inspectAssignedWorkbookReview: vi.fn(),
	confirmAssignedWorkbookReview: vi.fn(),
	lookupWorkbookUploadAccess: vi.fn(),
	beginLookupWorkbookUpload: vi.fn(),
	logError: vi.fn(),
}));

vi.mock("@/lib/auth-utils", () => ({ getSession: mocks.getSession }));
vi.mock("@/lib/db/appAccess", async (original) => ({
	...(await original<typeof import("@/lib/db/appAccess")>()),
	resolveProjectAccess: mocks.resolveProjectAccess,
}));
vi.mock("../assignedLookupPublishReview", async (original) => ({
	...(await original<typeof import("../assignedLookupPublishReview")>()),
	beginAssignedWorkbookReview: mocks.beginAssignedWorkbookReview,
	inspectAssignedWorkbookReview: mocks.inspectAssignedWorkbookReview,
	confirmAssignedWorkbookReview: mocks.confirmAssignedWorkbookReview,
}));
vi.mock("../lookupWorkbookUploadAccess", async (original) => ({
	...(await original<typeof import("../lookupWorkbookUploadAccess")>()),
	lookupWorkbookUploadAccess: mocks.lookupWorkbookUploadAccess,
}));
vi.mock("@/lib/lookup/workbookUpload/store", () => ({
	beginLookupWorkbookUpload: mocks.beginLookupWorkbookUpload,
}));
vi.mock("@/lib/logger", () => ({
	log: { error: mocks.logError, warn: vi.fn(), info: vi.fn() },
}));

const PROJECT_ID = "project-1";
const TABLE_ID = "019b0000-0000-7000-8000-000000000001";
const REVIEW_ID = "6f1c2b9e-8a3d-4c5e-9f00-1a2b3c4d5e6f";
const UPLOAD_ID = "7a1c2b9e-8a3d-4c5e-9f00-1a2b3c4d5e6f";
const TARGET = {
	server: "production",
	domain: "demo",
	tag: "services",
	remoteId: "a".repeat(32),
};
const SELECTION = { server: "production", domain: "demo", reviewId: REVIEW_ID };
const DIGEST = "b".repeat(64);

/** Each action and the service call behind it. */
const steps = [
	{
		name: "starting an assignment review",
		service: mocks.beginAssignedWorkbookReview,
		run: () => beginAssignedWorkbookReviewAction(PROJECT_ID, TABLE_ID, TARGET),
		tryAgain: "Nova couldn't start this review. You can try again.",
		moved: MANAGEMENT_REVIEW_MOVED,
	},
	{
		name: "checking an assignment workbook",
		service: mocks.inspectAssignedWorkbookReview,
		run: () =>
			inspectAssignedWorkbookReviewAction(PROJECT_ID, TABLE_ID, SELECTION, {
				uploadId: UPLOAD_ID,
				confirmedCurrentWorkbook: true,
			}),
		tryAgain: "Nova couldn't check this workbook. You can try again.",
		moved: MANAGEMENT_REVIEW_MOVED,
	},
	{
		name: "confirming an assignment review",
		service: mocks.confirmAssignedWorkbookReview,
		run: () =>
			confirmAssignedWorkbookReviewAction(
				PROJECT_ID,
				TABLE_ID,
				SELECTION,
				DIGEST,
			),
		tryAgain: "Nova couldn't save this review. You can try again.",
		moved: MANAGEMENT_REVIEW_MOVED,
	},
	{
		name: "starting a workbook upload",
		service: mocks.beginLookupWorkbookUpload,
		run: () =>
			beginLookupWorkbookUploadAction(
				PROJECT_ID,
				TABLE_ID,
				{ purpose: "publish", review: REVIEW_ID },
				1024,
			),
		tryAgain: "Nova couldn't start sending this workbook. You can try again.",
		moved: LOOKUP_WORKBOOK_UPLOAD_UNAVAILABLE,
	},
] as const;

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getSession.mockResolvedValue({
		user: { id: "user-1" },
		session: { id: "session-1" },
	});
	mocks.resolveProjectAccess.mockResolvedValue({
		projectId: PROJECT_ID,
		role: "editor",
	});
	mocks.lookupWorkbookUploadAccess.mockReturnValue({ granted: "publish" });
});

describe.each(steps)("$name", (step) => {
	it("answers a failure that refuses nothing as one to try again, and logs it", async () => {
		const failure = new Error("connection reset");
		step.service.mockRejectedValue(failure);

		await expect(step.run()).resolves.toEqual({
			ok: false,
			message: step.tryAgain,
		});
		expect(mocks.logError).toHaveBeenCalledWith(expect.any(String), failure, {
			projectId: PROJECT_ID,
			tableId: TABLE_ID,
		});
	});

	it("answers a store's refusal as the review or upload having moved", async () => {
		step.service.mockRejectedValue(
			new LookupError("conflict", "The table changed."),
		);

		const answer = await step.run();
		// Confirming answers a conflict in the store's own words.
		expect(answer).toEqual({
			ok: false,
			message:
				step.service === mocks.confirmAssignedWorkbookReview
					? "The table changed."
					: step.moved,
		});
		expect(mocks.logError).not.toHaveBeenCalled();
	});
});

it.each(steps.slice(0, 3))(
	"$name answers an ended sign-in in its own words",
	async (step) => {
		step.service.mockRejectedValue(new DeploymentSessionEndedError());

		await expect(step.run()).resolves.toEqual({
			ok: false,
			message: "Your sign-in has ended. Sign in again to continue.",
		});
		expect(mocks.logError).not.toHaveBeenCalled();
	},
);
