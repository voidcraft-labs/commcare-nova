import { z } from "zod";
import { uuidSchema } from "./uuid";

/** The current worker command chooses which suite instances a companion reads. */
export const calloutCommandSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("menu"), module: uuidSchema }),
	z.strictObject({ kind: z.literal("list"), module: uuidSchema }),
	z.strictObject({
		kind: z.literal("form"),
		module: uuidSchema,
		form: uuidSchema,
	}),
	z.strictObject({ kind: z.literal("search"), module: uuidSchema }),
]);

export type CalloutCommand = z.infer<typeof calloutCommandSchema>;
