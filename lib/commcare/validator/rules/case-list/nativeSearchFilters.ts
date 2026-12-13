import {
	type BlueprintDoc,
	effectiveCaseSearchConfig,
	type Module,
	requestedRecordTypes,
	searchPromptHasInactiveStartingValue,
	searchPromptStartingExpression,
	type Uuid,
} from "@/lib/domain";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import { checkExpression, slotContext } from "@/lib/domain/expression";
import { LOCATION_NOT_IN_SEARCH_MESSAGE } from "@/lib/domain/expression/typeChecker";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import {
	firstAdditionalRecordTypeLostOnEditorSave,
	isOrdinaryCaseSearchConfig,
	projectSearchOf,
	projectSpaceMatchingFits,
	type SearchFilterTarget,
	searchInputRequestKey,
	standaloneSearchResultTypeScope,
} from "@/lib/domain/modules";
import { moduleAllowsSearchIndexFallback } from "@/lib/domain/searchOrder";
import {
	CASE_NODE_ATTRIBUTE_PROPERTIES,
	isDeviceOnlyCaseProperty,
	STANDARD_CASE_LIST_PROPERTY_DATA_TYPES,
} from "@/lib/domain/standardCaseProperties";
import { emittedModuleKind } from "../../../moduleKind";
import {
	isLiteralRelatedDateRangeKey,
	literalDateRangeSearchTarget,
	readSearchFilterTarget,
	searchFilterKey,
} from "../../../suite/case-search/nativeFilters";
import {
	indexedResetProperty,
	isIndependentSearchIndexKey,
} from "../../../suite/case-search/requestOrder";
import { searchInputSuppressesAutoMatch } from "../../../suite/case-search/searchPrompts";
import { type ValidationError, validationError } from "../../errors";
import {
	checkErrorDetails,
	type LookupTypeIndex,
	semanticCheckErrors,
} from "../../lookupTypeContext";

/** Some property names select a different kind of filter. Judge the complete
 * target, since a property on a related case can use a name reserved here. */
export function searchFilterKeepsTarget(target: SearchFilterTarget): boolean {
	return matchesTargetKey(target, searchFilterKey(target));
}

function matchesTargetKey(target: SearchFilterTarget, key: string): boolean {
	const parsed =
		readSearchFilterTarget(key) ?? literalDateRangeSearchTarget(key);
	if (parsed?.kind !== target.kind) return false;
	if (
		target.kind === "attribute" &&
		parsed.kind === "attribute" &&
		target.attribute !== parsed.attribute
	)
		return false;
	if (
		target.kind === "property" &&
		parsed.kind === "property" &&
		(target.property !== parsed.property ||
			target.literalRangeOnly !== parsed.literalRangeOnly)
	)
		return false;
	const connections = "ancestors" in target ? (target.ancestors ?? []) : [];
	const read = "ancestors" in parsed ? (parsed.ancestors ?? []) : [];
	return (
		connections.length === read.length &&
		connections.every(
			(step, index) => step.identifier === read[index].identifier,
		)
	);
}

