import { v7 } from "uuid";
import {
	cleanLookupFixtureField,
	collapseRepeatedLookupFields,
	type WorkerLookupRow,
} from "@/lib/commcare/hq/lookupRestore";
import { lookupRowIdSchema } from "@/lib/domain/lookupIds";
import { LookupError } from "@/lib/lookup/errors";
import { lookupPhysicalDeclarations } from "@/lib/lookup/source";
import type {
	LookupColumn,
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";

/** Bind the authorized device fixture by schema, never by matching values
 * to inventory rows. Row identities are local to this one worker snapshot. */
export function workerFixtureRowBinder(definition: LookupTableDefinition) {
	const columns = new Map(
		definition.columns.map((column) => [
			cleanLookupFixtureField(column.wireName),
			column,
		]),
	);
	const attributes = new Map(
		definition.attributes?.map((member) => [member.wireName, member]),
	);
	const mismatch = () =>
		new LookupError(
			"managed_in_hq",
			`The worker's copy of “${definition.name}” has different columns or details. You can refresh the table in Project data and open the app again.`,
		);
	const layout = lookupPhysicalDeclarations(definition).fields?.map(
		({ name }) => cleanLookupFixtureField(name),
	);
	return (incoming: WorkerLookupRow) => {
		const attributesById: NonNullable<LookupFixtureRow["attributes"]> = {};
		const occurrences: NonNullable<LookupFixtureRow["occurrences"]> = {};
		const row: LookupFixtureRow = {
			id: lookupRowIdSchema.parse(v7()),
			values: {},
			attributes: attributesById,
			occurrences,
		};
		for (const [name, value] of Object.entries(incoming.attributes)) {
			const member = attributes.get(name);
			if (!member) throw mismatch();
			attributesById[member.id] = value;
		}
		if (Object.keys(incoming.attributes).length !== attributes.size)
			throw mismatch();
		const byColumn = new Map<string, (typeof incoming.fields)[number][]>();
		let previous = -1;
		const normalized = layout
			? collapseRepeatedLookupFields(layout, incoming.fields)
			: incoming.fields;
		if (!normalized) throw mismatch();
		for (const field of normalized) {
			const column = columns.get(field.name);
			if (!column) throw mismatch();
			const position = definition.columns.indexOf(column);
			if (position < previous) throw mismatch();
			previous = position;
			const group = byColumn.get(field.name) ?? [];
			group.push(field);
			byColumn.set(field.name, group);
		}
		for (const column of definition.columns) {
			const fields =
				byColumn.get(cleanLookupFixtureField(column.wireName)) ?? [];
			if (
				column.dataType === "text" &&
				!column.repeated &&
				fields.length === 1 &&
				Object.keys(fields[0].properties).length === 0
			) {
				row.values[column.id] = fields[0].text;
				continue;
			}
			// The restore contains text even for a Nova column declared numeric or
			// temporal. Keep the wire occurrence and its spelling in the worker copy.
			occurrences[column.id] = fields.map((field) =>
				bindHqLookupOccurrence(column, field, () => {
					if (definition.hq?.managedBy !== "commcare-hq") throw mismatch();
				}),
			);
		}
		return row;
	};
}

/** HQ can still send an occurrence detail after taking its name out of the
 * definition. Declared properties keep their IDs. The residual attributes
 * stay in the physical occurrence that HQ sends to that worker. */
export function bindHqLookupOccurrence(
	column: LookupColumn,
	field: { text: string; properties: Readonly<Record<string, string>> },
	checkRetained?: () => void,
) {
	const declared = new Map(
		column.properties?.map((property) => [property.wireName, property.id]),
	);
	const properties: [string, string][] = [];
	const restored: [string, string][] = [];
	for (const [name, value] of Object.entries(field.properties)) {
		const id = declared.get(name);
		if (id !== undefined) properties.push([id, value]);
		else {
			checkRetained?.();
			restored.push([name, value]);
		}
	}
	return {
		text: field.text,
		properties: Object.fromEntries(properties),
		...(restored.length
			? { restoredAttributes: Object.fromEntries(restored) }
			: {}),
	};
}
