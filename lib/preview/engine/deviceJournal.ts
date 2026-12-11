import { z } from "zod";

export const deviceReceiptRangeSchema = z.strictObject({
	first: z.uuid().optional(),
	generation: z.uuid().optional(),
	last: z.uuid(),
});
export type DeviceReceiptRange = z.infer<typeof deviceReceiptRangeSchema>;

export const deviceJournalSchema = deviceReceiptRangeSchema.extend({
	run: z.uuid(),
});
export type DeviceJournal = { readonly run: string } & DeviceReceiptRange;
