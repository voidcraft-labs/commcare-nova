import { partAnswer } from "@/lib/domain/answers";
import { lookupReadTypes } from "@/lib/domain/lookupRead";

/**
 * Identity-to-wire-name resolution for lookup carriers.
 *
 * Carriers store immutable `LookupTableId` / `LookupColumnId` UUIDs; the wire
 * speaks the CURRENT tag and column wire names. This module derives one
 * immutable resolver from the exact rows-free definitions the boundary
 * validated, so every emitter prints the same generation the validator saw.
 * The validator proves every referenced identity resolves before emission
 * runs, so an unknown id here is a compiler bug, never an authoring state.
 *
 * The wire vocabulary is CCHQ's lookup-table ("item list") convention: the
 * fixture id is `item-list:<tag>` (`ItemListsProvider.id`), the instance
 * source is `jr://fixture/item-list:<tag>` (`generic_fixture_instances`), and
 * the body nests `<{tag}_list>` around one `<{tag}>` element per row.
 */

import type { CasePropertyDataType } from "@/lib/domain/casePropertyTypes";
import type { SlotProfile } from "@/lib/domain/expression/profiles";
import type {
	LookupColumnId,
	LookupMemberId,
	LookupTableId,
} from "@/lib/domain/lookupIds";
import {
	type LookupPhysicalFieldDeclaration,
	lookupPhysicalDeclarations,
} from "@/lib/lookup/source";
import type { LookupColumn, LookupTableDefinition } from "@/lib/lookup/types";

/** CCHQ's fixture-id scheme prefix for lookup tables. */
export const LOOKUP_FIXTURE_ID_PREFIX = "item-list:";

/** Build the `item-list:<tag>` suite fixture id for a lookup table tag. */
export function lookupFixtureId(tag: string): string {
	return `${LOOKUP_FIXTURE_ID_PREFIX}${tag}`;
}

/** A form may receive these instances from its session or declare them when
 * a slot reads them. A table's fixture id is in its own namespace: no bare
 * tag contains a colon, and HQ reserves the item-list scheme for these
 * fixtures. Using it for collisions keeps each alias stable across forms,
 * changes to other tables, and the order in which expressions are printed.
 * HQ also dispatches bare instance names to the factories registered in
 * suite_xml/post_process/instances.py, including any name containing
 * selected_cases. XForm.add_missing_instances calls those factories even
 * when a form supplies its own declaration. */
const runtimeInstanceIds = new Set([
	"casedb",
	"ledgerdb",
	"commcaresession",
	"locations",
	"results",
	"input",
	"groups",
	"reports",
	"registry",
	"item-list",
	"schedule",
	"indicators",
	"commtrack",
	"search-input",
	"commcare",
	"commcare-reports",
	"commcare-reports-filters",
	"case-search-fixture",
]);

/** Whether a tag, as a form's local instance id, would name an instance
 * CommCare provides. A form reading such a table declares it under
 * `item-list:<tag>`, which HQ's form builder keeps in a project space holding
 * the table (`lib/lookup/constants.ts::FORM_BUILDER_COLLIDING_TAGS`). */
export function lookupTagCollidesWithInstanceName(tag: string): boolean {
	const id = tag.toLowerCase();
	return runtimeInstanceIds.has(id) || id.includes("selected_cases");
}

export function lookupXformInstanceId(tag: string): string {
	return lookupTagCollidesWithInstanceName(tag) ? lookupFixtureId(tag) : tag;
}

/** A session expression reads the suite's fixture, while form logic reads
 * the instance declared inside that form. */
export function lookupInstanceIdForScope(
	scope: SlotProfile["scope"],
): (tag: string) => string {
	return scope === "session" ? lookupFixtureId : lookupXformInstanceId;
}

/**
 * Build the `jr://fixture/...` instance source for a lookup fixture id. The
 * runtime resolves the delivered fixture by the substring after the last `/`,
 * so the source must end with the exact fixture id.
 */
export function lookupFixtureSrc(fixtureId: string): string {
	return `jr://fixture/${fixtureId}`;
}

