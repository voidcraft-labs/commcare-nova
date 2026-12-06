import {
	searchesTopLevelCaseKeyword,
	searchIndexedValueKind,
} from "@/lib/domain/expression/searchIndexedComparison";
import {
	parseSearchJson,
	searchJsonTermObject,
	searchJsonTerms,
	searchJsonTruthy,
} from "@/lib/domain/expression/searchJson";
import type { ComparisonKind, Expression } from "@/lib/domain/expression/types";
import { SYSTEM_DATETIME_CASE_PROPERTIES } from "@/lib/domain/standardCaseProperties";

type ValueList = Extract<Expression, { kind: "value-list" }>;

/** Check fixed JSON against the particular native query that consumes it.
 * Some shapes are legal for one property and fail with another. */
export function rejectedSearchJsonComparison(
	kind: ComparisonKind,
	anchor: Expression,
	list: ValueList,
): boolean {
	if (!list.nativeJson || anchor.kind !== "term") return false;
	const property =
		anchor.term.kind === "prop" && !anchor.term.searchStoredKey
			? anchor.term.property
			: anchor.term.kind === "case-row-type"
				? "case_type"
				: undefined;
	const dates =
		property !== undefined && SYSTEM_DATETIME_CASE_PROPERTIES.has(property);
	const metadata =
		property !== undefined && searchesTopLevelCaseKeyword(property);
	const status = property === "status";
	const orders = kind !== "eq" && kind !== "neq";
	if (list.nativeJson === "array") {
		if (dates || orders) return true;
		if (status) return list.items.length === 0;
	}
	return list.items.some((item) => {
		if (item.kind !== "term" || item.term.kind !== "literal") return false;
		const { term } = item;
		const { value } = term;
		if (term.searchJsonComposite && typeof value === "string") {
			const decoded = parseSearchJson(value);
			if (orders || dates) return true;
			if (status) return !searchJsonTruthy(decoded);
			if (list.nativeJson === "array")
				return searchJsonTerms(decoded) === undefined;
			return (
				!(metadata && !searchJsonTruthy(decoded)) &&
				searchJsonTermObject(decoded) === undefined
			);
		}
		if (dates)
			return (
				typeof value !== "string" ||
				!!term.searchJsonNumber ||
				!["date", "datetime"].includes(searchIndexedValueKind(value) ?? "")
			);
		if (orders)
			return typeof value === "string"
				? term.searchJsonNumber
					? !Number.isFinite(Number(value))
					: searchIndexedValueKind(value) === undefined
				: false;
		if (status)
			return (
				value === null ||
				value === false ||
				value === "" ||
				value === 0 ||
				(!!term.searchJsonNumber && Number(value) === 0)
			);
		return value === null && (list.nativeJson === "array" || !metadata);
	});
}
