"use server";

import { z } from "zod";
import { getSession } from "@/lib/auth-utils";
import { COMMCARE_SERVER_IDS, COMMCARE_SERVERS } from "@/lib/commcare/servers";
import {
	AppAccessError,
	resolveAppScope,
	resolveProjectAccess,
} from "@/lib/db/appAccess";
import { lookupTableIdSchema } from "@/lib/domain/lookupIds";
import { log } from "@/lib/logger";
import { LookupError } from "@/lib/lookup/errors";
import type { LookupScope } from "@/lib/lookup/types";
import { lookupWorkbookPartBytes } from "@/lib/lookup/workbookUpload/limits";
import {
	appendLookupWorkbookUpload,
	beginLookupWorkbookUpload,
} from "@/lib/lookup/workbookUpload/store";
import { OrganizationError } from "@/lib/organization/errors";
import type { OrganizationScope } from "@/lib/organization/types";
import {
	HQ_WORKBOOK_DOWNLOAD_NOT_CONFIRMED,
	MANAGEMENT_REVIEW_MOVED,
} from "@/lib/publish/managedData";
import {
	assignedWorkbookReviewTargets,
	assignedWorkbookUploadAccess,
	assignmentReviewTargetSchema,
	beginAssignedWorkbookReview,
	confirmAssignedWorkbookReview,
	inspectAssignedWorkbookReview,
} from "./assignedLookupPublishReview";
import { scopedSourceWorkbookUpload } from "./assignedSourceTransfer";
import { LookupWorkbookCheckPausedError } from "./largeLookupWorkbookObservation";
import {
	type LookupRewriteTarget,
	pendingLookupRewrites,
	startLookupRewrite,
} from "./lookupJsonCoordination";
import {
	interruptedLookupCreates,
	type LookupCreateSelection,
	recoverLookupCreate,
} from "./lookupJsonRecovery";
import {
	beginLookupHandBackWorkbookReview,
	beginLookupTakeoverWorkbookReview,
	LOOKUP_TABLE_NOT_FOUND,
	letHqManageLookupTable,
	type ManagedPlacesOutcome,
	type ManagedTableOutcome,
	manageLookupTableInNova,
	readHqTableSourcesView,
	readManagedLookupTableView,
	readManagedPlacesView,
	refreshManagedLookupTable,
	refreshManagedPlaces,
	reviewUseHqTable,
	takeHqTableForLookupTable,
	takeoverWorkbookUploadAccess,
} from "./managedData";
import { sourceWorkbookBytes } from "./managedLookupObservation";
import {
	handBackWorkbookUploadAccess,
	sourceWorkbookInspectionAccess,
} from "./reviewSourceLookupWorkbook";
import {
	reviewSeparateTable,
	type SeparateTableOutcome,
	separateLookupTable,
} from "./separateTable";
import { DeploymentSessionEndedError } from "./sessionManagementGrant";

/**
 * The browser boundary for data CommCare HQ manages: a lookup table's
 * refresh, Manage in Nova and the hand-back, the table page's view, and the
 * places' refresh and view.
 *
 * Every action takes plain JSON (a Project id and a table id, or an app id,
 * and for a change of who manages a table the review digest the table's view
 * answered), authenticates, and resolves the Project freshly from the id it
 * was given,
 * never the person's active Project, so a stale tab acts on the Project it
 * shows. The scope is built here from what that resolution read; the
 * services decide the capability each action needs, and read the member's
 * role again on the transaction that writes. A caller with no
 * session, or no role in that Project, finds nothing there, as for a table
 * or an app that is not there.
 */

const projectIdSchema = z.string().trim().min(1).max(255);
const appIdSchema = z.string().trim().min(1).max(255);
const reviewDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** The sentence `lib/organization`'s actions give an app the caller cannot reach. */
const APP_NOT_AVAILABLE =
	"That app isn't available. It may have been deleted, or you may not have access to it.";

