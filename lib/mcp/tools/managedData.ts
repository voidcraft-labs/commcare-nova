/**
 * `nova.refresh_managed_data` and `nova.set_lookup_table_management`: the
 * data CommCare HQ manages for a Project's apps, a lookup table Nova keeps a
 * copy of and an app's places, as the table page and the Organization banner
 * reach it (`lib/deployment/managedData.ts`).
 *
 * Every answer of a service is a result, not an error: its `message` is the
 * sentence the builder shows for that outcome (`lib/publish/managedData.ts`),
 * a refusal among them, which leaves the copy as it was. Only a Project or an
 * app the caller cannot reach is an error, collapsed to `not_found` as every
 * tool collapses it.
 *
 * Scopes, checked by each tool's registration before anything runs: a
 * refresh reads CommCare HQ with the caller's key and copies what it holds
 * into Nova (`nova.hq.import`); who manages a table decides what every later
 * publish to its project space writes, and handing it back copies CommCare
 * HQ's rows in, so `set_lookup_table_management` needs `nova.hq.write` and
 * `nova.hq.import`. The
 * Project resolves at `view`; the services decide the capability each act
 * needs, so the answer to a role that falls short names who can. Kept off
 * the Solutions Architect, as every deployment tool is.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ProjectDataGrant } from "@/lib/auth/dataGrant";
import { roleAllowsApp } from "@/lib/auth/projectRoles";
import { COMMCARE_SERVER_IDS } from "@/lib/commcare/servers";
import { resolveAppScope } from "@/lib/db/appAccess";
import { scopedSourceWorkbookUpload } from "@/lib/deployment/assignedSourceTransfer";
import {
	beginLookupHandBackWorkbookReview,
	beginLookupTakeoverWorkbookReview,
	inspectManagedLookupWorker,
	LOOKUP_TABLE_NOT_FOUND,
	letHqManageLookupTable,
	type ManagedTableOutcome,
	manageLookupTableInNova,
	readHqTableSourcesView,
	readManagedLookupTableView,
	refreshManagedLookupTable,
	refreshManagedPlaces,
	reviewUseHqTable,
	takeHqTableForLookupTable,
	takeoverWorkbookUploadAccess,
} from "@/lib/deployment/managedData";
import {
	attestSourceWorkbook,
	historicalSourceWorkbook,
	inspectInlineSourceRow,
	sourceWorkbookBytes,
} from "@/lib/deployment/managedLookupObservation";
import {
	beginSourceLookupWorkbookCheck,
	cancelWorkbookHandBack,
	discardSourceLookupWorkbookCheck,
	handBackWorkbookUploadAccess,
	recordSourceLookupWorkbookCheck,
	sourceWorkbookInspectionAccess,
} from "@/lib/deployment/reviewSourceLookupWorkbook";
import {
	reviewSeparateTable,
	separateLookupTable,
} from "@/lib/deployment/separateTable";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import { lookupTableIdSchema } from "@/lib/domain/lookupIds";
import { cancelInventory } from "@/lib/lookup/generations/store";
import {
	offersLookupTakeoverWorkbook,
	requiresLookupTakeoverWorkbook,
} from "@/lib/lookup/source";
import type {
	LookupReferencingAppSummary,
	LookupScope,
} from "@/lib/lookup/types";
import { lookupWorkbookPartBytes } from "@/lib/lookup/workbookUpload/limits";
import {
	appendLookupWorkbookUpload,
	beginLookupWorkbookUpload,
	stageInlineLookupWorkbook,
} from "@/lib/lookup/workbookUpload/store";
import { REFRESH_MANAGED_DATA_TARGET_MESSAGE } from "@/lib/publish/bringInCopy";
import {
	appsThatReadIt,
	columnsBecomeText,
	LOOKUP_DISCARD_NOTE,
	letHqManageBody,
	letHqManageTitle,
	MANAGEMENT_NEEDS_ADMIN,
	managedInNovaBanner,
	managedPlacesOutcomeLines,
	managedTableBanner,
	managedTableOutcomeLines,
	manageInNovaBody,
	manageInNovaTitle,
	USE_HQ_TABLE_NO_SOURCE,
} from "@/lib/publish/managedData";
import {
	McpInvalidInputError,
	type McpToolErrorResult,
	type McpToolSuccessResult,
	toMcpErrorResult,
} from "../errors";
import {
	McpAccessError,
	requireProjectAccess,
	rethrowAsMcpAccess,
} from "../ownership";
import { registerScopedTool } from "../scopedTool";
import type { ToolContext } from "../types";

function jsonResult(payload: unknown): McpToolSuccessResult {
	return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

const projectIdSchema = z
	.string()
	.trim()
	.min(1)
	.max(255)
	.describe(
		"The Project the lookup table or the app belongs to, from list_projects.",
	);

const tableIdSchema = z
	.string()
	.trim()
	.min(1)
	.describe(
		"The lookup table's id, as get_lookup_tables lists it with `managed_in_commcare_hq`.",
	);

/** The table's id where it is one; a malformed id names no table, as a missing one does. */
function parsedTableId(input: string): LookupTableId | null {
	const parsed = lookupTableIdSchema.safeParse(input);
	return parsed.success ? parsed.data : null;
}

