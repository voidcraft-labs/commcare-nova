"use server";

import { z } from "zod";
import { uuidSchema } from "@/lib/domain";
import { androidCalloutInstanceScope } from "./androidCalloutInstanceScope";
import { resolveAuthorizedPreviewContext } from "./previewAuthorization";

const requestSchema = z.strictObject({
	app: z.string().min(1),
	persona: uuidSchema.optional(),
	list: uuidSchema,
	profile: uuidSchema.optional(),
	device: z.unknown(),
	command: z.discriminatedUnion("kind", [
		z.strictObject({ kind: z.literal("menu"), module: uuidSchema }),
		z.strictObject({ kind: z.literal("list"), module: uuidSchema }),
		z.strictObject({
			kind: z.literal("form"),
			module: uuidSchema,
			form: uuidSchema,
		}),
		z.strictObject({ kind: z.literal("search"), module: uuidSchema }),
	]),
});

/** Return only the data-source declarations on the worker's route. The
 * fixture rows arrive separately through the authorized Preview snapshot. */
export async function readAndroidCalloutInstanceScope(input: unknown) {
	const args = requestSchema.parse(input);
	const context = await resolveAuthorizedPreviewContext({
		appId: args.app,
		personaUuid: args.persona,
		device: args.device,
		required: "view",
		workerSession: true,
		loadBlueprint: true,
	});
	if (context.kind !== "ready")
		throw new Error("Reopen the case list to load its lookup data.");
	return [
		...(await androidCalloutInstanceScope(
			context,
			args.command,
			args.list,
			args.profile,
		)),
	];
}
