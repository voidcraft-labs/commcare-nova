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
	isLiteralRelatedDateRangeKey,
	isNativeRelatedSearchParameter,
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
	splitMultiSelectSearchAnswer,
	takesMultipleSearchChoices,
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
import { searchesForBlank } from "./runtimeBindings";
import { searchDraftKey } from "./searchDraftKeys";

/** Core splits even a text prompt in its request and discards trailing
 * empty values. A leading blank is a separate HQ matching argument. */
function nativeTextSearchValues(answer: string): string[] {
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
	/** The menu's default search ran it, as the list opened: no prompt's
	 *  answer is sent (`CaseSearchRequest.unsentPrompts`). */
	defaultSearch = false,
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
	for (const input of module.caseListConfig?.searchInputs ?? []) {
		if (
			(input.kind !== "simple" &&
				input.kind !== "hidden" &&
				input.kind !== "parameter") ||
			searchInputSuppressesAutoMatch(input)
		)
			continue;
		if (defaultSearch) {
			unsentPrompts.push(input.name);
			continue;
		}
		const type = input.kind === "hidden" ? "text" : input.type;
		const start = answers?.get(searchDraftKey(input.name, "from"));
		const end = answers?.get(searchDraftKey(input.name, "to"));
		const answer =
			type === "date-range"
				? start && end && `__range__${start}__${end}`
				: answers?.get(input.name);
		// A ticked "search for blank" is a blank value before the answer, which Core
		// sends as one more value of the key (`query.js::encodeValue`,
		// `RemoteQuerySessionManager.getRawQueryParams`).
		const blank =
			answers !== undefined && searchesForBlank(input, answers) ? [""] : [];
		if ((answer === undefined || answer === "") && blank.length === 0) continue;
		const parentKey =
			parentPathSearchRequestKey(input) ??
			((input.kind === "parameter" || input.kind === "hidden") &&
			isNativeRelatedSearchParameter(input.name)
				? input.name
				: undefined);
		const key = parentKey ?? input.name;
		if (
			parentKey !== undefined &&
			type === "date" &&
			answer &&
			!isValidCalendarDate(answer)
		)
			throw new CaseSearchUnavailableError({
				kind: "query-value-invalid",
				field: input.label,
			});
		const target =
			readSearchFilterTarget(key) ??
			(type === "date-range" &&
			answer &&
			blank.length === 0 &&
			isLiteralRelatedDateRangeKey(key)
				? { kind: "property" as const, property: key }
				: undefined);
		if (
			target &&
			(target.kind === "result-order" ||
				target.kind === "requested-type" ||
				target.kind === "related-id-property" ||
				target.kind === "include-related-records")
		) {
			const values = [...blank, ...nativeTextSearchValues(answer ?? "")];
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
		const values = [
			...blank,
			...(answer === undefined || answer === ""
				? []
				: parentKey !== undefined && type === "text"
					? nativeTextSearchValues(answer)
					: takesMultipleSearchChoices(type)
						? splitMultiSelectSearchAnswer(answer)
						: [answer]),
		];
		if (values.length === 0) continue;
		parameters.set(key, {
			key,
			field: input.label || input.name,
			target,
			readsAnswers: true,
			...(parentKey === undefined ? {} : { parentPathPrompt: true as const }),
			values,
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