/** The scope a table action runs under: the caller's role in the Project they named. */
async function lookupScope(
	ctx: ToolContext,
	projectId: string,
): Promise<LookupScope> {
	const access = await requireProjectAccess(ctx.userId, projectId, "view");
	return {
		projectId: access.projectId,
		actorId: ctx.userId,
		role: access.role,
	};
}

/** A table's answer as a refusal: the outcome's reason and its sentence. */
function refusedTable(
	projectId: string,
	tableId: string,
	reason: string,
	message: string,
) {
	return {
		project_id: projectId,
		table_id: tableId,
		ok: false,
		reason,
		message,
	};
}

/**
 * A table action's answer. A change that landed says what the builder says:
 * a refresh what changed, and a change of who manages it, where it moved no
 * column or row, the line the table's banner turns into.
 */
function tableAnswer(
	projectId: string,
	tableId: string,
	outcome: ManagedTableOutcome,
) {
	if (!outcome.ok) {
		return refusedTable(projectId, tableId, outcome.reason, outcome.message);
	}
	const hq = outcome.table.hq;
	if (hq === undefined) {
		throw new Error(
			"A lookup table that came from CommCare HQ answered a change with no CommCare HQ origin. The services in lib/deployment/managedData.ts answer only for such a table, so look at what wrote its origin.",
		);
	}
	const lines = managedTableOutcomeLines(outcome, hq.domain).lines;
	return {
		project_id: projectId,
		table_id: tableId,
		ok: true,
		reason: null,
		managed_by: hq.managedBy,
		message:
			lines.length > 0
				? lines.join(" ")
				: hq.managedBy === "nova"
					? managedInNovaBanner(hq.domain)
					: managedTableBanner(hq.domain),
	};
}