/** The scope a lookup action runs under, or null where the caller has none in that Project. */
async function lookupScopeFor(
	projectIdInput: unknown,
	tableIdInput: unknown,
): Promise<{
	readonly scope: LookupScope;
	readonly sessionId: string;
	readonly tableId: ReturnType<typeof lookupTableIdSchema.parse>;
} | null> {
	const projectId = projectIdSchema.safeParse(projectIdInput);
	const tableId = lookupTableIdSchema.safeParse(tableIdInput);
	if (!projectId.success || !tableId.success) return null;
	const session = await getSession();
	if (session === null) return null;
	try {
		const access = await resolveProjectAccess(
			session.user.id,
			projectId.data,
			"view",
		);
		return {
			sessionId: session.session.id,
			scope: {
				projectId: access.projectId,
				actorId: session.user.id,
				role: access.role,
			},
			tableId: tableId.data,
		};
	} catch (error) {
		if (error instanceof AppAccessError) return null;
		throw error;
	}
}

/** The scope a places action runs under, or null where the caller cannot see the app. */
async function organizationScopeFor(
	appIdInput: unknown,
): Promise<OrganizationScope | null> {
	const appId = appIdSchema.safeParse(appIdInput);
	if (!appId.success) return null;
	const session = await getSession();
	if (session === null) return null;
	try {
		const access = await resolveAppScope(appId.data, session.user.id, "view");
		return {
			appId: appId.data,
			projectId: access.projectId,
			role: access.role,
			actorUserId: session.user.id,
		};
	} catch (error) {
		if (error instanceof AppAccessError) return null;
		throw error;
	}
}

const TABLE_NOT_FOUND: ManagedTableOutcome = {
	ok: false,
	reason: "not-found",
	message: LOOKUP_TABLE_NOT_FOUND,
};

/** Run one table action, logging a fault the person can do nothing about before it propagates. */
async function tableAction(
	name: string,
	projectId: unknown,
	tableId: unknown,
	run: (
		scope: LookupScope,
		tableId: ReturnType<typeof lookupTableIdSchema.parse>,
		sessionId: string,
	) => Promise<ManagedTableOutcome>,
): Promise<ManagedTableOutcome> {
	const resolved = await lookupScopeFor(projectId, tableId);
	if (resolved === null) return TABLE_NOT_FOUND;
	try {
		return await run(resolved.scope, resolved.tableId, resolved.sessionId);
	} catch (error) {
		log.error(`[deployment/managed-data] ${name} failed`, error, {
			projectId: resolved.scope.projectId,
			tableId: resolved.tableId,
		});
		throw error;
	}
}

export async function refreshManagedLookupTableAction(
	projectId: string,
	tableId: string,
): Promise<ManagedTableOutcome> {
	return tableAction("refresh", projectId, tableId, (scope, id, sessionId) =>
		refreshManagedLookupTable(scope, id, { kind: "session", sessionId }),
	);
}

/** The review digest a confirmation carries back, or null where it is no digest. */
function parsedReviewDigest(input: unknown): string | null {
	const parsed = reviewDigestSchema.safeParse(input);
	return parsed.success ? parsed.data : null;
}

/** The answer to a confirmation that carried no digest the view gave. */
const REVIEW_NOT_READ: ManagedTableOutcome = {
	ok: false,
	reason: "review-moved",
	message: MANAGEMENT_REVIEW_MOVED,
};

export async function beginLookupTakeoverWorkbookReviewAction(
	projectId: string,
	tableId: string,
	reviewDigest: string,
	restart = false,
) {
	const digest = parsedReviewDigest(reviewDigest);
	if (digest === null)
		return { ok: false as const, message: MANAGEMENT_REVIEW_MOVED };
	const resolved = await lookupScopeFor(projectId, tableId);
	if (!resolved) return { ok: false as const, message: LOOKUP_TABLE_NOT_FOUND };
	return beginLookupTakeoverWorkbookReview(
		resolved.scope,
		resolved.tableId,
		digest,
		{
			kind: "session",
			sessionId: resolved.sessionId,
		},
		restart,
	);
}

