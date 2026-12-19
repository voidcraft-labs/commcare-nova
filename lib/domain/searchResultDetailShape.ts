import { z } from "zod";
import { uuidSchema } from "./uuid";

/** The text branch of a calculated column when it runs on a Search result
 * Detail or Results list. A Details column can also read the submitted text of a calendar prompt.
 * A guarded Details calculation can name a request key before a prompt
 * supplies it. The column's ordinary expression keeps the other text
 * from the saved formula, restored when the author removes this branch. */
export const searchResultDetailTextSchema = z.union([
	z.strictObject({
		inputUuid: uuidSchema,
		prefix: z.string(),
		suffix: z.string(),
		onList: z.literal(true).optional(),
		explicitString: z.literal(true).optional(),
	}),
	z.strictObject({
		unboundInputName: z.string(),
		prefix: z.string(),
		suffix: z.string(),
	}),
	z.strictObject({ text: z.string() }),
]);

export type SearchResultDetailText = z.infer<
	typeof searchResultDetailTextSchema
>;