/** Read a lookup table, or an app's places, from CommCare HQ again. */
export function registerRefreshManagedData(
	server: McpServer,
	ctx: ToolContext,
): void {
	registerScopedTool(
		server,
		ctx,
		"inspect_lookup_source",
		{
			description:
				"Inspect the source access of one Project data table with the caller’s approved CommCare HQ connection. For worker, request a fresh check for a named mobile worker or your connected account and receive a bounded row sample. For workbook, use a freshly downloaded selected-table .xlsx file with the user’s approval to check its workers, groups and places and record a historical observation. Receipt reads the last recorded check. Historical workbook facts cannot authorize worker delivery or a new destination.",
			inputSchema: z.strictObject({
				project_id: projectIdSchema,
				table_id: tableIdSchema,
				operation: z.enum([
					"worker",
					"workbook",
					"workbook-review",
					"receipt",
					"inventory-row",
				]),
				refresh_inventory: z.literal(true).optional(),
				workbook_upload_id: z.uuid().optional(),
				source_review_token: z.string().max(2048).optional(),
				confirmed_current_workbook: z.literal(true).optional(),
				worker_username: z.string().max(128).optional(),
				ordinal: z.number().int().nonnegative().optional(),
				revision: z.string().regex(/^\d+$/).optional(),
				workbook_base64: z
					.string()
					.max(Math.ceil(sourceWorkbookBytes / 3) * 4)
					.optional(),
			}),
		},
		async (args) => {
			try {
				const tableId = parsedTableId(args.table_id);
				if (!ctx.grant || !tableId)
					throw new McpInvalidInputError(
						"This connection or table is unavailable. You can reconnect and open the table again.",
					);
				const access = {
					scope: await lookupScope(ctx, args.project_id),
					tableId,
					grant: ctx.grant,
				};
				if (
					(args.workbook_base64 !== undefined ||
						args.workbook_upload_id !== undefined) !==
						(args.operation === "workbook") ||
					(args.workbook_base64 !== undefined &&
						args.workbook_upload_id !== undefined) ||
					((args.source_review_token !== undefined ||
						args.confirmed_current_workbook !== undefined) &&
						args.operation !== "workbook") ||
					(args.worker_username !== undefined && args.operation !== "worker")
				)
					throw new McpInvalidInputError(
						"You can choose one source check for this table.",
					);
				if (args.operation === "inventory-row") {
					if (
						args.ordinal === undefined ||
						(args.ordinal > 0 && !args.revision)
					)
						throw new McpInvalidInputError(
							"A source row needs its position and the revision returned with the first row.",
						);
					return jsonResult(
						await inspectInlineSourceRow(access, args.ordinal, args.revision),
					);
				}
				if (args.ordinal !== undefined || args.revision !== undefined)
					throw new McpInvalidInputError(
						"An inventory row position belongs to the inventory-row operation.",
					);
				if (
					args.refresh_inventory &&
					(!args.source_review_token || !args.confirmed_current_workbook)
				)
					throw new McpInvalidInputError(
						"Refresh using a workbook uploaded for the current source check.",
					);
				if (args.operation === "workbook-review")
					return jsonResult({
						source_review_token: await beginSourceLookupWorkbookCheck(access),
					});
				if (args.operation === "workbook") {
					if (
						(args.workbook_upload_id ||
							args.source_review_token ||
							args.confirmed_current_workbook) &&
						(!args.source_review_token || !args.confirmed_current_workbook)
					)
						throw new McpInvalidInputError(
							"Send the review token and the user's confirmation that the workbook was downloaded during that review.",
						);
					if (args.workbook_upload_id && args.source_review_token)
						return jsonResult({
							receipt: await recordSourceLookupWorkbookCheck(
								access,
								args.workbook_upload_id,
								args.source_review_token,
								args.refresh_inventory ?? false,
							),
						});
					const encoded = args.workbook_base64 ?? "";
					const bytes = Buffer.from(encoded, "base64");
					if (!bytes.length || bytes.toString("base64") !== encoded)
						throw new McpInvalidInputError(
							"Use the base64 bytes of the selected-table workbook.",
						);
					if (args.source_review_token) {
						const token = args.source_review_token;
						const uploadId = await stageInlineLookupWorkbook(
							sourceWorkbookInspectionAccess(access, token),
							bytes,
						);
						return jsonResult({
							receipt: await recordSourceLookupWorkbookCheck(
								access,
								uploadId,
								token,
								args.refresh_inventory ?? false,
							),
						});
					}
					return jsonResult({
						receipt: await attestSourceWorkbook(access, bytes),
					});
				}
				if (args.operation === "receipt")
					return jsonResult({
						receipt: await historicalSourceWorkbook(access),
					});
				const checked = await inspectManagedLookupWorker(
					access,
					args.worker_username ?? "",
				);
				return jsonResult(
					checked.ok
						? {
								ok: true,
								inspection: {
									rows: checked.worker.rows.length,
									observedAt: checked.worker.observedAt,
									indexedFields: checked.worker.indexedFields,
								},
							}
						: checked,
				);
			} catch (error) {
				return toMcpErrorResult(error, {
					projectId: args.project_id,
					userId: ctx.userId,
				});
			}
		},
	);
	registerScopedTool(
		server,
		ctx,
		"refresh_managed_data",
		{
			description:
				"Read again a lookup table, or an app's places, that CommCare HQ manages, and update Nova's copy. Nova never changes that data in the project space that manages it. Use it after the user changed the table or the places in CommCare HQ and wants Preview to show it. The result's `message` says what changed, or why the copy was kept as it was.",
			/* Strict, so the served schema is closed: the SDK converts an input
			 * schema on its input side, where a plain object stays open. */
			inputSchema: z.strictObject({
				project_id: projectIdSchema,
				table_id: tableIdSchema
					.optional()
					.describe(
						"The lookup table to refresh, as get_lookup_tables lists it with `managed_in_commcare_hq`. Send this or `app_id`, not both.",
					),
				app_id: z
					.string()
					.trim()
					.min(1)
					.optional()
					.describe(
						"The app whose places to refresh, where get_organization shows `places_managed_in_commcare_hq`. Send this or `table_id`, not both.",
					),
			}),
		},
		async (args): Promise<McpToolSuccessResult | McpToolErrorResult> => {
			try {
				const { table_id: tableInput, app_id: appId } = args;
				if ((tableInput === undefined) === (appId === undefined)) {
					throw new McpInvalidInputError(REFRESH_MANAGED_DATA_TARGET_MESSAGE);
				}
				if (tableInput !== undefined) {
					const scope = await lookupScope(ctx, args.project_id);
					const tableId = parsedTableId(tableInput);
					if (tableId === null) {
						return jsonResult(
							refusedTable(
								args.project_id,
								tableInput,
								"not-found",
								LOOKUP_TABLE_NOT_FOUND,
							),
						);
					}
					return jsonResult(
						tableAnswer(
							args.project_id,
							tableInput,
							await refreshManagedLookupTable(scope, tableId, ctx.grant),
						),
					);
				}
				if (appId === undefined) {
					throw new McpInvalidInputError(REFRESH_MANAGED_DATA_TARGET_MESSAGE);
				}
				const access = await appInProject(ctx, appId, args.project_id);
				const outcome = await refreshManagedPlaces({
					appId,
					projectId: access.projectId,
					role: access.role,
					actorUserId: ctx.userId,
				});
				return jsonResult({
					project_id: args.project_id,
					app_id: appId,
					ok: outcome.ok,
					reason: outcome.ok ? null : outcome.reason,
					message: managedPlacesOutcomeLines(outcome).lines.join(" "),
				});
			} catch (err) {
				return toMcpErrorResult(err, {
					...(args.app_id !== undefined && { appId: args.app_id }),
					projectId: args.project_id,
					userId: ctx.userId,
				});
			}
		},
	);
}

/**
 * The caller's access to an app of the Project they named. An app in another
 * Project is not found there, so a caller learns nothing of where it is.
 */
async function appInProject(
	ctx: ToolContext,
	appId: string,
	projectId: string,
) {
	const access = await resolveAppScope(appId, ctx.userId, "view").catch(
		rethrowAsMcpAccess,
	);
	if (access.projectId !== projectId) throw new McpAccessError("not_found");
	return access;
}