export async function manageLookupTableInNovaAction(
	projectId: string,
	tableId: string,
	reviewDigest: string,
	form?: FormData,
): Promise<ManagedTableOutcome> {
	const digest = parsedReviewDigest(reviewDigest);
	if (digest === null) return REVIEW_NOT_READ;
	return tableAction(
		"manage in Nova",
		projectId,
		tableId,
		async (scope, id, sessionId) => {
			let workbook: Parameters<typeof manageLookupTableInNova>[4];
			if (form) {
				const selected = await submittedLookupWorkbook(form);
				const token = form.get("sourceReviewToken");
				if (!selected)
					return {
						...workbookUploadUnavailable,
						reason: "unsupported",
					} as const;
				if (typeof token !== "string" || token.length > 2048)
					return {
						ok: false,
						reason: "review-moved",
						message: MANAGEMENT_REVIEW_MOVED,
					} as const;
				workbook = {
					...(Buffer.isBuffer(selected) ? { bytes: selected } : selected),
					reviewToken: token,
					downloadedDuringReview:
						form.get("confirmedCurrentWorkbook") === "true",
				};
			}
			return manageLookupTableInNova(
				scope,
				id,
				digest,
				{
					kind: "session",
					sessionId,
				},
				workbook,
			);
		},
	);
}

export async function beginLookupHandBackWorkbookReviewAction(
	projectId: string,
	tableId: string,
	reviewDigest: string,
	restart = false,
) {
	const digest = parsedReviewDigest(reviewDigest);
	const resolved = digest && (await lookupScopeFor(projectId, tableId));
	if (!resolved || !digest)
		return { ok: false as const, message: MANAGEMENT_REVIEW_MOVED };
	return beginLookupHandBackWorkbookReview(
		resolved.scope,
		resolved.tableId,
		digest,
		{ kind: "session", sessionId: resolved.sessionId },
		restart,
	);
}

export async function letHqManageLookupTableAction(
	projectId: string,
	tableId: string,
	reviewDigest: string,
	form?: FormData,
): Promise<ManagedTableOutcome> {
	const digest = parsedReviewDigest(reviewDigest);
	if (digest === null) return REVIEW_NOT_READ;
	return tableAction(
		"hand back",
		projectId,
		tableId,
		async (scope, id, sessionId) => {
			let workbook: Parameters<typeof letHqManageLookupTable>[4];
			if (form) {
				const selected = await submittedLookupWorkbook(form);
				const reviewToken = form.get("sourceReviewToken");
				if (
					!selected ||
					typeof reviewToken !== "string" ||
					reviewToken.length > 2048
				)
					return REVIEW_NOT_READ;
				workbook = {
					...(Buffer.isBuffer(selected) ? { bytes: selected } : selected),
					reviewToken,
					downloadedDuringReview:
						form.get("confirmedCurrentWorkbook") === "true",
				};
			}
			return letHqManageLookupTable(
				scope,
				id,
				digest,
				{ kind: "session", sessionId },
				workbook,
			);
		},
	);
}

export async function readManagedLookupTableViewAction(
	projectId: string,
	tableId: string,
): Promise<Awaited<ReturnType<typeof readManagedLookupTableView>>> {
	const resolved = await lookupScopeFor(projectId, tableId);
	if (resolved === null) return null;
	return readManagedLookupTableView(resolved.scope, resolved.tableId, {
		kind: "session",
		sessionId: resolved.sessionId,
	});
}

export async function refreshManagedPlacesAction(
	appId: string,
): Promise<ManagedPlacesOutcome> {
	const scope = await organizationScopeFor(appId);
	if (scope === null) {
		return { ok: false, reason: "not-found", message: APP_NOT_AVAILABLE };
	}
	try {
		return await refreshManagedPlaces(scope);
	} catch (error) {
		if (error instanceof OrganizationError && error.code === "not_found") {
			return { ok: false, reason: "not-found", message: error.message };
		}
		log.error("[deployment/managed-data] places refresh failed", error, {
			appId: scope.appId,
		});
		throw error;
	}
}