/** One table's resolved wire vocabulary. */
export interface LookupTableWireNaming {
	readonly tableId: LookupTableId;
	readonly hqManaged?: true;
	readonly tag: string;
	/** The XForm-local id used by instance(), allocated for this fixture. */
	readonly xformInstanceId: string;
	/** `item-list:<tag>` — the suite fixture id and XForm src suffix. */
	readonly fixtureId: string;
	/** `<{tag}_list>` — the fixture's single body element. */
	readonly listElementName: string;
	/** `<{tag}>` — one element per row. */
	readonly rowElementName: string;
	/** Columns in authored `(order_key, column UUID)` order. */
	readonly columns: readonly LookupColumn[];
	readonly fixtureFieldLayout?: readonly string[];
	readonly sourceDeclarations?: {
		readonly fields?: readonly LookupPhysicalFieldDeclaration[];
		readonly rowAttributes?: readonly string[];
	};
	readonly attributes?: LookupTableDefinition["attributes"];
	readonly distribution?: "global" | "assigned";
	/** Resolve a column id to its current wire name; unknown ids throw. */
	readonly wireNameFor: (columnId: LookupColumnId) => string;
	readonly memberNameFor: (
		columnId: LookupColumnId | undefined,
		memberId: LookupMemberId,
	) => string;
}

/** Immutable tableId → wire vocabulary resolver for one emission run. */
export interface LookupWireNaming {
	/** Tables in the snapshot's order. */
	readonly tables: readonly LookupTableWireNaming[];
	/** Resolve a table id; unknown ids throw. */
	readonly tableFor: (tableId: LookupTableId) => LookupTableWireNaming;
	readonly maybeTableFor: (
		tableId: LookupTableId,
	) => LookupTableWireNaming | undefined;
}

/** What a table's wire vocabulary is made of: its id, its tag and its columns. */
export type LookupNamingDefinition = Pick<
	LookupTableDefinition,
	"id" | "tag" | "columns"
> &
	Partial<LookupTableDefinition>;

function tableNaming(
	definition: LookupNamingDefinition,
): LookupTableWireNaming {
	const sourceDeclarations = lookupPhysicalDeclarations(definition);
	const byColumnId = new Map(
		definition.columns.map((column) => [column.id, column.wireName]),
	);
	return {
		tableId: definition.id,
		...(definition.hq?.managedBy === "commcare-hq" && { hqManaged: true }),
		distribution:
			definition.workerAccess ??
			definition.hq?.source?.distribution ??
			"global",
		tag: definition.tag,
		xformInstanceId: lookupXformInstanceId(definition.tag),
		fixtureId: lookupFixtureId(definition.tag),
		listElementName: `${definition.tag}_list`,
		rowElementName: definition.tag,
		columns: definition.columns,
		fixtureFieldLayout: sourceDeclarations.fields?.map(({ name }) => name),
		sourceDeclarations,
		...(definition.attributes && { attributes: definition.attributes }),
		memberNameFor: (columnId, memberId) => {
			const members =
				columnId === undefined
					? definition.attributes
					: definition.columns.find((column) => column.id === columnId)
							?.properties;
			const member = members?.find((item) => item.id === memberId);
			if (!member)
				throw new Error(
					`Lookup detail ${memberId} is unavailable in table ${definition.tag}.`,
				);
			return member.wireName;
		},
		wireNameFor: (columnId) => {
			const wireName = byColumnId.get(columnId);
			if (wireName === undefined) {
				throw new Error(
					`lookupWireNaming: column '${columnId}' is not part of table '${definition.id}' in the validated definitions snapshot. Validation must reject a dangling column reference before emission.`,
				);
			}
			return wireName;
		},
	};
}

/** HQ's definition is ordered, while row storage has one key per name. */
export function lookupCarrierDeclarations(table: LookupTableWireNaming) {
	return {
		fields:
			table.sourceDeclarations?.fields ??
			table.columns.map((column) => ({
				name: column.wireName,
				properties: (column.properties ?? []).map(({ wireName }) => wireName),
				indexed: column.index === "indexed",
			})),
		rowAttributes:
			table.sourceDeclarations?.rowAttributes ??
			(table.attributes ?? []).map(({ wireName }) => wireName),
	};
}

/**
 * Permissive placeholder naming for validator dry-runs. The operation rules
 * run the real emitters to stay coupled to the portability vocabulary; those
 * runs discard their output, and structural validation separately owns
 * dangling identities, so every id resolves to inert placeholder vocabulary
 * here rather than throwing.
 */
