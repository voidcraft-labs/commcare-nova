import { z } from "zod";

export const deviceReceiptRangeSchema = z.strictObject({
	first: z.uuid().optional(),
	generation: z.uuid().optional(),
	last: z.uuid(),
});
export type DeviceReceiptRange = z.infer<typeof deviceReceiptRangeSchema>;

export const deviceJournalSchema = z.union([
	deviceReceiptRangeSchema.extend({ run: z.uuid() }),
	// Saved openings prior to the ordered journal can still replay their exact entries.
	z.strictObject({ run: z.uuid(), entries: z.array(z.uuid()).max(32) }),
]);
export type DeviceJournal = { readonly run: string } & (
	| DeviceReceiptRange
	| { readonly entries: readonly string[] }
);
