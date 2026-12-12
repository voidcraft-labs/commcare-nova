import type { RewriteControl } from "@/lib/commcare/emissionRewrites";
import type { ModuleExpressionContexts } from "@/lib/commcare/expressionContext";
import type { LookupWireNaming } from "@/lib/commcare/lookup/naming";
import { w } from "@/lib/commcare/xpath/wire/builders";
import { toWire } from "@/lib/commcare/xpath/wire/fromExpression";
import { authoredCasePropertyNameSchema } from "@/lib/domain/casePropertyName";
import type { DatumRef, Expression } from "@/lib/domain/expression/types";
import { XML_ELEMENT_NAME_PATTERN } from "@/lib/domain/expression/types";
import {
	isLiteralSearchIndexPropertyName,
	SEARCH_INPUT_NAME_PATTERN,
	type SearchFilter,
	type SearchFilterTarget,
} from "@/lib/domain/modules";
import type { Uuid } from "@/lib/domain/uuid";
import { type FormSyntax, readFormSyntax } from "../../xpath/formSyntax";
import {
	searchIndexStepKey,
	serializeSearchNode,
} from "../../xpath/searchIndexStep";
import { requestOrderText } from "./requestOrder";
import { isReservedSearchInputName } from "./reservedInputNames";

const attributeKey = {
	id: "@case_id",
	type: "@case_type",
	owner: "@owner_id",
	status: "@status",
} as const;
type Attribute = keyof typeof attributeKey;
const keyToAttribute = new Map<string, Attribute>(
	Object.entries(attributeKey).map(([attribute, key]) => [
		key,
		attribute as Attribute,
	]),
);

/** The native request key decides both the matcher and the grouping of values. */
export function searchFilterKey(target: SearchFilterTarget): string {
	switch (target.kind) {
		case "requested-type":
			return "case_type";
		case "related-id-property":
			return "x_commcare_custom_related_case_property";
		case "result-order":
			return "commcare_sort";
		case "include-related-records":
			return "x_commcare_include_all_related_cases";
		case "record-id":
			return "case_id";
		case "record-name":
		case "attribute":
		case "property": {
			if (target.requestKey !== undefined) return target.requestKey;
			const leaf =
				target.kind === "record-name"
					? "name"
					: target.kind === "attribute"
						? attributeKey[target.attribute]
						: target.property;
			return [
				...(target.ancestors ?? []).map((step) => step.identifier),
				leaf,
			].join("/");
		}
		case "owner":
			return "owner_id";
		case "excluded-owners":
			return "commcare_blacklisted_owner_ids";
		case "project-space":
			return "commcare_project";
		case "link":
			return `indices.${target.identifier}`;
	}
}

/** The request key a filter sends: an order is HQ's `commcare_sort`. */
export function searchRequestKey(filter: SearchFilter): string {
	if ("target" in filter) return searchFilterKey(filter.target);
	switch (filter.kind) {
		case "match-all":
			return "_xpath_query";
		case "order":
			return "commcare_sort";
		case "request-record-type":
			return "case_type";
		case "related-record-id":
			return "x_commcare_custom_related_case_property";
	}
}

/** Settings which a worker can supply to HQ's built-in case search. */
export function isBuiltInSearchSetting(key: string): boolean {
	return (
		key === "case_type" ||
		key === "commcare_sort" ||
		key === "x_commcare_custom_related_case_property" ||
		key === "x_commcare_include_all_related_cases"
	);
}

/** HQ's request builder parses a related key as CSQL and compares the
 * serialized steps to literal index keys. Preserve the request spelling
 * separately when the parser removes spaces or parentheses. */
function relatedSearchPath(key: string):
	| {
			property: string;
			ancestors: [{ identifier: string }, ...{ identifier: string }[]];
	  }
	| undefined {
	const parsed = readFormSyntax(key, "hq-search");
	if (!parsed.ok || !parsed.node) return undefined;
	const ungroup = (node: FormSyntax): FormSyntax =>
		node.kind === "group" ? ungroup(node.value) : node;
	const path = ungroup(parsed.node);
	if (path.kind !== "child" || !path.left || path.descendant) return undefined;
	const property = searchIndexStepKey(key, path.step);
	if (property === undefined) return undefined;

	// HQ walks a path of Steps. When the leftmost node is something else,
	// it uses the complete prefix as one literal index identifier.
	const steps: FormSyntax[] = [];
	let base = ungroup(path.left);
	while (base.kind === "child" && !base.descendant && base.left) {
		steps.push(base.step);
		base = ungroup(base.left);
	}
	const connectionNodes =
		searchIndexStepKey(key, base) === undefined
			? [path.left]
			: [base, ...steps.reverse()];
	const identifiers = connectionNodes.map((node) =>
		serializeSearchNode(key, node),
	);
	if (identifiers.some((value) => value === undefined)) return undefined;
	const [first, ...rest] = identifiers as string[];
	return first === undefined
		? undefined
		: {
				property,
				ancestors: [
					{ identifier: first },
					...rest.map((identifier) => ({ identifier })),
				],
			};
}

