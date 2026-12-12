import { type Expression, isExpression } from "@/lib/domain/expression/types";
import type { Uuid } from "@/lib/domain/uuid";
import { canonicalJsonText } from "@/lib/utils/canonicalJsonText";
import type { AuthoringScopeOptions } from "./bindings";
import type { AuthoringPath } from "./schema";

function member(value: unknown, key: string | number): unknown {
	return value !== null &&
		typeof value === "object" &&
		Object.hasOwn(value, key)
		? (value as Record<string | number, unknown>)[key]
		: undefined;
}

/** Match a member by its saved identity, never an array index from a tool
 * call. A new member has no current expression even if it occupies the
 * position of a member the edit removed. */
function priorMember(
	list: unknown,
	item: unknown,
	collection: unknown,
): unknown {
	if (!Array.isArray(list)) return undefined;
	if (collection === "writes" || collection === "links") {
		const key = collection === "writes" ? "property" : "identifier";
		const name = member(item, key);
		if (typeof name !== "string") return undefined;
		return list.find(
			(row) =>
				member(row, key) === name &&
				(key === "identifier" ||
					canonicalJsonText(member(row, "via") ?? []) ===
						canonicalJsonText(member(item, "via") ?? [])),
		);
	}
	const uuid =
		member(item, "uuid") ?? member(item, "tabUuid") ?? member(item, "sortUuid");
	return typeof uuid === "string"
		? list.find((row) => member(row, "uuid") === uuid)
		: undefined;
}

/** A record edit can reuse only its own addressed value from this invocation's
 * snapshot. Additions and replacements without a saved identity start fresh. */
export function currentRecordExpression(
	tool: string,
	input: Record<string, unknown>,
	path: AuthoringPath,
	{ doc, moduleUuid, formUuid }: AuthoringScopeOptions,
	fieldUuid: Uuid | undefined,
): Expression | undefined {
	const menu = moduleUuid ? doc.modules[moduleUuid] : undefined;
	const form = formUuid ? doc.forms[formUuid] : undefined;
	const list = menu?.caseListConfig;
	const search = menu?.caseSearchConfig;
	let source: unknown;
	let start = 0;
	switch (tool) {
		case "updateModule":
			if (path[0] === "register_from_case_list") {
				const action = menu?.caseListRegistrationForm;
				if (
					action?.kind !== "always" ||
					member(input.register_from_case_list, "formUuid") !== action.formUuid
				)
					return undefined;
				source = action.showWhen;
				start = 2;
			} else source = menu;
			break;
		case "updateForm":
			source = form;
			break;
		case "editField":
			source = fieldUuid ? doc.fields[fieldUuid] : undefined;
			start = 1;
			break;
		case "updateCaseOperation":
			source = form?.caseOperations?.find(
				(op) => op.uuid === input.operationUuid,
			);
			start = 1;
			break;
		case "updateCaseListColumn":
			source = list?.columns.find((item) => item.uuid === input.columnUuid);
			start = 1;
			break;
		case "updateSearchInput":
			source = list?.searchInputs.find(
				(item) => item.uuid === input.searchInputUuid,
			);
			start = 1;
			break;
		case "setCaseDetailTabs":
			source = list?.detailTabs;
			start = 1;
			break;
		case "editSearchFilter":
			source = priorMember(list?.searchFilters, input.change, "searchFilters");
			start = 1;
			break;
		case "configureProjectSearch":
			source =
				search && "projectSearch" in search
					? search.projectSearch?.defaults
					: undefined;
			start = 2;
			break;
		case "setCaseSearchAdvanced":
		case "setCaseSearchDisplay":
			source = search;
			break;
		case "setCaseListFilter":
			return input.surface === "search" ? list?.searchCondition : list?.filter;
		case "configureCaseList":
			source = path[0] === "searchButtonDisplayCondition" ? search : list;
			break;
		case "setCaseListTile":
			source = list;
			break;
		default:
			return undefined;
	}
	let requested: unknown = input;
	for (const [index, key] of path.entries()) {
		requested = member(requested, key);
		if (index < start) continue;
		source =
			typeof key === "number"
				? priorMember(source, requested, path[index - 1])
				: member(source, key);
	}
	return isExpression(source) ? source : undefined;
}