/** Attach a large selected workbook without putting the complete file in a tool request. */
export function registerStageLookupSourceWorkbook(
	server: McpServer,
	ctx: ToolContext,
): void {
	registerScopedTool(
		server,
		ctx,
		"stage_lookup_source_workbook",
		{
			description:
				"Stage a selected lookup table workbook for an open source review. Start with the downloaded file's exact byte count. Then append its raw bytes as consecutive base64 parts using upload_id, offset and the returned part_bytes. Repeating an acknowledged part with the same bytes is safe. Pass the finished upload_id to the confirmed check, transfer or copy. If the user chooses to discard a paused source check, send discard: true for its inspect upload and original review token. Staging and discarding an upload leave the source rows and assignments in place.",
			inputSchema: z.strictObject({
				project_id: projectIdSchema,
				table_id: tableIdSchema,
				purpose: z.enum(["takeover", "copy", "inspect", "hand-back"]),
				review_digest: z
					.string()
					.regex(/^[0-9a-f]{64}$/)
					.optional(),
				source_review_token: z.string().min(1).max(2048),
				discard: z.literal(true).optional(),
				bytes: z
					.number()
					.int()
					.positive()
					.max(Number.MAX_SAFE_INTEGER)
					.optional(),
				upload_id: z.uuid().optional(),
				offset: z
					.number()
					.int()
					.nonnegative()
					.max(Number.MAX_SAFE_INTEGER)
					.optional(),
				part_base64: z
					.string()
					.max(Math.ceil(lookupWorkbookPartBytes / 3) * 4)
					.optional(),
			}),
		},
		async (args) => {
			try {
				const scope = await lookupScope(ctx, args.project_id);
				const tableId = parsedTableId(args.table_id);
				if (!tableId || !ctx.grant) throw new McpAccessError("not_found");
				const inventory = { scope, tableId, grant: ctx.grant };
				if (args.discard) {
					if (
						args.purpose !== "inspect" ||
						!args.upload_id ||
						args.bytes !== undefined ||
						args.offset !== undefined ||
						args.part_base64 !== undefined ||
						args.review_digest !== undefined
					)
						throw new McpInvalidInputError(
							"Send the inspect upload id and its original source review token to discard the check.",
						);
					await discardSourceLookupWorkbookCheck(
						inventory,
						args.upload_id,
						args.source_review_token,
					);
					return jsonResult({ discarded: true });
				}
				const digest = args.review_digest;
				if (args.purpose !== "inspect" && !digest)
					throw new McpInvalidInputError(
						"Send the digest from the current transfer or copy review.",
					);
				const access =
					args.purpose === "inspect"
						? sourceWorkbookInspectionAccess(
								inventory,
								args.source_review_token,
							)
						: args.purpose === "takeover"
							? takeoverWorkbookUploadAccess(
									scope,
									tableId,
									ctx.grant,
									digest as string,
									args.source_review_token,
								)
							: args.purpose === "hand-back"
								? handBackWorkbookUploadAccess(
										inventory,
										args.source_review_token,
									)
								: scopedSourceWorkbookUpload(
										inventory,
										"read",
										args.source_review_token,
										digest as string,
									);
				if (args.bytes !== undefined) {
					if (
						args.upload_id ||
						args.offset !== undefined ||
						args.part_base64 !== undefined
					)
						throw new McpInvalidInputError(
							"Start with the file's size before sending a part.",
						);
					const started = await beginLookupWorkbookUpload(access, args.bytes);
					return jsonResult({
						upload_id: started.id,
						part_bytes: started.partBytes,
						next_byte: 0,
					});
				}
				if (!args.upload_id || args.offset === undefined || !args.part_base64)
					throw new McpInvalidInputError(
						"Send the upload id, byte offset and one base64 part.",
					);
				const bytes = Buffer.from(args.part_base64, "base64");
				if (
					bytes.length > lookupWorkbookPartBytes ||
					bytes.toString("base64") !== args.part_base64
				)
					throw new McpInvalidInputError("Choose a workbook part in base64.");
				const appended = await appendLookupWorkbookUpload(
					access,
					args.upload_id,
					args.offset,
					bytes,
				);
				return jsonResult({
					upload_id: args.upload_id,
					next_byte: appended.nextByte,
				});
			} catch (err) {
				return toMcpErrorResult(err, {
					projectId: args.project_id,
					userId: ctx.userId,
				});
			}
		},
	);
}