export async function readManagedPlacesViewAction(
	appId: string,
): Promise<Awaited<ReturnType<typeof readManagedPlacesView>>> {
	const scope = await organizationScopeFor(appId);
	if (scope === null) return null;
	try {
		return await readManagedPlacesView(scope);
	} catch (error) {
		if (error instanceof OrganizationError && error.code === "not_found") {
			return null;
		}
		throw error;
	}
}

const domainSchema = z.string().trim().min(1).max(255);
const serverSchema = z.string().trim().min(1).max(64);

/** The project space a person chose, or null where the input names none. */
function parsedChoice(
	server: unknown,
	domain: unknown,
): { readonly server: string; readonly domain: string } | null {
	const parsedServer = serverSchema.safeParse(server);
	const parsedDomain = domainSchema.safeParse(domain);
	return parsedServer.success && parsedDomain.success
		? { server: parsedServer.data, domain: parsedDomain.data }
		: null;
}

/** The project spaces a publish put a Nova table in, for its page's Use the table from CommCare HQ. */
export async function readHqTableSourcesViewAction(
	projectId: string,
	tableId: string,
): Promise<Awaited<ReturnType<typeof readHqTableSourcesView>>> {
	const resolved = await lookupScopeFor(projectId, tableId);
	if (resolved === null) return null;
	return readHqTableSourcesView(resolved.scope, resolved.tableId);
}

/** What Use the table from CommCare HQ would do with the table in one project space. */
export async function reviewUseHqTableAction(
	projectId: string,
	tableId: string,
	server: string,
	domain: string,
): Promise<Awaited<ReturnType<typeof reviewUseHqTable>>> {
	const resolved = await lookupScopeFor(projectId, tableId);
	const choice = parsedChoice(server, domain);
	if (resolved === null || choice === null)
		return { ok: false, reason: "not-found", message: LOOKUP_TABLE_NOT_FOUND };
	return reviewUseHqTable(resolved.scope, resolved.tableId, choice);
}

export async function takeHqTableAction(
	projectId: string,
	tableId: string,
	server: string,
	domain: string,
	reviewDigest: string,
): Promise<ManagedTableOutcome> {
	const digest = parsedReviewDigest(reviewDigest);
	const choice = parsedChoice(server, domain);
	if (digest === null || choice === null) return REVIEW_NOT_READ;
	return tableAction(
		"use the table from CommCare HQ",
		projectId,
		tableId,
		(scope, id) => takeHqTableForLookupTable(scope, id, choice, digest),
	);
}

const SEPARATE_NOT_FOUND = {
	ok: false,
	reason: "not-found",
	message: LOOKUP_TABLE_NOT_FOUND,
} as const satisfies SeparateTableOutcome;

export async function readInterruptedLookupCreatesAction(
	projectId: string,
	tableId: string,
) {
	const resolved = await lookupScopeFor(projectId, tableId);
	return resolved
		? interruptedLookupCreates(resolved.scope, resolved.tableId)
		: [];
}

export async function readPendingLookupRewritesAction(
	projectId: string,
	tableId: string,
) {
	const resolved = await lookupScopeFor(projectId, tableId);
	return resolved
		? pendingLookupRewrites(resolved.scope, resolved.tableId)
		: [];
}

const lookupRewriteTargetSchema = z.strictObject({
	server: z.enum(COMMCARE_SERVER_IDS),
	domain: z.string().min(1).max(255),
	requestedAt: z.iso.datetime(),
	minutes: z.union([
		z.literal(30),
		z.literal(120),
		z.literal(480),
		z.literal(1440),
	]),
});