export function readSearchFilterTarget(
	key: string,
): SearchFilterTarget | undefined {
	switch (key) {
		case "case_type":
			return { kind: "requested-type" };
		case "x_commcare_custom_related_case_property":
			return { kind: "related-id-property" };
		case "commcare_sort":
			return { kind: "result-order" };
		case "x_commcare_include_all_related_cases":
			return { kind: "include-related-records" };
		case "case_id":
			return { kind: "record-id" };
		case "name":
			return { kind: "record-name" };
		case "owner_id":
			return { kind: "owner" };
		case "commcare_blacklisted_owner_ids":
			return { kind: "excluded-owners" };
		case "commcare_project":
			return { kind: "project-space" };
	}
	if (key.startsWith("indices.") && !key.includes("/")) {
		const identifier = key.slice("indices.".length);
		return XML_ELEMENT_NAME_PATTERN.test(identifier)
			? { kind: "link", identifier }
			: undefined;
	}
	if (isReservedSearchInputName(key)) return undefined;
	const related = key.includes("/") ? relatedSearchPath(key) : undefined;
	if (key.includes("/") && !related) return undefined;
	const property = related?.property ?? key;
	const path = related
		? {
				ancestors: related.ancestors,
				...([
					...related.ancestors.map((step) => step.identifier),
					property,
				].join("/") === key
					? {}
					: { requestKey: key }),
			}
		: {};
	if (property === "name") return { kind: "record-name", ...path };
	const attribute = keyToAttribute.get(property);
	if (attribute) return { kind: "attribute", attribute, ...path };
	if (
		!related &&
		!authoredCasePropertyNameSchema.safeParse(property).success &&
		!isLiteralSearchIndexPropertyName(property)
	)
		return undefined;
	return { kind: "property", property, ...path };
}

/** A bare native request key that matches stored case data outside Nova's typed catalog:
 * a property key Nova's catalog cannot name, or one of the record's own details HQ's
 * search index keeps beside its properties under an `@` key (`@case_id`, `@case_type`,
 * `@owner_id`, `@status`; `case_search/const.py::INDEXED_METADATA_BY_KEY`), which HQ
 * matches as it matches a property (`utils.py::CaseSearchQueryBuilder._get_query`). */
export function isNativeLiteralSearchProperty(key: string): boolean {
	const target = readSearchFilterTarget(key);
	return target?.kind === "attribute"
		? target.ancestors === undefined
		: isLiteralSearchIndexPropertyName(key) && target?.kind === "property";
}

/** A Search field can send an indexed name on the record reached by a
 * saved link, independently of Nova's editable case-property catalog. */
export function isNativeRelatedSearchParameter(key: string): boolean {
	const target = readSearchFilterTarget(key);
	return !!target && "ancestors" in target && !!target.ancestors;
}

/** A related key HQ places before `= "<answer>"` and compiles as more than one condition
 * (`case_search/utils.py::CaseSearchQueryBuilder._get_query`): the key itself joins
 * conditions with `and` or `or`, and the answer completes only the last. */
export function searchKeyJoinsConditions(key: string): boolean {
	const parsed = readFormSyntax(key, "hq-search");
	return (
		parsed.ok &&
		parsed.node?.kind === "binary" &&
		(parsed.node.op === "and" || parsed.node.op === "or")
	);
}

/** A related key HQ places before `= "<answer>"` and compiles as a count of related records
 * (`case_search/utils.py::CaseSearchQueryBuilder._get_query`): the key is one `subcase-count`
 * call, so the comparison's left side is that call, which HQ compiles before any property
 * comparison (`filter_dsl.py::build_filter_from_ast`, `_is_subcase_count`), and the answer is
 * the count it compares with (`xpath_functions/subcase_functions.py::_extract_subcase_query_parts`:
 * `int(case_count)`). */
export function searchKeyCountsRelatedRecords(key: string): boolean {
	const parsed = readFormSyntax(key, "hq-search");
	if (!parsed.ok || !parsed.node) return false;
	let node = parsed.node;
	while (node.kind === "group") node = node.value;
	return node.kind === "call" && node.name === "subcase-count";
}

/** HQ reads a range using the complete request key, without parsing its path. */
export function isLiteralRelatedDateRangeKey(key: string): boolean {
	return key.includes("/") && SEARCH_INPUT_NAME_PATTERN.test(key);
}

/** A malformed CSQL path can still be a literal date-range request key. */
export function literalDateRangeSearchTarget(
	key: string,
): Extract<SearchFilterTarget, { kind: "property" }> | undefined {
	return isLiteralRelatedDateRangeKey(key)
		? { kind: "property", property: key, literalRangeOnly: true }
		: undefined;
}

/** Both exports and the HQ reader use this screen's actual scope: an input,
 * a prior session selection, a worker or a fixture may supply the value. */
export function emitSearchFilterValue(
	value: Expression,
	filterUuid: Uuid,
	expressions: ModuleExpressionContexts,
	searchInputInstanceId: `search-input:${string}` | undefined,
	lookupNaming: LookupWireNaming | undefined,
	datumId: ((ref: DatumRef) => string | undefined) | undefined,
	rewrites?: RewriteControl,
) {
	return toWire(value, {
		target: "suite",
		rewrites,
		types: expressions({ slot: "search_filter_value", member: { filterUuid } }),
		anchor: { kind: "unaddressable" },
		bindings: {
			searchInputInstanceId,
			datumId,
			...(lookupNaming === undefined
				? {}
				: { lookup: { naming: lookupNaming, instanceScope: "suite" } }),
		},
	});
}

/** The value a filter sends: an order is its literal `commcare_sort` text. */
export function emitSearchRequestValue(
	filter: SearchFilter,
	expressions: ModuleExpressionContexts,
	instance: `search-input:${string}` | undefined,
	naming: LookupWireNaming | undefined,
	datumId: ((ref: DatumRef) => string | undefined) | undefined,
) {
	return "target" in filter
		? emitSearchFilterValue(
				filter.value,
				filter.uuid,
				expressions,
				instance,
				naming,
				datumId,
			)
		: w.str(
				filter.kind === "match-all"
					? "match-all()"
					: filter.kind === "order"
						? requestOrderText(filter.order)
						: filter.kind === "request-record-type"
							? filter.caseType
							: filter.property,
			);
}
