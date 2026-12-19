import {
	type BlueprintDoc,
	type CaseListConfig,
	type Column,
	type Module,
	moduleFormsReadSearch,
	type Uuid,
} from "@/lib/domain";
import {
	documentAnswer,
	documentAnswerBy,
	partAnswer,
	partAnswerBy,
} from "@/lib/domain/answers";
import { moduleCaseTypeForActions } from "@/lib/domain/basicCaseSlots";
import {
	caseContextLine,
	resolveCaseFormContext,
} from "@/lib/domain/caseFormContext";
import { detailEntrySupplies } from "@/lib/domain/entryDatumSupplies";
import {
	checkExpression,
	type DatumRef,
	type Expression,
	slotContext,
	walkExpression,
} from "@/lib/domain/expression";
import { datumRefKey } from "@/lib/domain/expression/types";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import {
	readsOnlySearchAnswers,
	readsSearchInstance,
	resolveSearchResultDetailText,
} from "@/lib/domain/searchResultDetail";
import {
	opensWithoutInlineSearch,
	searchResultPlacementCheck,
} from "@/lib/domain/searchResultPlacements";
import { detailBindings } from "../../../suite/case-list/detailBindings";
import { validationError } from "../../errors";
import {
	type LookupTypeIndex,
	semanticCheckErrors,
} from "../../lookupTypeContext";
import { namedTileAnswerEdit, publishedNamedTileFields } from "./shared";

export function caseFormContext(
	mod: Module,
	uuid: Uuid,
	doc: BlueprintDoc,
	tables?: LookupTypeIndex,
) {
	const config = mod.caseListConfig;
	const source = config?.contextAboveForm;
	if (!source) return [];
	const invalid = (reason: string) => [
		validationError(
			"CASE_FORM_CONTEXT_INVALID",
			"module",
			reason,
			{ moduleUuid: uuid, moduleName: mod.name },
			{ reason },
		),
	];
	if (moduleCaseTypeForActions(doc, uuid) === "")
		return invalid(
			"This menu needs a case list or a form that opens a case to show its context.",
		);
	if (config?.selection)
		return invalid(
			"A case context above forms needs one selected case. Choose one case at a time or remove the context.",
		);
	const expand = source.kind !== "line" && source.expandDetails;
	const inline = expand
		? resolveCaseFormContext(doc.modules, uuid)?.inlineModuleUuid
		: undefined;
	if (source.kind === "menu-tile") {
		const target = doc.modules[source.moduleUuid];
		if (
			!target ||
			moduleCaseTypeForActions(doc, target.uuid) !== mod.caseType ||
			!target.caseListConfig?.tile
		)
			return invalid(
				"Choose another menu that shows this case type and has a Results tile.",
			);
		if (target.uuid !== uuid) {
			const unavailable = borrowedDetailDependency(
				doc,
				mod,
				target,
				inline === target.uuid,
			);
			if (unavailable) return invalid(unavailable);
		}
	}

	const expression = caseContextLine(source);
	if (expression) {
		if (config?.tile?.persistOnForms)
			return invalid(
				"Choose the case tile or the one-line context to show above the form.",
			);
		const ctx = slotContext(
			doc,
			{ entity: "module", uuid, slot: "case_form_context_line" },
			tables,
		);
		if (!ctx) return invalid("This context needs a case to read.");
		const [error] = semanticCheckErrors(checkExpression(expression, ctx));
		if (error)
			return invalid(
				`The context above the form needs a value this case can show. ${error.message}`,
			);
	}
	if (expand) {
		const owner = inline ? doc.modules[inline] : undefined;
		if (!owner?.caseListConfig)
			return invalid(
				"Expandable case context needs a tile that stays on screen and at least one field shown in Details.",
			);
		if (
			expandedDetailsReadSearch(owner.caseListConfig.columns) &&
			!expansionSuppliesSearch(doc, uuid, owner.uuid)
		)
			return invalid(
				"These Details use Search results or answers that aren’t available above the form. Choose Details that use the selected case or turn off expansion.",
			);
	}
	return [];
}

