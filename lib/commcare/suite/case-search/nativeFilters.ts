import type { ModuleExpressionContexts } from "@/lib/commcare/expressionContext";
import type { LookupWireNaming } from "@/lib/commcare/lookup/naming";
import { w } from "@/lib/commcare/xpath/wire/builders";
import { toWire } from "@/lib/commcare/xpath/wire/fromExpression";
import { authoredCasePropertyNameSchema } from "@/lib/domain/casePropertyName";
import type { DatumRef, Expression } from "@/lib/domain/expression/types";
import { XML_ELEMENT_NAME_PATTERN } from "@/lib/domain/expression/types";
import {
	isLiteralSearchIndexPropertyName,
	type SearchFilter,
	type SearchFilterTarget,
} from "@/lib/domain/modules";
import { SYSTEM_DATETIME_CASE_PROPERTIES } from "@/lib/domain/standardCaseProperties";
import type { Uuid } from "@/lib/domain/uuid";
import { XML_NCNAME_PATTERN } from "@/lib/domain/xmlName";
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

/** The pinned eulxml lexer is the reader of these exact names. Its
 * U+00C0–U+00D6 range is missing an opening bracket in lexrules.py. */
function isHqSearchPathName(name: string): boolean {
	return XML_NCNAME_PATTERN.test(name) && !/[\u00c0-\u00d6]/u.test(name);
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
	if (key.startsWith("indices.")) {
		const identifier = key.slice("indices.".length);
		return XML_ELEMENT_NAME_PATTERN.test(identifier)
			? { kind: "link", identifier }
			: undefined;
	}
	if (isReservedSearchInputName(key)) return undefined;
	const parts = key.split("/");
	const property = parts.pop();
	if (!property || !parts.every(isHqSearchPathName)) return undefined;
	const [first, ...rest] = parts;
	const path =
		first === undefined
			? {}
			: {
					ancestors: [
						{ identifier: first },
						...rest.map((identifier) => ({ identifier })),
					] as [{ identifier: string }, ...{ identifier: string }[]],
				};
	if (property === "name") return { kind: "record-name", ...path };
	const attribute = keyToAttribute.get(property);
	if (attribute) return { kind: "attribute", attribute, ...path };
	if (
		!authoredCasePropertyNameSchema.safeParse(property).success &&
		(first === undefined
			? !isLiteralSearchIndexPropertyName(property)
			: !isHqSearchPathName(property))
	)
		return undefined;
	return { kind: "property", property, ...path };
}

/** A bare native request key that matches stored case data outside Nova's typed catalog. */
export function isNativeLiteralSearchProperty(key: string): boolean {
	return (
		isLiteralSearchIndexPropertyName(key) &&
		readSearchFilterTarget(key)?.kind === "property"
	);
}

/** A Search field can send an indexed name on the record reached by a
 * saved link, independently of Nova's editable case-property catalog. */
export function isNativeRelatedSearchParameter(key: string): boolean {
	const target = readSearchFilterTarget(key);
	if (!target || !("ancestors" in target) || !target.ancestors) return false;
	// HQ's CSQL compares its three date-time metadata keys in the Project
	// time zone. They need a different matcher from stored string properties.
	return (
		target.kind !== "property" ||
		!SYSTEM_DATETIME_CASE_PROPERTIES.has(target.property)
	);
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
) {
	return toWire(value, {
		target: "suite",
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