export async function startLookupRewriteAction(
	projectId: string,
	tableId: string,
	input: Pick<LookupRewriteTarget, "server" | "domain" | "requestedAt"> & {
		minutes: number;
	},
): Promise<{ expiresAt: string } | { message: string }> {
	const parsed = lookupRewriteTargetSchema.safeParse(input);
	const resolved = parsed.success && (await lookupScopeFor(projectId, tableId));
	if (!resolved || !parsed.success) return { message: LOOKUP_TABLE_NOT_FOUND };
	try {
		const expiresAt = await startLookupRewrite(
			resolved.scope,
			resolved.tableId,
			parsed.data,
			resolved.sessionId,
			parsed.data.minutes,
		);
		return expiresAt ? { expiresAt } : { message: MANAGEMENT_REVIEW_MOVED };
	} catch (error) {
		if (error instanceof DeploymentSessionEndedError)
			return { message: error.message };
		log.error("[deployment/managed-data] lookup update window failed", error, {
			projectId: resolved.scope.projectId,
			tableId: resolved.tableId,
		});
		return { message: MANAGEMENT_REVIEW_MOVED };
	}
}

const lookupCreateSelectionSchema = z.strictObject({
	server: z.enum(COMMCARE_SERVER_IDS),
	domain: z.string().min(1).max(255),
	remoteId: z
		.string()
		.regex(/^[a-f0-9]{32}$/)
		.optional(),
	reviewDigest: reviewDigestSchema.optional(),
});

export async function readAssignedWorkbookReviewTargetsAction(
	projectId: string,
	tableId: string,
) {
	const scope = await lookupScopeFor(projectId, tableId);
	if (!scope) return [];
	return (await assignedWorkbookReviewTargets(scope.scope, scope.tableId)).map(
		(target) => ({
			...target,
			href: `${COMMCARE_SERVERS[target.server].baseUrl}/a/${encodeURIComponent(target.domain)}/fixtures/edit_lookup_tables/`,
		}),
	);
}

const assignmentReviewSelectionSchema = assignmentReviewTargetSchema
	.pick({ server: true, domain: true })
	.extend({ reviewId: z.uuid() });
const assignmentReviewUnavailable = {
	ok: false,
	message: MANAGEMENT_REVIEW_MOVED,
} as const;

export async function beginAssignedWorkbookReviewAction(
	projectId: string,
	tableId: string,
	target: unknown,
) {
	const parsed = assignmentReviewTargetSchema.safeParse(target);
	const scope = parsed.success && (await lookupScopeFor(projectId, tableId));
	if (!scope || !parsed.success) return assignmentReviewUnavailable;
	try {
		return await beginAssignedWorkbookReview(
			scope.scope,
			scope.tableId,
			parsed.data,
			scope.sessionId,
		);
	} catch (error) {
		if (error instanceof DeploymentSessionEndedError)
			return { ok: false as const, message: error.message };
		log.warn("[deployment/managed-data] assignment review could not start", {
			projectId,
			tableId,
		});
		return assignmentReviewUnavailable;
	}
}

const workbookUploadReview = z.discriminatedUnion("purpose", [
	z.strictObject({ purpose: z.literal("publish"), review: z.uuid() }),
	z.strictObject({
		purpose: z.literal("inspect"),
		review: z.string().min(1).max(2048),
	}),
	z.strictObject({
		purpose: z.enum(["source", "takeover", "hand-back"]),
		review: z.string().min(1).max(2048),
		reviewDigest: reviewDigestSchema,
	}),
]);
export type LookupWorkbookUploadReview = z.infer<typeof workbookUploadReview>;

function workbookUploadAccess(
	resolved: NonNullable<Awaited<ReturnType<typeof lookupScopeFor>>>,
	selection: LookupWorkbookUploadReview,
) {
	const { scope, tableId, sessionId } = resolved;
	if (selection.purpose === "publish")
		return assignedWorkbookUploadAccess(
			scope,
			tableId,
			sessionId,
			selection.review,
		);
	const grant = { kind: "session", sessionId } as const;
	if (selection.purpose === "inspect")
		return sourceWorkbookInspectionAccess(
			{ scope, tableId, grant },
			selection.review,
		);
	if (selection.purpose === "hand-back")
		return handBackWorkbookUploadAccess(
			{ scope, tableId, grant },
			selection.review,
		);
	if (selection.purpose === "takeover")
		return takeoverWorkbookUploadAccess(
			scope,
			tableId,
			grant,
			selection.reviewDigest,
			selection.review,
		);
	return scopedSourceWorkbookUpload(
		{ scope, tableId, grant },
		"read",
		selection.review,
		selection.reviewDigest,
	);
}
const workbookUploadUnavailable = {
	ok: false as const,
	message:
		"This workbook is no longer available for this review. You can reopen the review and choose the file again.",
};

