"use server";

import { z } from "zod";
import { getSession } from "@/lib/auth-utils";
import { AppAccessError, resolveProjectAccess } from "@/lib/db/appAccess";
import { lookupTableIdSchema } from "@/lib/domain/lookupIds";
import { LookupError } from "@/lib/lookup/errors";
import {
	type InventoryCursor,
	readInventoryPiece,
	readInventoryStatus,
} from "@/lib/lookup/generations/read";
import type { InventoryAccess } from "@/lib/lookup/generations/scope";
import { cancelInventory } from "@/lib/lookup/generations/store";
import { HQ_WORKBOOK_DOWNLOAD_NOT_CONFIRMED } from "@/lib/publish/managedData";
import { inspectManagedLookupWorker } from "./managedData";
import { inspectSourceInventory } from "./managedInventory";
import {
	inspectInlineSourceRow,
	workerInspection,
} from "./managedLookupObservation";
import {
	beginSourceLookupWorkbookCheck,
	cancelWorkbookHandBack,
	discardSourceLookupWorkbookCheck,
	recordSourceLookupWorkbookCheck,
	sourceWorkbookStatus,
} from "./reviewSourceLookupWorkbook";

const cursorSchema = z.strictObject({
	generationId: z.uuid(),
	ordinal: z.number().int().nonnegative(),
	byteOffset: z.number().int().nonnegative(),
});
const unavailable = {
	ok: false as const,
	message: "This inventory is unavailable with this connection.",
};
async function authorized<T>(
	project: unknown,
	table: unknown,
	fn: (access: InventoryAccess) => Promise<T>,
) {
	const projectId = z.string().min(1).max(255).safeParse(project);
	const tableId = lookupTableIdSchema.safeParse(table);
	const session = await getSession();
	if (!session || !projectId.success || !tableId.success) return unavailable;
	try {
		const access = await resolveProjectAccess(
			session.user.id,
			projectId.data,
			"edit",
		);
		const result = await fn({
			grant: { kind: "session", sessionId: session.session.id },
			tableId: tableId.data,
			scope: {
				actorId: session.user.id,
				projectId: access.projectId,
				role: access.role,
			},
		});
		return { ok: true as const, ...result };
	} catch (error) {
		if (error instanceof AppAccessError) return unavailable;
		if (error instanceof LookupError)
			return { ok: false as const, message: error.message };
		throw error;
	}
}
export async function getManagedInventoryStatusAction(
	projectId: string,
	tableId: string,
) {
	return authorized(projectId, tableId, async (access) => {
		const status = await readInventoryStatus(access);
		if (!status.active && !status.staged) return status;
		return inspectSourceInventory(access, (digest) =>
			readInventoryStatus(access, digest),
		);
	});
}
export async function readManagedInventoryAction(
	projectId: string,
	tableId: string,
	cursor?: InventoryCursor,
) {
	const parsed = cursorSchema.optional().safeParse(cursor);
	if (!parsed.success) return unavailable;
	return authorized(projectId, tableId, (access) =>
		inspectSourceInventory(access, (digest) =>
			readInventoryPiece(access, parsed.data, digest),
		),
	);
}
export async function cancelManagedInventoryAction(
	projectId: string,
	tableId: string,
	stagedGenerationId: string,
	handBack = false,
) {
	const id = z.uuid().safeParse(stagedGenerationId);
	if (!id.success) return unavailable;
	return authorized(projectId, tableId, async (access) => {
		await cancelInventory(access, id.data, handBack === true);
		return {};
	});
}

export async function cancelWorkbookHandBackAction(
	projectId: string,
	tableId: string,
	uploadId: string,
) {
	const id = z.uuid().safeParse(uploadId);
	if (!id.success) return unavailable;
	return authorized(projectId, tableId, async (access) => {
		await cancelWorkbookHandBack(access, id.data);
		return {};
	});
}

export async function inspectManagedLookupWorkerAction(
	projectId: string,
	tableId: string,
	username: string,
) {
	if (typeof username !== "string" || username.length > 128) return unavailable;
	return authorized(projectId, tableId, async (access) => {
		const result = await inspectManagedLookupWorker(access, username);
		if (!result.ok) throw new LookupError("managed_in_hq", result.message);
		return { inspection: workerInspection(result.worker) };
	});
}
export async function beginSourceLookupWorkbookCheckAction(
	projectId: string,
	tableId: string,
) {
	return authorized(projectId, tableId, async (access) => ({
		token: await beginSourceLookupWorkbookCheck(access),
	}));
}

const sourceWorkbookCheckSchema = z.strictObject({
	uploadId: z.uuid(),
	sourceReviewToken: z.string().min(1).max(2048),
	confirmedCurrentWorkbook: z.boolean(),
	refreshInventory: z.boolean().optional(),
});

/** Record the check of the workbook a person chose under a source review:
 *  plain JSON naming the upload its parts went to through the raw
 *  workbook-upload route, never a `File`, which would send the call as the
 *  multipart body the edge WAF reads as header injection. */
export async function attestSourceWorkbookAction(
	projectId: string,
	tableId: string,
	input: z.input<typeof sourceWorkbookCheckSchema>,
) {
	return authorized(projectId, tableId, async (access) => {
		const check = sourceWorkbookCheckSchema.safeParse(input);
		if (!check.success)
			throw new LookupError("invalid_input", unavailable.message);
		if (!check.data.confirmedCurrentWorkbook)
			throw new LookupError(
				"invalid_input",
				HQ_WORKBOOK_DOWNLOAD_NOT_CONFIRMED,
			);
		return {
			receipt: await recordSourceLookupWorkbookCheck(
				access,
				check.data.uploadId,
				check.data.sourceReviewToken,
				check.data.refreshInventory === true,
			),
		};
	});
}
export async function readSourceWorkbookReceiptAction(
	projectId: string,
	tableId: string,
) {
	return authorized(projectId, tableId, sourceWorkbookStatus);
}

export async function discardSourceWorkbookAction(
	projectId: string,
	tableId: string,
	uploadId: string,
	token: string,
) {
	const picked = z.uuid().safeParse(uploadId);
	const review = z.string().min(1).max(2048).safeParse(token);
	if (!picked.success || !review.success) return unavailable;
	return authorized(projectId, tableId, async (access) => {
		await discardSourceLookupWorkbookCheck(access, picked.data, review.data);
		return {};
	});
}

export async function inspectInlineSourceRowAction(
	projectId: string,
	tableId: string,
	ordinal: number,
	revision?: string,
) {
	return authorized(projectId, tableId, async (access) => ({
		page: await inspectInlineSourceRow(access, ordinal, revision),
	}));
}
