import type { SearchConfigurationSelection } from "@/lib/case-store/searchRequest";
import {
	type CaseSearchParameter,
	type CaseSearchRequest,
	CaseSearchUnavailableError,
} from "@/lib/case-store/searchRequest";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import {
	SEARCH_RESULTS_CAP,
	searchDetailSupportingRecords,
	searchResultsReadScore,
} from "@/lib/commcare/session";
import { excludedOwnerClauseWritten } from "@/lib/commcare/suite/case-list/nodesetFilter";
import {
	isNativeRelatedSearchParameter,
	literalDateRangeSearchTarget,
	readSearchFilterTarget,
	searchFilterKey,
} from "@/lib/commcare/suite/case-search/nativeFilters";
import { includeSearchHierarchy } from "@/lib/commcare/suite/case-search/relatedCaseProjection";
import {
	evaluatedRequestOrder,
	requestOrderText,
} from "@/lib/commcare/suite/case-search/requestOrder";
import { searchInputSuppressesAutoMatch } from "@/lib/commcare/suite/case-search/searchPrompts";
import {
	type BlueprintDoc,
	effectiveCaseSearchConfig,
	type Module,
	moduleFormsReadSearch,
} from "@/lib/domain";
import { isValidCalendarDate } from "@/lib/domain/calendarDate";
import {
	type Expression,
	effectiveFilterForEmission,
	substituteUnansweredSearchInputs,
} from "@/lib/domain/expression";
import {
	isBlank,
	isIn,
	literal,
	not,
	or,
	prop,
} from "@/lib/domain/expression/builders";
import {
	expressionReferencesAnySearchInput,
	walkPropertyRefs,
} from "@/lib/domain/expression/walk";
import {
	MULTI_SELECT_SEARCH_ANSWER_DELIMITER,
	parentPathSearchRequestKey,
} from "@/lib/domain/modules";
import type { Uuid } from "@/lib/domain/uuid";
import type { PreviewPlatformRules } from "../platform";
import { searchInputInstanceValues } from "./runtimeBindings";

/** Core's extractMultipleChoices splits every answer, even text. Java's
 * split keeps one empty value for "" and drops trailing empty parts after
 * a delimiter. A leading blank is a separate HQ matching argument. */
function nativePromptValues(answer: string): string[] {
	if (answer === "") return [""];
	const parts = answer.split(MULTI_SELECT_SEARCH_ANSWER_DELIMITER);
	while (parts.at(-1) === "") parts.pop();
	return parts;
}

/** The local predicate the inline datum applies to either result instance. */
export function inlineSearchResultCondition(
	module: Pick<Module, "caseListConfig" | "caseSearchConfig">,
	owner?: { caseType: string; authoredIds?: readonly string[] },
): Expression | undefined {
	const search = effectiveCaseSearchConfig(module);
	if (!moduleFormsReadSearch(module)) return undefined;
	const filter = module.caseListConfig?.filter;
	const test =
		filter === undefined
			? undefined
			: effectiveFilterForEmission(
					substituteUnansweredSearchInputs(filter),
					"case-datum",
				);
	const rule = search?.excludedOwnerIds;
	if (
		search?.projectSearch ||
		rule === undefined ||
		!excludedOwnerClauseWritten(rule)
	)
		return test;
	const condition =
		owner && datumOwnerPredicate(owner.caseType, owner.authoredIds);
	return joinDatumOwnerPredicate(test, condition);
}

export function datumOwnerPredicate(
	caseType: string,
	ownerIds?: readonly string[],
): Expression | undefined {
	const [first, ...others] = ownerIds ?? [];
	if (first === undefined) return undefined;
	const owner = prop(caseType, "owner_id");
	return or(
		isBlank(owner),
		not(isIn(owner, literal(first), ...others.map((id) => literal(id)))),
	);
}

/** A saved owner guard changes the bracket to a Boolean test, even when
 * this worker's exclusion expression currently evaluates to an empty string. */
export function joinDatumOwnerPredicate(
	test?: Expression,
	owner?: Expression,
): Expression | undefined {
	if (test === undefined) return owner;
	return owner === undefined
		? { kind: "call", fn: "boolean", args: [test] }
		: { kind: "and", clauses: [test, owner] };
}

/** A completed request has its own source order and cap. A search action's
 * Results use its primary matches; an inline datum applies its local detail
 * condition to the instance that arrived. */