/** Hand a lookup table that came from CommCare HQ to Nova, or back. */
export function registerSetLookupTableManagement(
	server: McpServer,
	ctx: ToolContext,
): void {
	registerScopedTool(
		server,
		ctx,
		"set_lookup_table_management",
		{
			description:
				'Change who manages a lookup table that came from CommCare HQ, or take the table a publish put in a project space for a table made in Nova. Without `review_digest` this changes nothing: it returns what the change does, the apps that read the table and a `review_digest`. Show the user that answer and ask. Only after they agree, send the same call again with that `review_digest`. The change is made only while the table and the apps that read it are still what that answer showed; otherwise nothing changes, the answer\'s `reason` is `review-moved`, and it holds the change as it stands now with a new `review_digest`: show it and ask again. `managed_by: "nova"` means the table is edited in Nova from then on. Publishing updates the retained table and checks for changes made in CommCare HQ since its previous review or publish. `managed_by: "commcare-hq"` hands it back: Nova takes CommCare HQ\'s columns and rows and stops changing the table there. For a table made in Nova, `managed_by: "commcare-hq"` with `source_domain` (and `source_server` where two servers hold that name) is Use the table from CommCare HQ: Nova takes the columns and rows of the table a publish put in that project space, and CommCare HQ manages it from then on; without `source_domain` the answer lists the project spaces in `sources`. For an assigned table, the review returns a source review token. Ask the user to download the selected workbook after that review and confirm it before attaching it. Never decide this for the user.',
			inputSchema: z.strictObject({
				open_hand_back_workbook_review: z
					.literal(true)
					.optional()
					.describe(
						"Open or resume a workbook review when HQ cannot list a table for hand-back. Send the current management review digest and managed_by commcare-hq.",
					),
				restart_workbook_review: z
					.literal(true)
					.optional()
					.describe(
						"Open a fresh takeover workbook review after the user chooses to replace the paused workbook. Leave out review_digest and workbook inputs.",
					),
				current_workbook_upload_id: z
					.uuid()
					.optional()
					.describe(
						"The completed upload from stage_lookup_source_workbook. Send the upload id or inline workbook bytes.",
					),
				cancel_hand_back_generation: z
					.uuid()
					.optional()
					.describe(
						"The pending hand-back ID to cancel when the user asks to cancel that read. Use the ID from the management review.",
					),
				cancel_hand_back_workbook_upload: z
					.uuid()
					.optional()
					.describe(
						"The paused workbook upload ID from the management review, when the user asks to cancel the workbook check.",
					),
				current_workbook_base64: z
					.string()
					.max(Math.ceil(sourceWorkbookBytes / 3) * 4)
					.optional()
					.describe(
						"For a confirmed transfer of an assigned table, attach the current selected-table workbook downloaded from its source project space for this transfer.",
					),
				source_review_token: z
					.string()
					.max(2048)
					.optional()
					.describe(
						"The source review token returned before the user downloaded an assigned table’s workbook.",
					),
				confirmed_current_workbook: z
					.literal(true)
					.optional()
					.describe(
						"Send true only after the user confirms they downloaded this workbook after opening that source review.",
					),
				project_id: projectIdSchema,
				table_id: tableIdSchema,
				managed_by: z
					.enum(["nova", "commcare-hq"])
					.describe(
						"Who manages the table from now on: `nova`, or `commcare-hq` to hand it back.",
					),
				review_digest: z
					.string()
					.regex(/^[0-9a-f]{64}$/)
					.optional()
					.describe(
						"Leave this out to read what the change does without changing anything. Send the `review_digest` that answer returned only after the user agreed to it.",
					),
				source_domain: z
					.string()
					.trim()
					.min(1)
					.max(255)
					.optional()
					.describe(
						"For a table made in Nova only: the project space whose table to take, from the answer's `sources`.",
					),
				source_server: z
					.enum(COMMCARE_SERVER_IDS)
					.optional()
					.describe(
						"For a table made in Nova only: the server of `source_domain`, where `sources` lists that name on two servers.",
					),
			}),
		},
		async (args): Promise<McpToolSuccessResult | McpToolErrorResult> => {
			try {
				if (
					args.restart_workbook_review &&
					!args.open_hand_back_workbook_review &&
					(args.managed_by !== "nova" ||
						args.review_digest ||
						args.current_workbook_upload_id ||
						args.current_workbook_base64 ||
						args.source_review_token ||
						args.confirmed_current_workbook)
				)
					throw new McpInvalidInputError(
						"A fresh takeover workbook review needs managed_by set to nova and no confirmation or workbook arguments.",
					);
				const scope = await lookupScope(ctx, args.project_id);
				const tableId = parsedTableId(args.table_id);
				if (tableId === null) {
					return jsonResult(
						refusedTable(
							args.project_id,
							args.table_id,
							"not-found",
							LOOKUP_TABLE_NOT_FOUND,
						),
					);
				}
				if (
					args.cancel_hand_back_generation ||
					args.cancel_hand_back_workbook_upload
				) {
					if (
						args.managed_by !== "commcare-hq" ||
						(args.cancel_hand_back_generation &&
							args.cancel_hand_back_workbook_upload) ||
						args.review_digest ||
						args.source_server ||
						args.source_domain ||
						args.restart_workbook_review ||
						args.source_review_token ||
						args.open_hand_back_workbook_review ||
						args.current_workbook_upload_id ||
						args.current_workbook_base64 ||
						args.confirmed_current_workbook
					)
						throw new McpInvalidInputError(
							"Send one hand-back generation or workbook upload to cancel, with managed_by set to commcare-hq.",
						);
					if (!ctx.grant)
						throw new McpInvalidInputError(
							"Reconnect before canceling the hand-back.",
						);
					const access = { scope, tableId, grant: ctx.grant };
					if (args.cancel_hand_back_workbook_upload)
						await cancelWorkbookHandBack(
							access,
							args.cancel_hand_back_workbook_upload,
						);
					else
						await cancelInventory(
							access,
							args.cancel_hand_back_generation,
							true,
						);
					return jsonResult({
						ok: true,
						project_id: args.project_id,
						table_id: args.table_id,
						managed_by: "nova",
					});
				}
				if (args.open_hand_back_workbook_review) {
					if (
						args.managed_by !== "commcare-hq" ||
						!args.review_digest ||
						args.source_server ||
						args.source_domain ||
						args.source_review_token ||
						args.current_workbook_upload_id ||
						args.current_workbook_base64 ||
						args.confirmed_current_workbook ||
						!ctx.grant
					)
						throw new McpInvalidInputError(
							"Open the hand-back workbook review with the management review digest and your current sign-in.",
						);
					const opened = await beginLookupHandBackWorkbookReview(
						scope,
						tableId,
						args.review_digest,
						ctx.grant,
						args.restart_workbook_review,
					);
					if (!opened.ok)
						return jsonResult(
							tableAnswer(args.project_id, args.table_id, opened),
						);
					return jsonResult({
						ok: true,
						project_id: args.project_id,
						table_id: args.table_id,
						review_digest: args.review_digest,
						source_review_token: opened.token,
						...(opened.uploadId && {
							current_workbook_upload_id: opened.uploadId,
						}),
					});
				}
				const plain = await readHqTableSourcesView(scope, tableId);
				if (plain !== null) {
					return jsonResult(
						await takeHqTableAnswer(scope, tableId, plain, args),
					);
				}
				if (
					args.source_domain !== undefined ||
					args.source_server !== undefined
				)
					throw new McpInvalidInputError(
						"`source_domain` names where to take a table made in Nova from. This table came from CommCare HQ, so leave it out.",
					);
				if (args.review_digest !== undefined) {
					let workbook: Parameters<typeof manageLookupTableInNova>[4];
					if (
						args.current_workbook_base64 !== undefined ||
						args.current_workbook_upload_id !== undefined
					) {
						const encoded = args.current_workbook_base64;
						const bytes =
							encoded === undefined
								? undefined
								: Buffer.from(encoded, "base64");
						if (
							!args.source_review_token ||
							(bytes &&
								(args.current_workbook_upload_id ||
									!bytes.length ||
									bytes.length > sourceWorkbookBytes ||
									bytes.toString("base64") !== encoded))
						)
							throw new McpInvalidInputError(
								"Choose one selected-table workbook for the current management review.",
							);
						const input = bytes
							? { bytes }
							: { uploadId: args.current_workbook_upload_id as string };
						workbook = {
							...input,
							reviewToken: args.source_review_token,
							downloadedDuringReview: args.confirmed_current_workbook === true,
						};
					}
					const outcome =
						args.managed_by === "nova"
							? await manageLookupTableInNova(
									scope,
									tableId,
									args.review_digest,
									ctx.grant,
									workbook,
								)
							: await letHqManageLookupTable(
									scope,
									tableId,
									args.review_digest,
									ctx.grant,
									workbook,
								);
					/* The table or its readers moved since the user agreed: answer
					 * the change as it stands now, to show and ask about again. */
					if (!outcome.ok && outcome.reason === "review-moved") {
						return jsonResult({
							...(await managementPreview(
								scope,
								tableId,
								args.managed_by,
								ctx.grant,
								{
									projectId: args.project_id,
									tableId: args.table_id,
								},
							)),
							ok: false,
							reason: outcome.reason,
							message: outcome.message,
						});
					}
					return jsonResult(
						tableAnswer(args.project_id, args.table_id, outcome),
					);
				}
				return jsonResult(
					await managementPreview(
						scope,
						tableId,
						args.managed_by,
						ctx.grant,
						{
							projectId: args.project_id,
							tableId: args.table_id,
						},
						args.restart_workbook_review,
					),
				);
			} catch (err) {
				return toMcpErrorResult(err, {
					projectId: args.project_id,
					userId: ctx.userId,
				});
			}
		},
	);
}

