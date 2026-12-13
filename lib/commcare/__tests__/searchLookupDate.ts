/** The type of a Search date calculation comes only from its lookup column.
 * The document alone cannot choose between date-add and datetime-add. */
import {
	dateAdd,
	eq,
	literal,
	prop,
	tableColumn,
	tableLookup,
	term,
} from "@/lib/domain/expression";
import {
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { lookupWireNaming } from "../lookup/naming";
import type { ReaderLookupCatalog } from "../reader/types";

const table = {
	id: lookupTableIdSchema.parse("018f0000-0000-7000-8000-000000000101"),
	tag: "dates",
	name: "Dates",
	columns: [
		{
			id: lookupColumnIdSchema.parse("018f0000-0000-7000-8000-000000000102"),
			wireName: "code",
			label: "Code",
			dataType: "text",
		},
		{
			id: lookupColumnIdSchema.parse("018f0000-0000-7000-8000-000000000103"),
			wireName: "start",
			label: "Start",
			dataType: "date",
		},
	],
} as const;

export const dateNaming = lookupWireNaming([table]);
export const dateCatalog: ReaderLookupCatalog = {
	definitions: new Map([[table.id, table]]),
	table: (tag) =>
		tag === table.tag
			? {
					tableId: table.id,
					column: (name) =>
						table.columns.find((col) => col.wireName === name)?.id,
				}
			: undefined,
};

export function dateLookupFilter() {
	const [code, start] = table.columns;
	const date = tableLookup(
		table.id,
		start.id,
		eq(tableColumn(table.id, code.id), literal("north")),
	);
	return eq(prop("patient", "dob"), dateAdd(date, "days", term(literal(1))));
}
