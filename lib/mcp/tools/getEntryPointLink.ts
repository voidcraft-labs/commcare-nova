import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getEntryPointLink } from "@/lib/deployment/entryPointLinks";
import { getEntryPointLinkSchema } from "@/lib/deployment/entryPointTypes";
import { toolWriteGrant } from "../credentialWriteGrant";
import { toMcpErrorResult } from "../errors";
import { loadAppBlueprint } from "../loadApp";
import { registerScopedTool } from "../scopedTool";
import type { ToolContext } from "../types";

const shapes = getEntryPointLinkSchema.shape;
const selection = shapes.selections.element.shape;
const creation = shapes.creations.unwrap().element.shape;

export function registerGetEntryPointLink(
	server: McpServer,
	ctx: ToolContext,
): void {
	registerScopedTool(
		server,
		ctx,
		"get_entry_point_link",
		{
			description:
				"Create a deep link after freshly checking the published entry point against the exact released build on CommCare HQ. Supply case IDs from that HQ project space, never Nova Preview case IDs. When the endpoint takes multiple selections from a list, supply each form selection UUID with the list UUID. The public URL follows HQ's build selection when opened; it is not pinned to the checked release and a recipient's latest-build policy can select another build. This operation reads HQ and records its observation in Nova, so it requires HQ write scope and edit access. It never opens the link or executes case claims.",
			inputSchema: z.strictObject({
				app_id: shapes.appId,
				server: shapes.server,
				domain: shapes.domain,
				entry_point_uuid: shapes.entryPointUuid,
				creations: z
					.array(
						z.strictObject({
							operation_uuid: creation.operationUuid,
							case_id: creation.caseId,
						}),
					)
					.optional(),
				selections: z.array(
					z.strictObject({
						module_uuid: selection.moduleUuid,
						selection_uuid: selection.selectionUuid,
						case_ids: selection.caseIds,
					}),
				),
			}),
		},
		async (args) => {
			try {
				const { doc, app, access } = await loadAppBlueprint(
					args.app_id,
					ctx.userId,
					"edit",
				);
				const link = await getEntryPointLink({
					scope: {
						appId: args.app_id,
						projectId: access.projectId,
						role: access.role,
						actorUserId: ctx.userId,
						requireOperation: toolWriteGrant(ctx, "get_entry_point_link", args),
					},
					target: { server: args.server, domain: args.domain },
					doc,
					sourceSequence: app.mutation_seq,
					entryPointUuid: args.entry_point_uuid,
					creations: args.creations?.map((row) => ({
						operationUuid: row.operation_uuid,
						caseId: row.case_id,
					})),
					selections: args.selections.map((item) => ({
						moduleUuid: item.module_uuid,
						...(item.selection_uuid && { selectionUuid: item.selection_uuid }),
						caseIds: item.case_ids,
					})),
				});
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								app_id: args.app_id,
								url: link.url,
								checked_at: link.checkedAt,
								released_build_id: link.releasedBuildId,
								released_version: link.releasedVersion,
							}),
						},
					],
				};
			} catch (error) {
				return toMcpErrorResult(error, {
					appId: args.app_id,
					userId: ctx.userId,
				});
			}
		},
	);
}