/**
 * What a change of who manages a table does, as its confirmation in the
 * builder says it, the apps that read the table, and the `review_digest` the
 * change is made under. Writes nothing. The same refusals as the change
 * itself: no such table, and a role that may not make the change. A table
 * already managed as asked answers with no lines, since nothing would change.
 */
async function managementPreview(
	scope: LookupScope,
	tableId: LookupTableId,
	managedBy: "nova" | "commcare-hq",
	grant: ProjectDataGrant | undefined,
	ids: { readonly projectId: string; readonly tableId: string },
	restartWorkbookReview?: true,
) {
	const view = await readManagedLookupTableView(scope, tableId, grant);
	if (view === null) {
		return refusedTable(
			ids.projectId,
			ids.tableId,
			"not-found",
			LOOKUP_TABLE_NOT_FOUND,
		);
	}
	if (!roleAllowsApp(scope.role, "delete")) {
		return refusedTable(
			ids.projectId,
			ids.tableId,
			"not-permitted",
			MANAGEMENT_NEEDS_ADMIN,
		);
	}
	const domain = view.origin.domain;
	const readers = appsThatReadIt(view.apps);
	const unchanged = view.origin.managedBy === managedBy;
	const preview = (title: string, lines: readonly (string | null)[]) => ({
		project_id: ids.projectId,
		table_id: ids.tableId,
		ok: true,
		reason: null,
		managed_by: view.origin.managedBy,
		title: unchanged ? null : title,
		lines: unchanged
			? []
			: lines.filter((line): line is string => line !== null),
		apps: view.apps.map(appOf),
		review_digest: view.reviewDigest,
		...(managedBy === "commcare-hq" &&
			view.handBackWorkbook && {
				pending_hand_back_workbook: {
					upload_id: view.handBackWorkbook.uploadId,
					rows_read: view.handBackWorkbook.rowsRead,
					expires_at: view.handBackWorkbook.expiresAt,
					resumable: view.handBackWorkbook.resumable,
					running: view.handBackWorkbook.running,
				},
			}),
		...(managedBy === "commcare-hq" &&
			view.handBack && {
				pending_hand_back: {
					generation_id: view.handBack.generationId,
					rows_read: view.handBack.rowsRead,
					expires_at: view.handBack.expiresAt,
				},
			}),
	});
	if (managedBy === "nova") {
		const proposed = preview(manageInNovaTitle(view.name), [
			...manageInNovaBody(domain),
			LOOKUP_DISCARD_NOTE,
			readers,
		]);
		if (unchanged || !offersLookupTakeoverWorkbook(view.origin.source))
			return proposed;
		const workbookRequired = requiresLookupTakeoverWorkbook(view.origin.source);
		if (!grant)
			return workbookRequired
				? {
						...proposed,
						ok: false,
						reason: "not-permitted",
						message:
							"This transfer needs your current sign-in. You can reconnect and try again.",
					}
				: proposed;
		const review = await beginLookupTakeoverWorkbookReview(
			scope,
			tableId,
			view.reviewDigest,
			grant,
			restartWorkbookReview,
		);
		if (!review.ok)
			return workbookRequired
				? {
						...proposed,
						ok: false,
						reason: review.reason,
						message: review.message,
					}
				: proposed;
		return {
			...proposed,
			source_review_token: review.token,
			...(review.uploadId && { current_workbook_upload_id: review.uploadId }),
			source_workbook_required: workbookRequired,
			source_workbook_href: view.hqUrl,
		};
	}
	return preview(letHqManageTitle(view.name), [
		letHqManageBody(domain),
		columnsBecomeText(view.typedColumns),
		readers,
	]);
}