/** Expansion keeps the selecting menu's inline query. A separate Search
 * ends before the form opens, and another menu's query can use the same
 * instance name for different answers. */
export function expansionSuppliesSearch(
	doc: BlueprintDoc,
	menu: Uuid,
	owner: Uuid,
): boolean {
	return (
		menu === owner &&
		moduleFormsReadSearch(doc.modules[menu]) &&
		detailEntrySupplies(doc, menu).searchResults?.module === owner
	);
}

/** A menu can borrow another menu's tile, expand its Details or fall
 * back to its own. The reader and editor both need the inverse view
 * of the gate's per-menu check, once per document. */
export const formSearchPlacements = documentAnswer(
	"Query owners missing from borrowed tiles and expandable Details",
	(doc) => {
		const expandedWithoutSearch = new Set<Uuid>();
		const borrowedTiles = new Map<Uuid, { all: Uuid[]; expanded: Uuid[] }>();
		for (const menu of doc.moduleOrder) {
			const context = resolveCaseFormContext(doc.modules, menu);
			if (context?.kind === "tile" && context.sourceModuleUuid !== menu) {
				const source = context.sourceModuleUuid;
				let borrowers = borrowedTiles.get(source);
				if (!borrowers) {
					borrowers = { all: [], expanded: [] };
					borrowedTiles.set(source, borrowers);
				}
				borrowers.all.push(menu);
				if (context.inlineModuleUuid === source) borrowers.expanded.push(menu);
			}
			const owner = context?.inlineModuleUuid;
			if (owner && !expansionSuppliesSearch(doc, menu, owner))
				expandedWithoutSearch.add(owner);
		}
		return { expandedWithoutSearch, borrowedTiles };
	},
	{ heldWhileDeriving: true },
);

/** Core counts the local root too, so a roster guard still takes the
 * Search branch. Fixed labels and calculations over just the row need
 * no query. */
export function expandedColumnReadsSearch(column: Column): boolean {
	if (column.kind !== "calculated" || column.visibleInDetail === false)
		return false;
	const text = column.searchResultDetail;
	if (text && !("text" in text)) return true;
	const result = column.searchResultCalculation;
	if (result) return readsSearchInstance(result.expression);
	// A case-list menu item can move the same inline answer to the
	// ordinary slot. Its owner and the required query have not changed.
	return (
		readsOnlySearchAnswers(column.expression) &&
		readsSearchInstance(column.expression)
	);
}

const expandedDetailsReadSearch = partAnswer(
	"Search reads in expanded Details",
	(columns: readonly Column[]) => columns.some(expandedColumnReadsSearch),
);

function borrowedTileReadsAnswer(column: Column) {
	return (
		column.kind === "calculated" &&
		!column.searchResultCalculation &&
		readsOnlySearchAnswers(column.expression) &&
		readsSearchInstance(column.expression)
	);
}

function onBorrowedTile(column: Column) {
	return column.visibleInList !== false && !column.notOnList;
}

/** One layout can appear above many menus' forms. Their own queries
 * cannot supply the answers bound to the tile's prompts. */
export const borrowedTileFields = partAnswerBy(
	"Calculated fields and Search answers used by a borrowed tile",
	(named: ReadonlySet<Uuid> | undefined) => named,
	(layout: CaseListConfig, named) => {
		const shown = new Set<Uuid>();
		const answers = new Set<Uuid>();
		for (const column of layout.columns) {
			if (!onBorrowedTile(column)) continue;
			if (column.kind === "calculated") {
				if (named && !named.has(column.uuid)) continue;
				if (borrowedTileReadsAnswer(column)) answers.add(column.uuid);
			}
			shown.add(column.uuid);
		}
		return { shown, answers };
	},
	{ heldWhileDeriving: true },
);

/** Test the same active branches as the three gates. Restore can
 * display Details even with the list field dropped from a named tile.
 * Only consult the candidate's sort when a list needs its answer. */
