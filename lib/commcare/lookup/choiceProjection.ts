import type { LookupOptionsSourceCarrier } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import { slotContext } from "@/lib/domain/expression/context";
import type { Expression, SlotContextRef } from "@/lib/domain/expression/types";
import { lookupReadTypes } from "@/lib/domain/lookupRead";
import type {
	LookupFixtureDataSnapshot,
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import { lookupXPathInstances } from "@/lib/preview/engine/xpathInstances";
import { evaluateRuntime } from "@/lib/preview/xpath/evaluator";
import {
	invalidPathError,
	isXPathNodeSet,
	type XPathInstance,
	type XPathNode,
} from "@/lib/preview/xpath/runtimeValues";
import { searchChoiceDeclarations } from "../hq/searchChoiceDeclarations";
import { toWireNodes } from "../xpath/wire/fromExpression";
import { serializeWire } from "../xpath/wire/serialize";
import type { ChoiceFormEntry } from "./choiceReachability";
import { lookupWireNaming } from "./naming";
import { lookupReadCandidates, resolveLookupRead } from "./read";
import type { FixtureAtom } from "./row";

export type ChoiceRole = "label" | "value" | "sort";
export type ChoiceProjectionFixtures = Pick<
	LookupFixtureDataSnapshot,
	"definitions" | "rowsByTable" | "projectRevision"
> & {
	readonly stagedInstances?: ReadonlyMap<
		LookupTableDefinition["id"],
		(id: string) => XPathInstance
	>;
};

export function choiceFixtureResolver(
	doc: BlueprintDoc,
	owner: LookupOptionsSourceCarrier["owner"],
	tables: readonly LookupTableDefinition[],
	needed: ReadonlySet<string>,
	fixtures?: ChoiceProjectionFixtures,
) {
	const naming = lookupWireNaming(tables);
	const references = new Map(
		tables.flatMap((definition) => {
			const wireTable = naming.tableFor(definition.id);
			const id =
				owner.kind === "search-input"
					? wireTable.fixtureId
					: wireTable.xformInstanceId;
			return needed.has(id) ? [[id, definition] as const] : [];
		}),
	);
	const declarations =
		fixtures && owner.kind === "search-input" && references.size
			? searchChoiceDeclarations(
					doc,
					naming,
					owner.moduleUuid,
					new Set(references.keys()),
				)
			: undefined;
	const available = new Map<string, XPathInstance | null>();
	return function resolveFixture(id: string) {
		if (fixtures === undefined) return undefined;
		if (available.has(id)) return available.get(id) ?? undefined;
		const definition = references.get(id);
		const declared =
			owner.kind === "field" || declarations?.get(id) === `jr://fixture/${id}`;
		const rows =
			definition && declared && fixtures.rowsByTable.get(definition.id);
		const staged =
			definition && declared && fixtures.stagedInstances?.get(definition.id);
		const fixture = staged
			? staged(id)
			: definition && rows
				? lookupXPathInstances(
						previewLookupData({
							projectRevision: fixtures.projectRevision,
							definitions: [definition],
							rowsByTable: new Map([[definition.id, rows]]),
						}),
						{ includeFixtureAliases: true },
					).get(id)
				: undefined;
		available.set(id, fixture ?? null);
		return fixture;
	};
}

/** Keep the identity of the occurrence the worker selected, so general
 * publication can validate the original cell bytes, including large slots. */
export function compileChoiceProjection(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	role: ChoiceRole,
	expression: Expression,
	entry?: ChoiceFormEntry,
	fixtures?: ChoiceProjectionFixtures,
) {
	const { owner } = carrier;
	const ref: SlotContextRef =
		owner.kind === "field"
			? {
					entity: "field",
					uuid: owner.fieldUuid,
					slot:
						role === "label"
							? "choice_row_label"
							: role === "value"
								? "choice_row_value"
								: "choice_row_sort",
				}
			: {
					entity: "module",
					uuid: owner.moduleUuid,
					member: { searchInputUuid: owner.inputUuid },
					slot:
						role === "label"
							? "search_choice_label"
							: role === "value"
								? "search_choice_value"
								: "search_choice_sort",
				};
	const tables = [
		table,
		...(fixtures?.definitions.filter(({ id }) => id !== table.id) ?? []),
	];
	const types = slotContext(
		doc,
		ref,
		new Map(
			tables.map((definition) => [definition.id, lookupReadTypes(definition)]),
		),
	);
	if (!types) throw new Error("The projected choice has no form context.");
	const naming = lookupWireNaming(tables);
	const wire = toWireNodes(expression, {
		target: "preview",
		form: entry?.projection,
		types,
		bindings: {
			lookup: {
				naming,
				instanceScope: owner.kind === "field" ? "xform" : "suite",
			},
		},
	});
	const { text: xpath, instances } = serializeWire(wire, { target: "preview" });
	const needed = new Set([...instances].map(({ id }) => id));
	const resolveFixture = choiceFixtureResolver(
		doc,
		owner,
		tables,
		needed,
		fixtures,
	);
	const read =
		role === "label"
			? carrier.source.labelColumnId
			: role === "value"
				? carrier.source.valueColumnId
				: carrier.source.sortColumnId;
	const resolved = read && resolveLookupRead(table, read);
	if (!resolved || !read)
		throw new Error("The projected choice lost its source column.");
	return (
		row: LookupFixtureRow,
		contextNode: XPathNode,
	): FixtureAtom | "ambiguous" | undefined => {
		const selected = evaluateRuntime(xpath, {
			getValue: () => undefined,
			contextPath: "",
			...entry?.context,
			resolveXPathInstance: resolveFixture,
			contextNode,
			originalContextNode: contextNode,
			position: undefined,
		});
		if (!isXPathNodeSet(selected))
			throw new Error("A choice must select values from its row.");
		if (!selected.validPath) throw invalidPathError(selected);
		const [node, extra] = selected.nodes;
		if (extra) return "ambiguous";
		if (!node) return undefined;
		if (!resolved.column)
			return lookupReadCandidates(row, read, resolved).next().value?.output;
		const column = resolved.column;
		const occurrence =
			node.kind === "attribute"
				? node.parent()?.multiplicity
				: node.multiplicity;
		if (occurrence === undefined)
			throw new Error("A choice detail has no fixture occurrence.");
		for (const item of lookupReadCandidates(row, read, resolved)) {
			const slot = item.output?.slot;
			if (
				slot?.kind === "cell" ||
				(slot &&
					"index" in slot &&
					slot.columnId === column.id &&
					slot.index === occurrence)
			)
				return item.output;
		}
		throw new Error(
			"The choice projection selected a value outside its source row.",
		);
	};
}