export function inertLookupWireNaming(): LookupWireNaming {
	return INERT_NAMING;
}

/** `inertLookupWireNaming`'s one naming. It holds no state, so every caller
 * shares it, and an answer kept by naming is kept once for all of them. */
const INERT_NAMING: LookupWireNaming = (() => {
	const tableFor = (tableId: LookupTableId): LookupTableWireNaming => ({
		tableId,
		tag: "nova_lookup",
		xformInstanceId: "nova_lookup",
		fixtureId: lookupFixtureId("nova_lookup"),
		listElementName: "nova_lookup_list",
		rowElementName: "nova_lookup",
		columns: [],
		wireNameFor: () => "nova_lookup_column",
		memberNameFor: () => "nova_lookup_detail",
	});
	return Object.freeze({
		tables: Object.freeze([]),
		tableFor,
		maybeTableFor: (tableId: LookupTableId) => tableFor(tableId),
	});
})();

/**
 * Naming for a caller with no definitions snapshot that compares printed
 * expressions and reads nothing else from them: the case list order plan's
 * join texts on the validator and Preview paths. Every table and
 * column is named by its own id (`t_<id>`, `c_<id>`, hyphens as
 * underscores, so each name is an XML name), so two expressions print alike
 * under it exactly when they print alike under any real naming. Unlike
 * `inertLookupWireNaming`, which gives every table one name, two different
 * lookup columns never print as one.
 */
export function identityLookupWireNaming(): LookupWireNaming {
	return IDENTITY_NAMING;
}

/** `identityLookupWireNaming`'s one naming. It holds no state, so every
 * caller shares it, and an answer kept by naming is kept once for all of
 * them. */
const IDENTITY_NAMING: LookupWireNaming = (() => {
	const tableFor = (tableId: LookupTableId): LookupTableWireNaming => {
		const tag = `t_${tableId.replaceAll("-", "_")}`;
		return {
			tableId,
			tag,
			xformInstanceId: tag,
			fixtureId: lookupFixtureId(tag),
			listElementName: `${tag}_list`,
			rowElementName: tag,
			columns: [],
			wireNameFor: (columnId) => `c_${columnId.replaceAll("-", "_")}`,
			memberNameFor: (_, id) => `d_${id.replaceAll("-", "_")}`,
		};
	};
	return Object.freeze({
		tables: Object.freeze([]),
		tableFor,
		maybeTableFor: (tableId: LookupTableId) => tableFor(tableId),
	});
})();

/**
 * Derive the resolver from the exact validated definitions. Accepts both the
 * boundary's `lookupSnapshot.definitions` and a validator context's
 * `definitions` — they are the same array object on the compile path.
 */
export function lookupWireNaming(
	definitions: readonly LookupNamingDefinition[],
): LookupWireNaming {
	return namingOf(definitions.length === 0 ? noDefinitions : definitions);
}

const noDefinitions: readonly LookupNamingDefinition[] = Object.freeze([]);
const namingOf = partAnswer(
	"lookup wire naming",
	(definitions: readonly LookupNamingDefinition[]): LookupWireNaming => {
		const tables = definitions.map(tableNaming);
		const byTableId = new Map(tables.map((table) => [table.tableId, table]));
		return {
			tables,
			tableFor: (tableId) => {
				const table = byTableId.get(tableId);
				if (table === undefined) {
					throw new Error(
						`lookupWireNaming: table '${tableId}' is not part of the validated definitions snapshot. Validation must reject a dangling table reference before emission.`,
					);
				}
				return table;
			},
			maybeTableFor: (tableId) => byTableId.get(tableId),
		};
	},
);

/** Every slot printed against a settled catalog shares its column types.
 * A caller working on open definitions still sees each edit. */
const columnTypes = partAnswer(
	"lookup wire column types",
	(tables: readonly LookupTableWireNaming[]) =>
		new Map(tables.map((table) => [table.tableId, lookupReadTypes(table)])),
);

/** The semantic column types from the same validated naming snapshot. */
export function lookupTypeIndexFromNaming(
	naming: LookupWireNaming | undefined,
):
	| ReadonlyMap<LookupTableId, ReadonlyMap<string, CasePropertyDataType>>
	| undefined {
	if (naming === undefined) return undefined;
	return columnTypes(naming.tables);
}