const columnPlacementIssue = documentAnswerBy(
	"Missing cases or Search data after a column edit",
	(owner: Uuid) => owner,
	(doc, owner) => {
		const menu = menuWithInheritedCaseSettings(doc, owner);
		if (!menu) return;
		const { expandedWithoutSearch, borrowedTiles } = formSearchPlacements(doc);
		const available = searchResultPlacementCheck(doc);
		const named =
			menu.caseListConfig?.tile?.namedSlots && namedTileAnswerEdit(doc, owner);
		const borrowers = borrowedTiles.get(owner);
		const tile = borrowers && borrowedDependencyCheck(doc, menu, borrowers.all);
		const detail = borrowers?.expanded.length
			? borrowedDependencyCheck(doc, menu, borrowers.expanded)
			: undefined;
		const missingSearch =
			"This column can open without running its Search. You can use a property of the selected case instead.";
		const missingOnTile = (field: Column) => {
			if (!available(menu, field, new Set([field.uuid]), "short"))
				return missingSearch;
			if (tile && onBorrowedTile(field))
				return borrowedTileReadsAnswer(field)
					? MISSING_TILE_ANSWER
					: tile([field]);
		};
		return (column: Extract<Column, { kind: "calculated" }>) => {
			if (expandedWithoutSearch.has(owner) && expandedColumnReadsSearch(column))
				return missingSearch;
			if (!available(menu, column, undefined)) return missingSearch;
			if (column.visibleInDetail !== false && detail) {
				const issue = detail([column]);
				if (issue) return issue;
			}
			const issue = missingOnTile(column);
			return issue && named ? named(column, issue, missingOnTile) : issue;
		};
	},
	{ heldWhileDeriving: true },
);

/** A submitted-answer label can depend on a query even if the ordinary
 * calculation is only a literal. Check its own route and the complete
 * proposed display both in the selector and when restoring a draft. */
const resultTextAvailable = documentAnswerBy(
	"Submitted Search labels available on the column's displays",
	(owner: Uuid) => owner,
	(doc, owner) => {
		const menu = menuWithInheritedCaseSettings(doc, owner);
		const expanded = formSearchPlacements(doc).expandedWithoutSearch.has(owner);
		return (column: Extract<Column, { kind: "calculated" }>) =>
			!!menu &&
			!!column.searchResultDetail &&
			!(expanded && expandedColumnReadsSearch(column)) &&
			!!resolveSearchResultDetailText(
				doc,
				menu,
				column,
				column.searchResultDetail,
			);
	},
	{ heldWhileDeriving: true },
);

/** Both a display swap and an expression edit keep this column's
 * visibility and tile membership. Its physical sort can move. */
export function editorSearchPlacements(
	doc: BlueprintDoc,
	menu: Module,
	column: Column,
) {
	const { expandedWithoutSearch, borrowedTiles } = formSearchPlacements(doc);
	const named =
		menu.caseListConfig?.tile?.namedSlots &&
		publishedNamedTileFields(doc, menu.uuid);
	const expanded =
		column.visibleInDetail !== false && expandedWithoutSearch.has(menu.uuid);
	const borrowed = borrowedTiles.has(menu.uuid) && onBorrowedTile(column);
	const opens = (fields: ReadonlySet<Uuid> | undefined) =>
		opensWithoutInlineSearch(doc, menu, column, fields);
	const current =
		expanded ||
		(borrowed && (!named || named.has(column.uuid))) ||
		opens(named);
	const affected =
		current || borrowed || (named && opens(new Set([column.uuid])));
	return {
		opensWithoutInlineSearch: current,
		resultTextAvailable: resultTextAvailable(doc, menu.uuid),
		...(affected && {
			columnPlacementIssue: columnPlacementIssue(doc, menu.uuid),
		}),
	};
}

const MISSING_TILE_ANSWER =
	"This tile reads a Search answer that this menu does not supply. Choose a layout that uses the selected case or a search shared by both menus.";

/** The borrowed tile keeps the owner's wire expressions; the menu that chose
 * the case supplies the worker session. A borrowed calculated field or data
 * tab can only read earlier choices and query results that exist there too. */
