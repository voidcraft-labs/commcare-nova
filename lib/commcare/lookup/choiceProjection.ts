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
>;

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
	const declarations =
		fixtures && owner.kind === "search-input" && needed.size
			? searchChoiceDeclarations(doc, naming, owner.moduleUuid, needed)
			: undefined;
	const available = new Map<string, XPathInstance>();
	function resolveFixture(id: string) {
		const cached = available.get(id);
		if (cached !== undefined || fixtures === undefined) return cached;
		const definition = tables.find((candidate) => {
			const wireTable = naming.tableFor(candidate.id);
			return owner.kind === "search-input"
				? id === wireTable.fixtureId &&
						declarations?.get(id) === `jr://fixture/${wireTable.fixtureId}`
				: id === wireTable.xformInstanceId;
		});
		if (definition === undefined) return undefined;
		const rows = fixtures.rowsByTable.get(definition.id);
		if (rows === undefined) return undefined;
		const fixtureData = previewLookupData({
			projectRevision: fixtures.projectRevision,
			definitions: [definition],
			rowsByTable: new Map([[definition.id, rows]]),
		});
		const fixture = lookupXPathInstances(fixtureData, {
			includeFixtureAliases: true,
		}).get(id);
		if (fixture !== undefined) available.set(id, fixture);
		return fixture;
	}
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
			resolveXPathInstance: (id) =>
				entry?.context.resolveXPathInstance?.(id) ?? resolveFixture(id),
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
