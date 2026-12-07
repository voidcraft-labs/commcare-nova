import { XML_NCNAME_PATTERN } from "@/lib/domain/xmlName";
import type { LookupFixtureValueSlot } from "@/lib/lookup/largeValues/input";
import { lookupPhysicalDeclarations } from "@/lib/lookup/source";
import type {
	LookupColumn,
	LookupFixtureRow,
	LookupMember,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { lookupFixtureCellText } from "./cellText";

type FixtureTable = {
	rowElementName: string;
	columns: readonly LookupColumn[];
	attributes?: readonly LookupMember[];
	fixtureFieldLayout?: readonly string[];
	hq?: LookupTableDefinition["hq"];
	fixtureLayout?: LookupTableDefinition["fixtureLayout"];
};
export interface FixtureAtom {
	readonly slot: LookupFixtureValueSlot;
	readonly text: string;
}
export type FixtureReadAtom =
	| FixtureAtom
	| { readonly slot?: undefined; readonly text: string };
export type FixtureAttribute = { readonly name: string } & FixtureReadAtom;
interface FixtureField extends FixtureAtom {
	readonly name: string;
	readonly attributes: Iterable<FixtureAttribute>;
}

function* attributes(
	table: FixtureTable,
	row: LookupFixtureRow,
): Generator<FixtureAttribute> {
	for (const member of table.attributes ?? []) {
		const text = row.attributes?.[member.id];
		if (text === undefined)
			throw new Error(
				`A row in “${table.rowElementName}” is missing its “${member.wireName}” detail. You can restore the value in Project data or refresh the source table.`,
			);
		yield {
			name: member.wireName,
			slot: { kind: "attribute", attributeId: member.id },
			text,
		};
	}
}
function fixtureColumns(table: FixtureTable) {
	const order =
		table.fixtureFieldLayout ??
		lookupPhysicalDeclarations(table).fields?.map(({ name }) => name);
	if (!order) return table.columns;
	const columns = new Map(
		table.columns.map((column) => [column.wireName, column]),
	);
	return order.flatMap((name) => {
		const column = columns.get(name);
		return column ? [column] : [];
	});
}

function* fields(
	table: FixtureTable,
	row: LookupFixtureRow,
): Generator<FixtureField> {
	for (const column of fixtureColumns(table)) {
		const columnId = column.id;
		const occurrences = row.occurrences?.[columnId];
		if (occurrences === undefined) {
			yield {
				name: column.wireName,
				slot: { kind: "cell", columnId },
				text: lookupFixtureCellText(column.dataType, row.values[columnId]),
				attributes: [],
			};
			continue;
		}
		for (const [index, item] of occurrences.entries()) {
			function* properties(): Generator<FixtureAttribute> {
				const declared = new Set<string>();
				for (const member of column.properties ?? []) {
					declared.add(member.wireName);
					const text = item.properties[member.id];
					if (text !== undefined)
						yield {
							name: member.wireName,
							text,
							slot: {
								kind: "property",
								columnId,
								index,
								propertyId: member.id,
							},
						};
				}
				for (const [name, text] of Object.entries(
					item.restoredAttributes ?? {},
				)) {
					if (declared.has(name)) continue;
					if (!XML_NCNAME_PATTERN.test(name))
						throw new Error(
							`The value detail “${name}” cannot be written as an XML attribute.`,
						);
					yield {
						name,
						text,
						slot: {
							kind: "source-property",
							columnId,
							index,
							sourceName: name,
						},
					};
				}
			}
			yield {
				name: column.wireName,
				slot: { kind: "occurrence", columnId, index },
				text: item.text,
				attributes: properties(),
			};
		}
	}
}

/** Every wire reader walks the worker's fields and details, including
 * details that HQ still restores after removing them from the definition.
 * HQ supplies a single empty child for an absent field and none for []. */
export function workerFixtureAtoms(table: FixtureTable, row: LookupFixtureRow) {
	return {
		name: table.rowElementName,
		attributes: attributes(table, row),
		children: fields(table, row),
	};
}
export function workerFixtureRow(table: FixtureTable, row: LookupFixtureRow) {
	const root = workerFixtureAtoms(table, row);
	const values = (items: Iterable<FixtureAttribute>) =>
		Object.fromEntries(Array.from(items, (item) => [item.name, item.text]));
	return {
		name: root.name,
		attributes: values(root.attributes),
		children: Array.from(root.children, (child) => ({
			name: child.name,
			value: child.text,
			attributes: values(child.attributes),
		})),
	};
}

/** Core checks a fixture path against every row in the worker's restore,
 * even when evaluating a relative predicate on one sparse row. Record
 * only element and attribute names that actually occur in this fixture. */
export class LookupFixtureShape {
	private readonly fields = new Map<string, Set<string>>();
	private readonly attributes = new Set<string>();
	private observed = false;
	constructor(private readonly indexed = false) {}

	observe(table: FixtureTable, row: LookupFixtureRow) {
		// StorageInstanceTreeElement.getModelTemplate reads record 1.
		// Plain fixtures search every sibling for a template path.
		if (this.indexed && this.observed) return;
		this.observed = true;
		const atoms = workerFixtureAtoms(table, row);
		for (const member of atoms.attributes) this.attributes.add(member.name);
		for (const field of atoms.children) {
			let properties = this.fields.get(field.name);
			if (!properties) {
				properties = new Set();
				this.fields.set(field.name, properties);
			}
			for (const property of field.attributes) properties.add(property.name);
		}
	}

	template() {
		const templateChildren = [...this.fields].map(([name, properties]) => ({
			name,
			attributeTemplates: [...properties],
		}));
		return {
			indexed: this.indexed,
			attributeTemplates: [...this.attributes],
			templateChildren,
			propertiesByColumn: new Map(
				templateChildren.map((child) => [child.name, child.attributeTemplates]),
			),
		};
	}
}

/** HQ's table listing omits the index schema. Apply an authenticated restore
 * to the worker copy only, leaving the source-managed inventory untouched. */
export function withFixtureIndex(
	table: LookupTableDefinition,
	indexedFields: ReadonlySet<string>,
): LookupTableDefinition {
	return {
		...table,
		columns: table.columns.map(({ index: _index, ...column }) =>
			indexedFields.has(column.wireName)
				? { ...column, index: "indexed" }
				: column,
		),
	};
}

/** SuiteParser feeds embedded suite fixtures to FixtureXmlParser even when
 * the corresponding restored table has a storage index. */
export function embeddedFixtureDefinition(table: LookupTableDefinition) {
	return table.columns.some((column) => column.index !== undefined)
		? withFixtureIndex(table, new Set())
		: table;
}