export async function beginLookupWorkbookUploadAction(
	projectId: string,
	tableId: string,
	review: unknown,
	size: number,
) {
	const selection = workbookUploadReview.safeParse(review);
	const scope = selection.success && (await lookupScopeFor(projectId, tableId));
	if (!scope || !selection.success) return workbookUploadUnavailable;
	try {
		return {
			ok: true as const,
			...(await beginLookupWorkbookUpload(
				workbookUploadAccess(scope, selection.data),
				size,
			)),
		};
	} catch (error) {
		if (error instanceof LookupError && error.code === "storage_limit")
			return { ok: false as const, message: error.message };
		return workbookUploadUnavailable;
	}
}

export async function appendLookupWorkbookUploadAction(
	projectId: string,
	tableId: string,
	review: unknown,
	uploadId: string,
	offset: number,
	data: FormData,
) {
	const part = data.get("part");
	if (
		!(part instanceof File) ||
		part.size < 1 ||
		part.size > lookupWorkbookPartBytes
	)
		return workbookUploadUnavailable;
	const selection = workbookUploadReview.safeParse(review);
	const scope = selection.success && (await lookupScopeFor(projectId, tableId));
	if (!scope || !selection.success || !z.uuid().safeParse(uploadId).success)
		return workbookUploadUnavailable;
	try {
		return {
			ok: true as const,
			...(await appendLookupWorkbookUpload(
				workbookUploadAccess(scope, selection.data),
				uploadId,
				offset,
				Buffer.from(await part.arrayBuffer()),
			)),
		};
	} catch {
		return workbookUploadUnavailable;
	}
}

async function submittedLookupWorkbook(form: FormData) {
	const file = form.get("workbook");
	const uploaded = z.uuid().safeParse(form.get("uploadId"));
	if (uploaded.success)
		return file === null ? { uploadId: uploaded.data } : null;
	if (!(file instanceof File) || !file.size || file.size > sourceWorkbookBytes)
		return null;
	return Buffer.from(await file.arrayBuffer());
}

export async function inspectAssignedWorkbookReviewAction(
	projectId: string,
	tableId: string,
	selection: unknown,
	data: FormData,
) {
	if (data.get("confirmedCurrentWorkbook") !== "true")
		return { ok: false as const, message: HQ_WORKBOOK_DOWNLOAD_NOT_CONFIRMED };
	const parsed = assignmentReviewSelectionSchema.safeParse(selection);
	const workbook = await submittedLookupWorkbook(data);
	if (!workbook) return workbookUploadUnavailable;
	const scope = parsed.success && (await lookupScopeFor(projectId, tableId));
	if (!scope || !parsed.success) return assignmentReviewUnavailable;
	try {
		return await inspectAssignedWorkbookReview(
			scope.scope,
			scope.tableId,
			parsed.data,
			scope.sessionId,
			workbook,
		);
	} catch (error) {
		if (
			error instanceof DeploymentSessionEndedError ||
			error instanceof LookupWorkbookCheckPausedError
		)
			return { ok: false as const, message: error.message };
		if (error instanceof LookupError && error.code === "invalid_input")
			return { ok: false as const, message: error.message };
		log.warn(
			"[deployment/managed-data] assignment workbook could not be verified",
			{ projectId, tableId },
		);
		return assignmentReviewUnavailable;
	}
}

