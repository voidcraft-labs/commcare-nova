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
	z.strictObject({
		kind: z.literal("search"),
		module: uuidSchema,
		// A standalone Search can open while an Advanced form is choosing a case.
		forForm: z
			.strictObject({ module: uuidSchema, form: uuidSchema })
			.optional(),
	}),
]);

export type CalloutCommand = z.infer<typeof calloutCommandSchema>;