export function nativeSearchFilters(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
	lookups?: LookupTypeIndex,
): ValidationError[] {
	const errors: ValidationError[] = [];
	const filters = mod.caseListConfig?.searchFilters ?? [];
	const types = effectiveCaseTypes(doc);
	const requested = mod.caseType
		? requestedRecordTypes(mod.caseType, mod.caseListConfig)
		: [];
	// An order names a property of a requested record type or an indexed attribute (`case_search/const.py::INDEXED_METADATA_BY_KEY`).
	const order = [
		...(isOrdinaryCaseSearchConfig(mod.caseSearchConfig)
			? (mod.caseSearchConfig.requestOrder ?? [])
			: []),
		...filters.flatMap((row) => ("order" in row ? row.order : [])),
	];
	const resets = order.filter((term) => term.comparison === "indexed-fallback");
	const resetPosition = order.findLastIndex(
		(term) => term.comparison === "indexed-fallback",
	);
	const invalidDiscarded = order.some(
		(term, index) => term.comparison === "discarded" && index >= resetPosition,
	);
	if (invalidDiscarded)
		errors.push(
			validationError(
				"CASE_SEARCH_FILTER_INVALID",
				"module",
				"Remove the saved order before removing its later index fallback, or choose a comparison for that order.",
				{ moduleUuid, moduleName: mod.name },
				{ reason: "discarded-order-needs-index-fallback" },
			),
		);

	if (
		resets.length > 0 &&
		(resets.some((term) => !indexedResetProperty(term)) ||
			!moduleAllowsSearchIndexFallback(mod))
	) {
		errors.push(
			validationError(
				"CASE_SEARCH_FILTER_INVALID",
				"module",
				"Choose an indexed property on a search that uses the built-in matching service.",
				{ moduleUuid, moduleName: mod.name },
				{ reason: "index-fallback-order" },
			),
		);
	}
	if (order.length > 0) {
		const properties = types
			.filter((type) => requested.includes(type.name))
			.flatMap((type) => type.properties);
		for (const term of order) {
			if (term.comparison === "discarded") continue;
			if (term.literalKey) {
				if (!isIndependentSearchIndexKey(term.property))
					errors.push(
						validationError(
							"CASE_SEARCH_FILTER_INVALID",
							"module",
							"Choose this record property from the order property list.",
							{ moduleUuid, moduleName: mod.name },
							{ reason: "order-catalog-property", property: term.property },
						),
					);
				continue;
			}
			if (isDeviceOnlyCaseProperty(term.property)) {
				errors.push(
					validationError(
						"CASE_SEARCH_FILTER_INVALID",
						"module",
						LOCATION_NOT_IN_SEARCH_MESSAGE,
						{ moduleUuid, moduleName: mod.name },
						{ reason: "order-device-only", property: term.property },
					),
				);
				continue;
			}
			const known =
				CASE_NODE_ATTRIBUTE_PROPERTIES.has(term.property) ||
				Object.hasOwn(STANDARD_CASE_LIST_PROPERTY_DATA_TYPES, term.property) ||
				properties.some((property) => property.name === term.property);
			if (!known)
				errors.push(
					validationError(
						"CASE_SEARCH_FILTER_INVALID",
						"module",
						`Choose a property from the records this search requests in place of “${term.property}” to order the matches.`,
						{ moduleUuid, moduleName: mod.name },
					),
				);
		}
	}
	// One `commcare_blacklisted_owner_ids` value per request: HQ refuses the
	// key twice (`SearchCriteria._validate_multiple_terms`).
	const ownerRows = filters.filter(
		(row) => "target" in row && row.target.kind === "excluded-owners",
	);
	if (ownerRows.length > 1)
		errors.push(
			validationError(
				"CASE_SEARCH_FILTER_INVALID",
				"module",
				"Choose one rule for the owners to leave out of Search, and name all of their IDs in it.",
				{ moduleUuid, moduleName: mod.name },
			),
		);
	const effectiveMenu = menuWithInheritedCaseSettings(doc, moduleUuid);
	const service = projectSearchOf(effectiveMenu ?? mod);
	const keys = new Set<string>();
	for (const input of mod.caseListConfig?.searchInputs ?? []) {
		const key = searchInputRequestKey(input);
		if (
			service === undefined &&
			!searchInputSuppressesAutoMatch(input) &&
			key.includes("/") &&
			!(
				input.kind === "parameter" &&
				input.type === "date-range" &&
				!input.allowBlank &&
				isLiteralRelatedDateRangeKey(key)
			) &&
			!readSearchFilterTarget(key)
		)
			errors.push(
				validationError(
					"CASE_SEARCH_FILTER_INVALID",
					"module",
					`CommCare HQ cannot read the related case path “${key}”.`,
					{ moduleUuid, moduleName: mod.name },
					{ inputUuid: input.uuid, reason: "key-invalid", key },
				),
			);
		if (key.includes("/") && keys.has(key))
			errors.push(
				validationError(
					"CASE_SEARCH_FILTER_INVALID",
					"module",
					`Search field "${input.name}" uses the same parent property as another field.`,
					{ moduleUuid, moduleName: mod.name },
					{ inputUuid: input.uuid, reason: "key-taken", key },
				),
			);
		keys.add(key);
	}
	const additional = mod.caseListConfig?.additionalCaseTypes ?? [];
	if (
		effectiveMenu &&
		(standaloneSearchResultTypeScope(effectiveMenu) === "all" ||
			effectiveCaseSearchConfig(effectiveMenu)?.searchOnClear === true ||
			effectiveMenu.caseListConfig?.searchInputs.some(
				(input) => searchPromptStartingExpression(input) !== undefined,
			))
	) {
		const menus = Object.values(doc.modules);
		const typesWithMenus = new Set(menus.map((menu) => menu.caseType));
		// The setting is one for the whole project space, so the judged menu
		// can conflict with itself: one field's starting value needs the setting
		// on and another's inactive value needs it off. Name another menu where
		// one conflicts, and the menu itself only where none does.
		const needsSettingOff = (menu: Module) => {
			const list = menuWithInheritedCaseSettings(doc, menu.uuid);
			return (
				(list && standaloneSearchResultTypeScope(list) === "primary") ||
				effectiveCaseSearchConfig(menu)?.searchOnClear === "inactive" ||
				list?.caseListConfig?.searchInputs.some(
					searchPromptHasInactiveStartingValue,
				) ||
				(!menu.formsFromMenu &&
					(!!menu.caseType ||
						emittedModuleKind(doc, menu.uuid) === "advanced") &&
					firstAdditionalRecordTypeLostOnEditorSave(
						menu.caseListConfig?.additionalCaseTypes ?? [],
						typesWithMenus,
					) !== undefined)
			);
		};
		const conflicts =
			menus.find((menu) => menu.uuid !== moduleUuid && needsSettingOff(menu)) ??
			menus.find((menu) => menu.uuid === moduleUuid && needsSettingOff(menu));
		if (conflicts)
			errors.push(
				validationError(
					"CASE_SEARCH_FILTER_INVALID",
					"module",
					conflicts.uuid === moduleUuid
						? `Search in “${mod.name}” needs one project space setting both on and off. Review its record types, starting values, and behavior after Clear.`
						: `Search in “${mod.name}” and “${conflicts.name}” need different project settings. Review the record types, starting values, and behavior after Clear.`,
					{ moduleUuid, moduleName: mod.name },
					{
						reason: "incompatible-search-record-types",
						menuUuid: conflicts.uuid,
					},
				),
			);
	}
	for (const type of additional) {
		if (type === mod.caseType || !types.some(({ name }) => name === type))
			errors.push(
				validationError(
					"CASE_SEARCH_FILTER_INVALID",
					"module",
					"Choose another record type defined in this app.",
					{ moduleUuid, moduleName: mod.name },
				),
			);
	}
	const checkRelatedId = (property: string) => {
		if (isDeviceOnlyCaseProperty(property)) {
			errors.push(
				validationError(
					"CASE_SEARCH_FILTER_INVALID",
					"module",
					LOCATION_NOT_IN_SEARCH_MESSAGE,
					{ moduleUuid, moduleName: mod.name },
					{ reason: "related-record-id-device-only", property },
				),
			);
			return;
		}
		if (
			!types.some(
				(type) =>
					requested.includes(type.name) &&
					type.properties.some((p) => p.name === property),
			)
		) {
			errors.push(
				validationError(
					"CASE_SEARCH_FILTER_INVALID",
					"module",
					"Choose a property on a record type in this search that holds the related record ID.",
					{ moduleUuid, moduleName: mod.name },
				),
			);
		}
	};
	const dedicatedProperty =
		effectiveCaseSearchConfig(mod)?.relatedRecordIdProperty;
	if (dedicatedProperty) checkRelatedId(dedicatedProperty);
	const relatedFields = filters.filter((row) =>
		"target" in row
			? row.target.kind === "related-id-property"
			: row.kind === "related-record-id",
	);
	for (const [index, filter] of filters.entries()) {
		const reject = (message: string, details: Record<string, string>) =>
			errors.push(
				validationError(
					"CASE_SEARCH_FILTER_INVALID",
					"module",
					message,
					{ moduleUuid, moduleName: mod.name },
					{ index: String(index), filterUuid: filter.uuid, ...details },
				),
			);
		if (
			relatedFields.includes(filter) &&
			(dedicatedProperty || relatedFields.length > 1)
		)
			reject("Choose one property that holds the related record ID.", {
				reason: "related-record-id",
			});
		if (!("target" in filter)) {
			if (
				filter.kind === "request-record-type" &&
				!effectiveCaseTypes(doc).some((type) => type.name === filter.caseType)
			) {
				reject("Choose a record type in this app for the search request.", {
					reason: "record-type",
				});
			}
			if (filter.kind === "related-record-id") checkRelatedId(filter.property);

			continue;
		}
		const key = searchFilterKey(filter.target);
		if (keys.has(key))
			reject(
				`Search filter ${index + 1} on "${mod.name}" sends "${key}", which a search field there already sends.`,
				{ reason: "key-taken", key },
			);
		if (!matchesTargetKey(filter.target, key))
			reject(
				`Search filter ${index + 1} on "${mod.name}" names record information its key "${key}" does not read back as.`,
				{ reason: "target", key },
			);
		const scope = slotContext(
			doc,
			{
				entity: "module",
				uuid: moduleUuid,
				slot: "search_filter_value",
				member: { filterUuid: filter.uuid },
			},
			lookups ?? new Map(),
		);
		if (scope) {
			for (const issue of semanticCheckErrors(
				checkExpression(filter.value, scope),
			))
				reject(
					`Search filter ${index + 1} on "${mod.name}" has a value the search screen can't work out: ${issue.message}`,
					{ reason: "value", ...checkErrorDetails(issue, scope) },
				);
		}
	}
	for (const input of mod.caseListConfig?.searchInputs ?? []) {
		if (input.kind !== "simple" || input.matching !== "project-space") continue;
		if (projectSpaceMatchingFits(input)) continue;
		errors.push(
			validationError(
				"CASE_SEARCH_FILTER_INVALID",
				"module",
				`Search field "${input.name}" on "${mod.name}" uses the project space's matching rule, which matches only the field's own property with no separate matching rule.`,
				{ moduleUuid, moduleName: mod.name },
				{
					inputUuid: input.uuid,
					reason: "project-space-matching",
					field: input.name,
				},
			),
		);
	}
	return errors;
}