export async function confirmAssignedWorkbookReviewAction(
	projectId: string,
	tableId: string,
	selection: unknown,
	digest: unknown,
) {
	const parsed = assignmentReviewSelectionSchema.safeParse(selection);
	const reviewed = reviewDigestSchema.safeParse(digest);
	const scope =
		parsed.success &&
		reviewed.success &&
		(await lookupScopeFor(projectId, tableId));
	if (!scope || !parsed.success || !reviewed.success)
		return assignmentReviewUnavailable;
	try {
		return await confirmAssignedWorkbookReview(
			scope.scope,
			scope.tableId,
			parsed.data,
			scope.sessionId,
			reviewed.data,
		);
	} catch (error) {
		if (
			error instanceof DeploymentSessionEndedError ||
			(error instanceof LookupError && error.code === "conflict")
		)
			return { ok: false as const, message: error.message };
		log.warn(
			"[deployment/managed-data] assignment review could not be confirmed",
			{ projectId, tableId },
		);
		return assignmentReviewUnavailable;
	}
}

export async function reviewLookupCreateAction(
	projectId: string,
	tableId: string,
	input: LookupCreateSelection,
): Promise<Awaited<ReturnType<typeof recoverLookupCreate>>> {
	const parsed = lookupCreateSelectionSchema.safeParse(input);
	const resolved = parsed.success && (await lookupScopeFor(projectId, tableId));
	if (!resolved || !parsed.success)
		return { ok: false, message: LOOKUP_TABLE_NOT_FOUND };
	try {
		return await recoverLookupCreate(
			resolved.scope,
			resolved.tableId,
			parsed.data,
			resolved.sessionId,
		);
	} catch (error) {
		if (error instanceof DeploymentSessionEndedError)
			return { ok: false, message: error.message };
		log.error(
			"[deployment/managed-data] interrupted lookup review failed",
			error,
			{
				projectId: resolved.scope.projectId,
				tableId: resolved.tableId,
			},
		);
		return { ok: false, message: MANAGEMENT_REVIEW_MOVED };
	}
}

/** What Create a separate table would do with the table. */
export async function reviewSeparateTableAction(
	projectId: string,
	tableId: string,
	preserveGlobalAssignments?: true,
): Promise<Awaited<ReturnType<typeof reviewSeparateTable>>> {
	const resolved = await lookupScopeFor(projectId, tableId);
	if (resolved === null) return SEPARATE_NOT_FOUND;
	return reviewSeparateTable(
		resolved.scope,
		resolved.tableId,
		{ kind: "session", sessionId: resolved.sessionId },
		preserveGlobalAssignments,
	);
}

const separateInputSchema = z.strictObject({
	name: z.string().max(500),
	tag: z.string().max(500),
	appIds: z.array(appIdSchema).max(500),
	reviewDigest: reviewDigestSchema,
	sourceReviewToken: z.string().max(2048).optional(),
	sourceWorkbookConfirmed: z.literal(true).optional(),
	preserveGlobalAssignments: z.literal(true).optional(),
});

export async function separateTableAction(
	projectId: string,
	tableId: string,
	input: {
		readonly name: string;
		readonly tag: string;
		readonly appIds: readonly string[];
		readonly reviewDigest: string;
		readonly sourceReviewToken?: string;
		readonly sourceWorkbookConfirmed?: true;
		readonly preserveGlobalAssignments?: true;
	},
	form?: FormData,
): Promise<SeparateTableOutcome> {
	const parsed = separateInputSchema.safeParse(input);
	if (!parsed.success)
		return {
			ok: false,
			reason: "review-moved",
			message: MANAGEMENT_REVIEW_MOVED,
		};
	const resolved = await lookupScopeFor(projectId, tableId);
	if (resolved === null) return SEPARATE_NOT_FOUND;
	try {
		const workbook = form ? await submittedLookupWorkbook(form) : undefined;
		if (workbook === null)
			return { ...workbookUploadUnavailable, reason: "invalid-input" };
		return await separateLookupTable(
			resolved.scope,
			resolved.tableId,
			parsed.data,
			{ kind: "session", sessionId: resolved.sessionId },
			workbook,
		);
	} catch (error) {
		log.error("[deployment/managed-data] separate table failed", error, {
			projectId: resolved.scope.projectId,
			tableId: resolved.tableId,
		});
		throw error;
	}
}
