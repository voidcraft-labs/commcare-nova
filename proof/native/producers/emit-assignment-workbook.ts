import { readFileSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import {
	wireRow,
	wireTable,
} from "@/lib/commcare/lookup/__tests__/lookupWireCorpus";
import { planLookupAssignmentWorkbook } from "@/lib/commcare/lookup/assignmentWorkbook";
import {
	lookupJsonRowContent,
	lookupJsonRowDigest,
} from "@/lib/commcare/lookup/jsonRows";
import { lookupWireNaming } from "@/lib/commcare/lookup/naming";

const input = z.object({
	rows: z.array(
		z.object({ id: z.string(), rank: z.number(), name: z.string() }),
	),
	changes: z.array(z.string()),
	global: z.boolean().optional(),
});
const { rows, changes, global } = input.parse(
	JSON.parse(readFileSync(0, "utf8")),
);
const definition = wireTable("owner_workbook", [
	{ name: "name", type: "text" },
]);
const table = lookupWireNaming([
	{
		...definition,
		...(!global && { workerAccess: "assigned" as const }),
		columns: definition.columns.map((column) => ({
			...column,
			index: "indexed",
		})),
	},
]).tables[0];
const prepared = rows.map(({ id, rank, name }) => {
	const row = wireRow(definition, id, { name });
	return {
		row,
		observed: {
			id,
			sortKey: rank,
			digest: lookupJsonRowDigest(lookupJsonRowContent(table, row)),
		},
	};
});
async function transmit() {
	const plan = await planLookupAssignmentWorkbook(
		table,
		prepared.map(({ observed }) => observed),
		prepared
			.filter(({ observed }) => changes.includes(observed.id))
			.map(({ row, observed }) => ({
				nativeId: observed.id,
				readRow: async () => row,
				owners: { users: ["second"], groups: [], locations: [] },
			})),
	);
	if (plan.kind !== "ready") throw new Error(plan.kind);
	await pipeline(plan.open(), process.stdout);
}

transmit().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