function borrowedDetailDependency(
	doc: BlueprintDoc,
	menu: Module,
	owner: Module,
	expanded: boolean,
): string | undefined {
	const layout = owner.caseListConfig;
	if (!layout) return;
	const named =
		layout.tile?.namedSlots && publishedNamedTileFields(doc, owner.uuid);
	const tile = borrowedTileFields(layout, named);
	if (tile.answers.size) return MISSING_TILE_ANSWER;
	const check = borrowedDependencyCheck(doc, owner, [menu.uuid]);
	return check(layout.columns, tile.shown, expanded);
}

/** The commit gate checks one borrowing menu's entire display. The
 * picker checks one proposed column against all menus showing it.
 * Index supplies once and compare each distinct reference only once
 * across the options in a picker. */
function borrowedDependencyCheck(
	doc: BlueprintDoc,
	owner: Module,
	borrowers: readonly Uuid[],
) {
	const source = detailBindings(doc, owner);
	const destinations = borrowers.map((id) =>
		detailBindings(doc, doc.modules[id]),
	);
	const rows = borrowers.every(
		(id) => !!detailEntrySupplies(doc, id).searchResults,
	);
	const selections = new Map<string, boolean>();
	const inputs = new Map<Uuid, boolean>();
	function supplies(ref: DatumRef) {
		const key = datumRefKey(ref);
		if (!selections.has(key)) {
			const expected = source.datumId?.(ref);
			selections.set(
				key,
				!!expected &&
					destinations.every((target) => target.datumId?.(ref) === expected),
			);
		}
		return selections.get(key);
	}
	function suppliesInput(input: Uuid) {
		if (!inputs.has(input))
			inputs.set(
				input,
				destinations.every((target) => !!target.searchInputNames?.has(input)),
			);
		return inputs.get(input);
	}
	return (
		columns: readonly Column[],
		shown?: ReadonlySet<Uuid>,
		expanded = false,
	) => {
		let missingSelection = false;
		let missingInput = false;
		let usesSearchRows = false;
		function read(
			value: Expression | undefined,
			checkInputs = true,
			checkRows = true,
		) {
			if (!value) return;
			walkExpression(value, {
				visitExpression(node) {
					if (
						checkRows &&
						node.kind === "cases" &&
						node.source === "search-results"
					)
						usesSearchRows = true;
					if (
						node.kind === "selected-cases" &&
						!supplies({ kind: "selected-case", module: node.module })
					)
						missingSelection = true;
				},
				visitTerm(term) {
					if (term.kind === "session-datum" && !supplies(term.datum))
						missingSelection = true;
					if (
						checkInputs &&
						term.kind === "input" &&
						!suppliesInput(term.searchInputUuid)
					)
						missingInput = true;
					if (
						checkRows &&
						term.kind === "prop" &&
						term.via &&
						moduleFormsReadSearch(owner)
					)
						usesSearchRows = true;
				},
			});
		}
		for (const column of columns) {
			if (
				shown &&
				!shown.has(column.uuid) &&
				(!expanded || column.visibleInDetail === false)
			)
				continue;
			if (column.kind === "calculated") {
				// Core's roster test always takes the Results arm on a case
				// row. The expansion checks that arm's reachable Search reads.
				// Earlier selections still have to be supplied by this menu.
				if (column.searchResultCalculation)
					read(column.searchResultCalculation.expression, false, false);
				else
					read(column.expression, !readsOnlySearchAnswers(column.expression));
			} else if (column.via && moduleFormsReadSearch(owner))
				usesSearchRows = true;
		}
		if (expanded)
			for (const tab of owner.caseListConfig?.detailTabs ?? []) {
				read(tab.displayCondition);
				const source = tab.rowSource;
				if (source?.kind === "children") {
					if (moduleFormsReadSearch(owner)) usesSearchRows = true;
					read(source.condition);
				} else if (source) read(source.rows);
			}
		if (missingSelection)
			return "This tile reads an earlier case choice that this menu does not supply. Choose a layout that uses the selected case or the same earlier choice.";
		if (missingInput) return MISSING_TILE_ANSWER;
		if (usesSearchRows && !rows)
			return "These Details read search results. Choose a menu whose search opens before the worker selects a case, or choose Details that read cases on the device.";
	};
}
