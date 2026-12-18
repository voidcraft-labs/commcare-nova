import { hqWorkerRow } from "@/lib/commcare/lookup/hqFixtureText";
import { lookupChoiceBaseFindings } from "@/lib/commcare/lookup/selectSourceRows";
import { isQueriedChoiceSlot } from "@/lib/domain/expression/types";

// lib/preview/engine/lookupEvaluation.ts
//
// Lookup-backed choices over one loaded fixture snapshot. A choice list
// evaluates as the itemset Core evaluates: the caller prints the nodeset the
// wire writes (`lib/commcare/lookupOptions.ts::lookupOptionsNodeset`) at the
// Preview target and evaluates it over the fixture instances
// (`xpathInstances.ts::lookupXPathInstances`); this module reads each
// selected row node back as its row and projects the value and label cells.
// The row filter is never folded or evaluated row by row here: `position()`,
// `current()` and every non-row read mean what they mean on the device
// because the device's own text runs over the device's own instance shape.
//
// Blank semantics are the fixture boundary's: a missing cell and a
// stored-empty cell both read as empty text (`lookupFixtureCellText`, the
// wire emits every defined column, an empty element for both).

import {
	type LookupWireNaming,
	lookupWireNaming,
} from "@/lib/commcare/lookup/naming";
import {
	lookupReadText,
	type ResolvedLookupRead,
	resolveLookupRead,
} from "@/lib/commcare/lookup/read";
import { formExpressionSlotValues } from "@/lib/doc/fieldWalk";
import type {
	BlueprintDoc,
	CaseListConfig,
	LookupOptionsSource,
	LookupTableId,
	Uuid,
} from "@/lib/domain";
import { typeCheckerBypassMessage } from "@/lib/domain/expression";
import {
	type AstMapHooks,
	mapExpressionAst,
} from "@/lib/domain/expression/mapAst";
import type { Expression } from "@/lib/domain/expression/types";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import type { LookupRead } from "@/lib/domain/lookupRead";
import { searchConditionOf } from "@/lib/domain/searchConditions";
import type {
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { isXPathNodeSet, type XPathRuntimeValue } from "../xpath/runtimeValues";
import { PreviewDataRefusal } from "./dataRefusal";
import type { LookupChoice } from "./types";

/**
 * One Project lookup snapshot projected for client evaluation:
 * definitions plus complete ordered rows from ONE consistent read,
 * with the wire naming and per-table indexes derived once. Build via
 * {@link previewLookupData}; hold for the surface's own stability
 * contract (the form engine captures one at activation so choices
 * stay stable within a form session; navigation surfaces read the
 * live builder-session cache).
 */
export interface PreviewLookupData {
	readonly projectRevision: string;
	readonly definitions: readonly LookupTableDefinition[];
	readonly rowsByTable: ReadonlyMap<LookupTableId, readonly LookupFixtureRow[]>;
	readonly naming: LookupWireNaming;
	/** Both XForm and suite names point to the same catalog position. */
	readonly tableIndexByInstance: ReadonlyMap<string, number>;
	readonly tablesById: ReadonlyMap<LookupTableId, LookupTableDefinition>;
}

/** Derive the evaluation-ready projection from a fixture snapshot. */
export function previewLookupData(snapshot: {
	readonly projectRevision: string;
	readonly definitions: readonly LookupTableDefinition[];
	readonly rowsByTable: ReadonlyMap<LookupTableId, readonly LookupFixtureRow[]>;
}): PreviewLookupData {
	const rowsByTable = new Map(snapshot.rowsByTable);
	for (const table of snapshot.definitions) {
		const rows = rowsByTable.get(table.id);
		if (rows && table.hq?.managedBy === "commcare-hq")
			rowsByTable.set(
				table.id,
				rows.map((row) => hqWorkerRow(table, row)),
			);
	}
	const naming = lookupWireNaming(snapshot.definitions);
	const tableIndexByInstance = new Map<string, number>();
	for (const [index, table] of naming.tables.entries()) {
		tableIndexByInstance.set(table.xformInstanceId, index);
		tableIndexByInstance.set(table.fixtureId, index);
	}
	return {
		projectRevision: snapshot.projectRevision,
		definitions: snapshot.definitions,
		rowsByTable,
		naming,
		tableIndexByInstance,
		tablesById: new Map(snapshot.definitions.map((table) => [table.id, table])),
	};
}

export type { LookupChoice } from "./types";

function requireTable(
	data: PreviewLookupData,
	tableId: LookupTableId,
	where: string,
): { table: LookupTableDefinition; rows: readonly LookupFixtureRow[] } {
	const table = data.tablesById.get(tableId);
	const rows = data.rowsByTable.get(tableId);
	if (table !== undefined && rows !== undefined) return { table, rows };
	throw new Error(
		typeCheckerBypassMessage({
			where: `lookupEvaluation.${where}`,
			summary: `lookup table \`${tableId}\` is not in the loaded fixture snapshot`,
			expected:
				"the builder session loads every table the doc references before a carrier evaluates; validation rejects unavailable lookup identities at commit",
			received: `a snapshot of ${data.definitions.length} table(s) at Project revision ${data.projectRevision}`,
			hint: "the carrier references a table outside the loaded set. Reload the lookup data for the doc's referenced tables, or repair the doc.",
		}),
	);
}

function requireColumn(
	table: LookupTableDefinition,
	columnId: LookupRead,
	where: string,
): ResolvedLookupRead {
	const column = resolveLookupRead(table, columnId);
	if (column !== undefined) return column;
	throw new Error(
		typeCheckerBypassMessage({
			where: `lookupEvaluation.${where}`,
			summary: `column \`${columnId}\` is not declared on lookup table \`${table.name}\``,
			expected:
				"validation rejects unavailable lookup column identities before a carrier can evaluate",
			received: `table \`${table.id}\` with ${table.columns.length} column(s)`,
			hint: "the definitions snapshot and the doc disagree. Refresh the lookup data; if the column was deleted, the commit validator owns the repair.",
		}),
	);
}

// ── Snapshot coverage ────────────────────────────────────────────────
//
// A snapshot covers only the tables the doc referenced AT FETCH TIME,
// so "a snapshot exists" is NOT "this carrier is decidable": a validly
// committed edit can reference a Project table or a fresh column the
// held snapshot predates. Every evaluation surface asks coverage
// FIRST and treats a miss as its loading state (the generation-keyed
// refetch is already in flight); the requireTable/requireColumn
// throws below then fire only on a genuinely bypassed validator.

interface LookupIdentityCollector {
	covered: boolean;
	check: (tableId: LookupTableId, columnId?: LookupRead) => void;
}

function identityCollector(
	data: PreviewLookupData | undefined,
	requireRows = true,
): LookupIdentityCollector {
	const collector: LookupIdentityCollector = {
		covered: true,
		check: (tableId, columnId) => {
			const table = data?.tablesById.get(tableId);
			if (
				table === undefined ||
				(requireRows && !data?.rowsByTable.has(tableId))
			) {
				collector.covered = false;
				return;
			}
			if (columnId !== undefined && !resolveLookupRead(table, columnId)) {
				collector.covered = false;
			}
		},
	};
	return collector;
}

function coverageHooks(collector: LookupIdentityCollector): AstMapHooks {
	return {
		mapExpression: (expr) => {
			if (expr.kind === "table-lookup") {
				collector.check(expr.tableId, expr.resultColumnId);
			}
			if (expr.kind === "table-rows") collector.check(expr.tableId);
			// Descend — nested `where`s carry the table-column terms.
			return undefined;
		},
		mapTerm: (node) => {
			if (node.kind === "table-column") {
				collector.check(node.tableId, node.columnId);
			}
			return undefined;
		},
	};
}

/**
 * Does the snapshot cover every lookup identity this predicate
 * references? `undefined` data covers exactly the carrier-free case.
 */
export function predicateLookupsCovered(
	predicate: Expression,
	data: PreviewLookupData | undefined,
): boolean {
	const collector = identityCollector(data);
	mapExpressionAst(predicate, coverageHooks(collector));
	return collector.covered;
}

/** Expression twin of {@link predicateLookupsCovered}. */
export function expressionLookupsCovered(
	expression: Expression,
	data: PreviewLookupData | undefined,
): boolean {
	const collector = identityCollector(data);
	mapExpressionAst(expression, coverageHooks(collector));
	return collector.covered;
}

/** Only the expressions that build the request need their tables here.
 * The screen handles prompt defaults and checks separately. */
export function searchRequestLookupsCovered(
	config: CaseListConfig,
	lookup: PreviewLookupData | undefined,
): boolean {
	const condition = searchConditionOf(config);
	return (
		(!condition || expressionLookupsCovered(condition, lookup)) &&
		config.searchInputs.every(
			(input) =>
				input.kind !== "advanced" ||
				expressionLookupsCovered(input.predicate, lookup),
		) &&
		(config.searchFilters ?? []).every(
			(filter) =>
				!("value" in filter) || expressionLookupsCovered(filter.value, lookup),
		)
	);
}

/** Companion expressions compile with table definitions even when the
 * worker's command or restore supplies no fixture rows. Core reports a
 * missing instance only if the expression actually reads it. */
export function companionLookupDefinitionsCovered(
	expression: Expression,
	data: PreviewLookupData | undefined,
): boolean {
	const collector = identityCollector(data, false);
	mapExpressionAst(expression, coverageHooks(collector));
	return collector.covered;
}

/** The lookup-bearing expression slots executed by this entry, including
 * the common questions and writes but only this entry's route. */
export function formLogicLookupExpressions(
	doc: BlueprintDoc,
	formUuid: Uuid,
): readonly Expression[] {
	const content = doc.forms[formUuid]?.shadowOf?.form;
	return [
		...formExpressionSlotValues(doc, formUuid),
		...(content
			? formExpressionSlotValues(doc, content).filter(
					({ ref, path }) =>
						ref.entity === "field" ||
						[
							"openCondition",
							"closeCondition",
							"caseOperations",
							"connect",
						].includes(String(path[0])),
				)
			: []),
	]
		.filter(
			({ ref }) =>
				ref.slot !== "lookup_options_source" && !isQueriedChoiceSlot(ref.slot),
		)
		.map(({ expression }) => expression);
}

/**
 * Whether a snapshot covers every table a form's logic, Connect block and
 * links read. Printing such a read needs the table's naming, so an entry
 * whose logic reads a table waits for the covering snapshot before its engine
 * is built. A choice list's source is left out: its choices have their own
 * loading state.
 */
export function formLogicLookupsCovered(
	doc: BlueprintDoc,
	formUuid: Uuid,
	data: PreviewLookupData | undefined,
): boolean {
	const collector = identityCollector(data);
	for (const { source } of entrySelectionSettings(doc.forms[formUuid]) ?? []) {
		if (source.kind === "table") collector.check(source.table, source.column);
	}
	return (
		collector.covered &&
		formLogicLookupExpressions(doc, formUuid).every((expression) =>
			expressionLookupsCovered(expression, data),
		)
	);
}

/**
 * Does the snapshot cover a lookup-backed select's whole identity —
 * table, value/label columns, and every carrier in its filter?
 */
export function lookupOptionsSourceCovered(
	source: LookupOptionsSource,
	data: PreviewLookupData | undefined,
	sortColumnId?: LookupRead,
): boolean {
	const collector = identityCollector(data);
	collector.check(source.tableId, source.valueColumnId);
	collector.check(source.tableId, source.labelColumnId);
	if (sortColumnId !== undefined) collector.check(source.tableId, sortColumnId);
	if (source.filter !== undefined) {
		mapExpressionAst(source.filter, coverageHooks(collector));
	}
	return collector.covered;
}

/**
 * A lookup-backed select's live choices from its evaluated itemset nodeset:
 * each selected row, projected to its value/label column cell text. Validate the
 * rows actually offered together each time the filter is evaluated.
 *
 * A row node's sibling multiplicity is its position in the table's ordered
 * rows, which is the order the fixture instance holds them in.
 *
 * Without `sortColumnId` the choices keep the nodeset's order, the table's
 * row order, as a form select's without a sort do. With it they are ordered by that
 * column's cell text compared code unit by code unit, ties in row order: the
 * order Core gives an `<itemset>` with a `<sort>`
 * (`ItemsetBinding.sortChoices` compares Java strings with a stable sort),
 * never a locale's collation.
 */
export function checkedChoiceColumns(
	source: LookupOptionsSource,
	data: PreviewLookupData,
	positions: readonly number[],
	sortColumnId?: LookupRead,
	searchPrompt = false,
) {
	const { table, rows } = requireTable(
		data,
		source.tableId,
		"lookupChoicesFromNodeset",
	);
	const valueColumn = requireColumn(
		table,
		source.valueColumnId,
		"lookupChoicesFromNodeset",
	);
	const labelColumn = requireColumn(
		table,
		source.labelColumnId,
		"lookupChoicesFromNodeset",
	);
	const sortColumn =
		sortColumnId === undefined
			? undefined
			: requireColumn(table, sortColumnId, "lookupChoicesFromNodeset");
	const [issue] = lookupChoiceBaseFindings({
		source: { ...source, sortColumnId },
		location: { scope: "app" },
		owner: "This choice list",
		searchPrompt,
		table,
		rows,
		positions,
		valueColumn,
		labelColumn,
	});
	if (issue) throw new Error(issue.message);
	return { table, rows, valueColumn, labelColumn, sortColumn };
}

export function lookupChoicesFromNodeset(
	source: LookupOptionsSource,
	data: PreviewLookupData,
	nodeset: XPathRuntimeValue,
	sortColumnId?: LookupRead,
	searchPrompt = false,
): readonly LookupChoice[] {
	if (!isXPathNodeSet(nodeset))
		throw new Error(
			"A lookup choice list's itemset did not select rows. Preview evaluates the nodeset the form writes, which always names the table's rows.",
		);
	const { table, rows, valueColumn, labelColumn, sortColumn } =
		checkedChoiceColumns(
			source,
			data,
			nodeset.nodes.map((node) => node.fixtureSourceIndex ?? node.multiplicity),
			sortColumnId,
			searchPrompt,
		);
	/* A table with no rows has no row step on a device (a plain
	 * `TreeElement`, no templates), so the itemset's nodeset is an invalid
	 * path and Core's `ItemSetUtils.populateDynamicChoices` refuses the
	 * question rather than offering no choices. */
	if (!nodeset.validPath)
		throw new PreviewDataRefusal({
			kind: "empty-choice-table",
			tableId: table.id,
		});
	const choices: {
		readonly choice: LookupChoice;
		readonly sortText: string;
	}[] = [];
	for (const node of nodeset.nodes) {
		const sourceIndex = node.fixtureSourceIndex ?? node.multiplicity;
		const row = rows[sourceIndex];
		if (row === undefined)
			throw new Error(
				`A lookup choice list selected row ${sourceIndex + 1} of table \`${table.name}\`, which holds ${rows.length} rows in the loaded snapshot.`,
			);
		choices.push({
			choice: {
				key: row.id as string,
				value: lookupReadText(row, source.valueColumnId, valueColumn),
				label: lookupReadText(row, source.labelColumnId, labelColumn),
			},
			sortText:
				sortColumn === undefined
					? ""
					: lookupReadText(
							row,
							sortColumnId ?? source.labelColumnId,
							sortColumn,
						),
		});
	}
	if (sortColumn !== undefined) {
		// `Array.prototype.sort` is stable, and `<` on strings compares UTF-16
		// code units, as Java's `String.compareTo` does.
		choices.sort((a, b) =>
			a.sortText < b.sortText ? -1 : a.sortText > b.sortText ? 1 : 0,
		);
	}
	return choices.map((entry) => entry.choice);
}
