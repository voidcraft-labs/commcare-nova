import type { BlueprintDoc } from "./blueprint";
import { walkExpressionNodes } from "./expression/walk";
import {
	type Column,
	effectiveCaseSearchConfig,
	type Module,
	moduleFormsReadSearch,
	moduleSearchWorkflow,
	projectSearchOf,
	searchInputRequestKey,
} from "./modules";
import type { SearchResultDetailText } from "./searchResultDetailShape";
import type { Uuid } from "./uuid";

type CalculatedColumn = Extract<Column, { kind: "calculated" }>;
type ResolvedResultText = { readonly localText: string } & (
	| { readonly text: string }
	| {
			readonly inputName: string;
			readonly inputUuid?: Uuid;
			readonly prefix: string;
			readonly suffix: string;
			readonly onList?: true;
			readonly explicitString?: true;
	  }
);

function startsWithSearch(module: Module): boolean {
	const workflow = moduleSearchWorkflow(module);
	return workflow === "searchFirst" || workflow === "skipToResults";
}

function literalText(column: CalculatedColumn): string | undefined {
	const expr = column.expression;
	return expr.kind === "term" &&
		expr.term.kind === "literal" &&
		typeof expr.term.value === "string"
		? expr.term.value
		: undefined;
}

/** Read a submitted value only on the Web Apps route that supplied it. */
export function resolveSearchResultDetailText(
	doc: Pick<BlueprintDoc, "appSettings">,
	module: Module,
	column: CalculatedColumn,
	branch: SearchResultDetailText,
): ResolvedResultText | undefined {
	return doc.appSettings.runsOnlyOn === "web-apps"
		? resolveSearchResultDetailRoute(module, column, branch)
		: undefined;
}

/** Check the route and column shape before the reader offers platform choices. */
export function resolveSearchResultDetailRoute(
	module: Module,
	column: CalculatedColumn,
	branch: SearchResultDetailText,
): ResolvedResultText | undefined {
	const config = module.caseListConfig;
	const onList = "onList" in branch && branch.onList === true;
	if (
		config === undefined ||
		!startsWithSearch(module) ||
		moduleFormsReadSearch(module) ||
		projectSearchOf(module) !== undefined ||
		config.selection !== undefined ||
		config.detailTabs !== undefined ||
		config.detailTile !== undefined ||
		(onList
			? column.notOnList === true ||
				column.visibleInList === false ||
				column.visibleInDetail !== false ||
				module.caseListMenuItem !== undefined ||
				config.tile !== undefined
			: column.notOnList !== true || column.visibleInDetail === false) ||
		column.sort !== undefined ||
		column.texts !== undefined ||
		column.showAs !== undefined ||
		column.loadBehavior !== undefined ||
		column.rowField !== undefined
	)
		return;
	const localText = literalText(column);
	if (
		localText === undefined ||
		!canPrint(localText) ||
		(onList && localText !== "")
	)
		return;
	if ("text" in branch) {
		return canPrint(branch.text) ? { text: branch.text, localText } : undefined;
	}
	const explicitString = "explicitString" in branch && branch.explicitString;
	if (explicitString && !onList) return;
	const bound = "inputUuid" in branch;
	const prompt = config.searchInputs.find((input) =>
		bound
			? input.uuid === branch.inputUuid
			: searchInputRequestKey(input) === branch.unboundInputName,
	);
	if (
		(bound && prompt === undefined) ||
		!canPrint(branch.prefix) ||
		!canPrint(branch.suffix)
	)
		return;
	const inputName = bound
		? prompt && searchInputRequestKey(prompt)
		: branch.unboundInputName;
	if (
		inputName === undefined ||
		!canPrint(inputName) ||
		(prompt &&
			config.searchInputs.some(
				(other) =>
					other.uuid !== prompt.uuid &&
					searchInputRequestKey(other) === inputName,
			))
	)
		return;
	return {
		inputName,
		...(prompt && { inputUuid: prompt.uuid }),
		prefix: branch.prefix,
		suffix: branch.suffix,
		localText,
		...(onList && { onList }),
		...(explicitString && { explicitString: true }),
	};
}

function canPrint(text: string): boolean {
	return !(text.includes("'") && text.includes('"'));
}

export function searchResultCalculationCanRun(
	module: Module,
	column: CalculatedColumn,
): boolean {
	const result = column.searchResultCalculation;
	const config = module.caseListConfig;
	const onList = column.visibleInList !== false && column.notOnList !== true;
	const onDetail = column.visibleInDetail !== false;
	if (
		!result ||
		!config ||
		effectiveCaseSearchConfig(module) === undefined ||
		projectSearchOf(module) ||
		column.searchResultDetail ||
		column.sort ||
		column.rowField ||
		(config.detailTile && onDetail) ||
		(config.tile && onList)
	)
		return false;
	return (
		!result.searchOnly ||
		(startsWithSearch(module) &&
			module.caseListMenuItem === undefined &&
			(onDetail || onList))
	);
}

export function showsSearchResultOnDetail(
	column: ResolvedResultText | ResolvedResultCalculation,
): boolean {
	return "onDetail" in column
		? column.onDetail
		: !("onList" in column && column.onList);
}

type ResolvedResultCalculation = {
	readonly inputUuids: readonly Uuid[];
	readonly onList: boolean;
	readonly onDetail: boolean;
};

/** Columns and the submitted values each is allowed to read on Results. */
export function searchResultDetailColumns(
	doc: Pick<BlueprintDoc, "appSettings">,
	module: Module,
) {
	if (doc.appSettings.runsOnlyOn !== "web-apps") return [];
	return (module.caseListConfig?.columns ?? []).flatMap<
		(ResolvedResultText | ResolvedResultCalculation) & {
			columnUuid: Column["uuid"];
		}
	>((column) => {
		if (column.kind !== "calculated") return [];
		if (
			column.searchResultCalculation &&
			searchResultCalculationCanRun(module, column)
		) {
			const inputUuids = new Set<Uuid>();
			walkExpressionNodes(column.searchResultCalculation.expression, (node) => {
				if (node.kind === "term" && node.term.kind === "input")
					inputUuids.add(node.term.searchInputUuid);
			});
			return [
				{
					columnUuid: column.uuid,
					inputUuids: [...inputUuids],
					onList: column.visibleInList !== false && column.notOnList !== true,
					onDetail: column.visibleInDetail !== false,
				},
			];
		}
		if (!column.searchResultDetail) return [];
		const resolved = resolveSearchResultDetailText(
			doc,
			module,
			column,
			column.searchResultDetail,
		);
		return resolved ? [{ columnUuid: column.uuid, ...resolved }] : [];
	});
}