function appOf(app: LookupReferencingAppSummary) {
	return { app_id: app.appId, app_name: app.appName, deleted: app.deleted };
}

/**
 * Use the table from CommCare HQ, as `set_lookup_table_management` answers
 * it for a table made in Nova: the project spaces to choose from, the
 * change's preview for the one chosen, or the change itself once the user
 * agreed to that preview's `review_digest`.
 */
async function takeHqTableAnswer(
	scope: LookupScope,
	tableId: LookupTableId,
	view: NonNullable<Awaited<ReturnType<typeof readHqTableSourcesView>>>,
	args: {
		readonly project_id: string;
		readonly table_id: string;
		readonly managed_by: "nova" | "commcare-hq";
		readonly review_digest?: string;
		readonly source_domain?: string;
		readonly source_server?: string;
	},
) {
	const ids = { project_id: args.project_id, table_id: args.table_id };
	const sources = view.sources.map((source) => ({
		server: source.server,
		domain: source.domain,
		app_ids: source.appIds,
	}));
	if (args.managed_by === "nova")
		return {
			...ids,
			ok: true,
			reason: null,
			managed_by: "nova",
			title: null,
			lines: [],
			apps: view.apps.map(appOf),
			sources,
		};
	if (view.sources.length === 0)
		return refusedTable(
			args.project_id,
			args.table_id,
			"not-found",
			USE_HQ_TABLE_NO_SOURCE,
		);
	if (args.source_domain === undefined) {
		if (args.review_digest !== undefined)
			throw new McpInvalidInputError(
				"Send `source_domain` with the `review_digest` its preview returned.",
			);
		return {
			...ids,
			ok: true,
			reason: null,
			managed_by: "nova",
			title: null,
			lines: [],
			apps: view.apps.map(appOf),
			sources,
		};
	}
	const named = view.sources.filter(
		(source) =>
			source.domain === args.source_domain &&
			(args.source_server === undefined ||
				source.server === args.source_server),
	);
	const [chosen] = named;
	if (chosen === undefined || named.length !== 1)
		throw new McpInvalidInputError(
			named.length > 1
				? "Two servers hold a project space of that name. Send `source_server` too."
				: "Choose `source_domain` from the answer's `sources`.",
		);
	const choice = { server: chosen.server, domain: chosen.domain };
	const preview = async () => {
		const reviewed = await reviewUseHqTable(scope, tableId, choice);
		if (!reviewed.ok)
			return refusedTable(
				args.project_id,
				args.table_id,
				reviewed.reason,
				reviewed.message,
			);
		return {
			...ids,
			ok: true,
			reason: null,
			managed_by: "nova",
			title: reviewed.review.title,
			lines: reviewed.review.lines,
			apps: reviewed.review.apps.map(appOf),
			review_digest: reviewed.review.reviewDigest,
		};
	};
	if (args.review_digest === undefined) return preview();
	const outcome = await takeHqTableForLookupTable(
		scope,
		tableId,
		choice,
		args.review_digest,
	);
	if (!outcome.ok && outcome.reason === "review-moved")
		return {
			...(await preview()),
			ok: false,
			reason: outcome.reason,
			message: outcome.message,
		};
	return tableAnswer(args.project_id, args.table_id, outcome);
}