export function completedSearchRequest(
	module: Pick<Module, "caseListConfig" | "caseSearchConfig">,
	answers?: ReadonlyMap<string, string>,
	filterValues?: Readonly<Record<string, string>>,
	configuration: SearchConfigurationSelection = {},
	world?: { doc: BlueprintDoc; caseType: string; moduleUuid: Uuid },
	/** A registration return can use initialized answers and still send
	 * them to HQ. Only the menu's default search omits prompt filters. */
	query: {
		readonly defaultSearch?: boolean;
		readonly openingSearch?: boolean;
		readonly searchAnswerSource?: PreviewPlatformRules["searchAnswerSource"];
	} = {},
	endpointCaseIds?: readonly string[],
	authoredExcludedOwnerIds?: readonly string[],
): CaseSearchRequest {
	const list = module.caseListConfig;
	const search = effectiveCaseSearchConfig(module);
	const additionalRequestTypes = new Set(list?.additionalCaseTypes);
	const relatedIdProperties: string[] = search?.relatedRecordIdProperty
		? [search.relatedRecordIdProperty]
		: [];
	const dedicatedHierarchy = !!(
		world &&
		list &&
		includeSearchHierarchy(
			list,
			moduleExpressionContexts(world.doc, world.moduleUuid),
			search?.relatedRecords,
		)
	);
	const hierarchyValues: string[] = dedicatedHierarchy ? ["true"] : [];
	// The default filters' orders reach HQ first, then the dedicated order
	// (`remote_requests.py::_remote_request_query_datums`), and HQ sorts by
	// every `commcare_sort` value in turn (`_parse_commcare_sort_properties`).
	const orderValues: string[] = [];
	const parameters = new Map<
		string,
		CaseSearchParameter & { values: string[] }
	>();
	for (const filter of module.caseListConfig?.searchFilters ?? []) {
		if (!("target" in filter)) {
			if (filter.kind === "order")
				orderValues.push(requestOrderText(filter.order));
			else if (filter.kind === "request-record-type")
				additionalRequestTypes.add(filter.caseType);
			else if (filter.kind === "related-record-id")
				relatedIdProperties.push(filter.property);
			continue;
		}
		const key = searchFilterKey(filter.target);
		const value = filterValues?.[filter.uuid];
		if (typeof value !== "string")
			throw new CaseSearchUnavailableError({
				kind: "indexed-value-unavailable",
				field: key,
			});
		if (filter.target.kind === "requested-type") {
			additionalRequestTypes.add(value);
			continue;
		}
		if (filter.target.kind === "related-id-property") {
			relatedIdProperties.push(value);
			continue;
		}
		if (filter.target.kind === "result-order") {
			orderValues.push(value);
			continue;
		}
		if (filter.target.kind === "include-related-records") {
			// HQ tests the request text for truth, including the non-empty string "false".
			hierarchyValues.push(value);
			continue;
		}
		const existing = parameters.get(key);
		parameters.set(key, {
			key,
			field: key,
			target: filter.target,
			...(isNativeRelatedSearchParameter(key) && {
				parentPathPrompt: true as const,
			}),
			values: [...(existing?.values ?? []), value],
			readsAnswers:
				existing?.readsAnswers ||
				expressionReferencesAnySearchInput(filter.value),
		});
	}
	if (search?.requestOrder?.length)
		orderValues.push(requestOrderText(search.requestOrder));
	const unsentPrompts: string[] = [];
	const inputs = list?.searchInputs ?? [];
	const submitted =
		query.defaultSearch || !answers
			? undefined
			: searchInputInstanceValues(inputs, answers, {
					opening: query.openingSearch,
					searchAnswerSource: query.searchAnswerSource,
				});
	for (const input of inputs) {
		// Address pickers have their own exclusion setting on the prompt.
		// A widget post drops their keys before Core builds the request.
		if (
			input.kind === "address"
				? input.excludeFromRequest
				: searchInputSuppressesAutoMatch(input)
		)
			continue;
		if (query.defaultSearch) {
			unsentPrompts.push(input.name);
			continue;
		}
		const answer = submitted?.get(input.name);
		if (answer === undefined) continue;
		const type = input.kind === "hidden" ? "text" : input.type;
		const parentKey =
			parentPathSearchRequestKey(input) ??
			((input.kind === "parameter" || input.kind === "hidden") &&
			isNativeRelatedSearchParameter(input.name)
				? input.name
				: undefined);
		const key = parentKey ?? input.name;
		// Validate the date the worker picked before Web Apps joins the
		// optional blank to it. The request below still carries both values.
		const date =
			parentKey !== undefined && type === "date"
				? answers?.get(input.name)
				: undefined;
		if (date && !isValidCalendarDate(date))
			throw new CaseSearchUnavailableError({
				kind: "query-value-invalid",
				field: input.label,
			});
		const existing = parameters.get(key);
		if (existing?.values.includes(answer)) continue;
		const values = nativePromptValues(answer);
		if (values.length === 0) {
			// Core split a delimiter-only answer into zero parameters. Keep
			// the local fallback from matching the original delimiter as text.
			unsentPrompts.push(input.name);
			continue;
		}
		const target =
			readSearchFilterTarget(key) ??
			(type === "date-range" && answer.startsWith("__range__")
				? literalDateRangeSearchTarget(key)
				: undefined);
		if (
			target &&
			(target.kind === "result-order" ||
				target.kind === "requested-type" ||
				target.kind === "related-id-property" ||
				target.kind === "include-related-records")
		) {
			switch (target.kind) {
				case "result-order":
					orderValues.push(...values);
					break;
				case "requested-type":
					for (const value of values) additionalRequestTypes.add(value);
					break;
				case "related-id-property":
					relatedIdProperties.push(...values);
					break;
				case "include-related-records":
					hierarchyValues.push(...values);
					break;
			}
			continue;
		}
		if (target === undefined)
			throw new CaseSearchUnavailableError({
				kind: "indexed-value-unavailable",
				field: input.label,
			});
		parameters.set(key, {
			key,
			field: input.label || input.name,
			target,
			readsAnswers: true,
			...(parentKey === undefined ? {} : { parentPathPrompt: true as const }),
			values: existing ? [...existing.values, ...values] : values,
		});
	}
	if (endpointCaseIds !== undefined) {
		// Formplayer appends the frame's case IDs to the query's other
		// values under case_id. HQ then matches that key as one set.
		const saved = parameters.get("case_id");
		parameters.set("case_id", {
			key: "case_id",
			field: "Case ID",
			target: { kind: "record-id" },
			...saved,
			values: [...new Set([...(saved?.values ?? []), ...endpointCaseIds])],
		});
	}
	const resultCondition = inlineSearchResultCondition(
		module,
		world && {
			caseType: world.caseType,
			authoredIds: authoredExcludedOwnerIds,
		},
	);
	let readsHitScore = searchResultsReadScore(module.caseListConfig);
	if (resultCondition)
		walkPropertyRefs(resultCondition, (property) => {
			if (!property.via && property.property === "commcare_search_score")
				readsHitScore = true;
		});
	if (relatedIdProperties.length > 1) {
		throw new CaseSearchUnavailableError({
			kind: "query-value-invalid",
			field: "Related record ID property",
		});
	}
	const evaluated = evaluatedRequestOrder(orderValues);
	if (!evaluated.order)
		throw new CaseSearchUnavailableError({
			kind: "query-value-invalid",
			field: "Result order",
		});
	return {
		...(endpointCaseIds !== undefined && { endpointCaseIds }),
		parameters: [...parameters.values()],
		...(unsentPrompts.length > 0 && { unsentPrompts }),
		...(evaluated.order.length && { order: evaluated.order }),
		additionalRequestTypes: [...additionalRequestTypes],
		...(!search?.projectSearch &&
			!search?.formsReadSearch &&
			search?.resultRecordTypes === "primary-only" && {
				offersPrimaryTypeOnly: true as const,
			}),
		// HQ unwraps exactly one value. Two values remain a truthy list,
		// including two empty strings.
		includeRelatedHierarchy:
			hierarchyValues.length > 1 || Boolean(hierarchyValues[0]),
		relatedRecordProperty: relatedIdProperties[0],
		...(world &&
			searchDetailSupportingRecords(world.doc, [
				world.caseType,
				...additionalRequestTypes,
			])),
		configuration,
		maximum: SEARCH_RESULTS_CAP,
		resultCondition,
		readsHitScore,
	};
}