/** Make a separate table from a lookup table, and point the chosen apps at it. */
export function registerSeparateLookupTable(
	server: McpServer,
	ctx: ToolContext,
): void {
	server.registerTool(
		"separate_lookup_table",
		{
			description:
				"Make a new Nova-managed lookup table from a Project table and point the chosen apps at it. The copy carries ordered rows, verified indexes and Nova-managed row assignments. A large inventory managed in CommCare HQ needs current source access and the HQ import permission. For an assigned table managed in CommCare HQ, bring its current selected workbook with the confirmation. Leave out `review_digest` to get the affected apps, a suggested name and tag, and the review digest. After the user chooses the apps and names, send `name`, `tag`, `app_ids` and that `review_digest`. If the table or its readers change, run the review again.",
			inputSchema: z.strictObject({
				project_id: projectIdSchema,
				table_id: z
					.string()
					.trim()
					.min(1)
					.describe("The lookup table's id, as get_lookup_tables lists it."),
				name: z
					.string()
					.max(500)
					.optional()
					.describe("The new table's name. Send with `review_digest`."),
				tag: z
					.string()
					.max(500)
					.optional()
					.describe(
						"The new table's export name, which no table of the Project has. Send with `review_digest`.",
					),
				app_ids: z
					.array(z.string().trim().min(1).max(255))
					.max(500)
					.optional()
					.describe(
						"The apps, among those the preview lists, that read the new table instead. Send with `review_digest`.",
					),
				preserve_global_assignments: z
					.literal(true)
					.optional()
					.describe(
						"Keep saved worker assignments for a globally shared HQ table. Send this in the review and the confirmation.",
					),
				source_review_token: z
					.string()
					.max(2048)
					.optional()
					.describe(
						"The current source review token returned with the preview for an assigned HQ table.",
					),
				source_workbook_confirmed: z
					.literal(true)
					.optional()
					.describe(
						"The user confirmed they downloaded this workbook from HQ after opening the current review.",
					),
				workbook_upload_id: z
					.uuid()
					.optional()
					.describe(
						"The completed upload from stage_lookup_source_workbook. Send the upload id or inline workbook bytes.",
					),
				workbook_base64: z
					.string()
					.max(Math.ceil(sourceWorkbookBytes / 3) * 4)
					.optional()
					.describe(
						"The current selected-table workbook from CommCare HQ, as base64, when the review asks for it.",
					),
				review_digest: z
					.string()
					.regex(/^[0-9a-f]{64}$/)
					.optional()
					.describe(
						"Leave this out to read what the change does. Send the `review_digest` that answer returned only after the user agreed.",
					),
			}),
		},
		async (args): Promise<McpToolSuccessResult | McpToolErrorResult> => {
			try {
				const scope = await lookupScope(ctx, args.project_id);
				const tableId = parsedTableId(args.table_id);
				const ids = { project_id: args.project_id, table_id: args.table_id };
				if (tableId === null)
					return jsonResult({
						...ids,
						ok: false,
						reason: "not-found",
						message: LOOKUP_TABLE_NOT_FOUND,
					});
				if (args.review_digest === undefined) {
					if (
						args.name !== undefined ||
						args.tag !== undefined ||
						args.app_ids !== undefined ||
						args.workbook_base64 !== undefined ||
						args.source_review_token !== undefined ||
						args.source_workbook_confirmed !== undefined
					)
						throw new McpInvalidInputError(
							"Read the preview first: send `name`, `tag` and `app_ids` with the `review_digest` it returns.",
						);
					const reviewed = await reviewSeparateTable(
						scope,
						tableId,
						ctx.grant,
						args.preserve_global_assignments,
					);
					return jsonResult(
						reviewed.ok
							? {
									...ids,
									ok: true,
									reason: null,
									title: reviewed.review.title,
									lines: reviewed.review.lines,
									apps: reviewed.review.apps.map(appOf),
									source_workbook_required:
										reviewed.review.sourceWorkbookRequired,
									source_review_token: reviewed.review.sourceReviewToken,
									suggested: reviewed.review.suggested,
									review_digest: reviewed.review.reviewDigest,
								}
							: { ...ids, ...reviewed },
					);
				}
				if (
					args.name === undefined ||
					args.tag === undefined ||
					args.app_ids === undefined
				)
					throw new McpInvalidInputError(
						"Send `name`, `tag` and `app_ids` with the `review_digest`.",
					);
				const encoded = args.workbook_base64;
				const workbook =
					encoded === undefined ? undefined : Buffer.from(encoded, "base64");
				if (
					workbook &&
					(!workbook.length ||
						workbook.length > sourceWorkbookBytes ||
						workbook.toString("base64") !== encoded)
				)
					throw new McpInvalidInputError(
						"Choose a current selected-table workbook and send its base64 bytes.",
					);
				if (workbook && args.workbook_upload_id)
					throw new McpInvalidInputError(
						"Choose one selected-table workbook for this copy.",
					);
				const outcome = await separateLookupTable(
					scope,
					tableId,
					{
						name: args.name,
						tag: args.tag,
						appIds: args.app_ids,
						reviewDigest: args.review_digest,
						sourceReviewToken: args.source_review_token,
						sourceWorkbookConfirmed: args.source_workbook_confirmed,
						preserveGlobalAssignments: args.preserve_global_assignments,
					},
					ctx.grant,
					args.workbook_upload_id
						? { uploadId: args.workbook_upload_id }
						: workbook,
				);
				return jsonResult(
					outcome.ok
						? {
								...ids,
								ok: true,
								reason: null,
								new_table_id: outcome.table.id,
								app_ids: outcome.appIds,
							}
						: { ...ids, ...outcome },
				);
			} catch (err) {
				return toMcpErrorResult(err, {
					projectId: args.project_id,
					userId: ctx.userId,
				});
			}
		},
	);
}
