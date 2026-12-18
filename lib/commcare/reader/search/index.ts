/**
 * The search stages: every menu's `search_config` read into its search
 * (`readSearches`: the workflow, the Search fields, the default filters and
 * the settings), and accepted over the bound document (`settleSearches`):
 * each `_xpath_query` conjunct placed (`rows.ts`), and the whole menu's
 * search written back by the production projection (`settings.ts`).
 */

import type { Draft } from "immer";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	type CaseListConfig,
	makeTranslationUnitId,
	SEARCH_INPUT_TYPE_PROPERTY_TYPES,
	type Uuid,
} from "@/lib/domain";
import { authoredCasePropertyNameSchema } from "@/lib/domain/casePropertyName";
import {
	type CasePropertyDataType,
	effectiveDataType,
} from "@/lib/domain/casePropertyTypes";
import { casePropertyIn } from "@/lib/domain/caseTypes";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import { CASE_TYPE_PATTERN } from "@/lib/domain/expression/types";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import type {
	CaseSearchConfig,
	OrdinaryCaseSearchConfig,
	SearchFilter,
	SearchInputDef,
} from "@/lib/domain/modules";
import { produce } from "@/lib/domain/produce";
import { recordFromEntries } from "@/lib/domain/records";
import {
	CASE_NODE_ATTRIBUTE_PROPERTIES,
	isDeviceOnlyCaseProperty,
} from "@/lib/domain/standardCaseProperties";
import { USERCASE_CASE_TYPE } from "@/lib/domain/usercase";
import { circumstanceFinding } from "@/lib/publish/hqFindings";
import { sourceOffersAdditionalCaseTypes } from "../../hq/advancedCaseSearchSetting";
import { inactiveInlineSearchSettings } from "../../hq/listFirstSearch";
import {
	isProjectSearchId,
	isProjectSearchParameter,
} from "../../hq/projectSearch";
import { searchButtonUndeclaredInstances } from "../../suite/case-search/buttonCondition";
import {
	literalDateRangeSearchTarget,
	readSearchFilterTarget,
} from "../../suite/case-search/nativeFilters";
import {
	defaultOrderIndexClass,
	invalidOrderRows,
	readBuiltInOrderRows,
	readDedicatedOrder,
	readRequestOrderText,
	requestOrderText,
} from "../../suite/case-search/requestOrder";
import { simpleArmNeedsXPathQueryEmission } from "../../suite/case-search/simpleArmDerivation";
import { chargeWork, rethrowWorkStop } from "../../workMeter";
import type { ClaimSite } from "../accounting";
import { withCandidate } from "../candidate";
import {
	appCodes,
	sourceCode,
	sourceText,
	translatedTexts,
} from "../caseList/columns";
import { caseListReadings, sameState } from "../caseList/details";
import { dateSortDeclarations } from "../caseList/order";
import {
	declareScannedParent,
	noteProperty,
	rememberReadParents,
} from "../caseManagement/catalog";
import {
	type Claim,
	defineClaims,
	derived,
	drop,
	refuse,
	take,
} from "../claims";
import type { DraftApp, DraftModule, ReadContext } from "../context";
import { type ExpressionReading, readExpressions } from "../expressions";
import { readExpression } from "../expressions/readExpression";
import {
	scanReads,
	searchRowHoleReads,
	searchRowProperties,
	searchRowRelations,
} from "../expressions/scanReads";
import { externalKey } from "../identity";
import { isJsonObject, type JsonCursor, objectMembers } from "../jsonCursor";
import { manifestFindingOf } from "../languages";
import {
	type PendingExpression,
	pendingPlaceholder,
} from "../pendingExpressions";
import { whereText } from "../place";
import { readProjectionInputs } from "../projectionInputs";
import {
	applyExpressionCircumstance,
	applyExpressionClaim,
	claimsDeferred,
	dropDeferredClaims,
	provisionalDocument,
	recordExpressionRewrite,
	refusalDeferred,
	replaceDeferredRefusal,
	settleDeferredClaims,
	settleDeferredRefusal,
	settleDeferredRefusals,
} from "../provisional";
import { readFormSyntax } from "../syntaxRead";
import { expressionEnvOf } from "../xform";
import { guessKey, noteDateRangeGuesses } from "./dateRangeGuesses";
import { readGuardText } from "./guardSplit";
import {
	PROMPT_CLAIMS,
	type PromptReading,
	readSearchPrompts,
} from "./prompts";
import {
	classifySearchRows,
	dateFieldDeclarations,
	MARKERS_HELD,
	ROWS_HELD,
	rowEarlyReads,
	type SearchRow,
} from "./rows";
import {
	claimUndeclaredSearchKeys,
	guardEnding,
	holdsText,
	hqAutoSelects,
	ownersWithoutClauseRegistration,
	partOfGuard,
	projectedRuntimeGuards,
	readAdditionalSearchRecordTypes,
	readSearchResultsName,
	readSearchSettings,
	registerListOwner,
	runtimeGuardEndings,
	SETTING_CLAIMS,
	settleSearchSettings,
	sharedOwnerRuleFits,
	spelledAsShown,
	withoutNormalizeSpace,
} from "./settings";
import {
	offersSearch,
	readSearchWorkflow,
	searchPlace,
	WORKFLOW_CLAIMS,
} from "./workflow";

export { classifySearchRows } from "./rows";

const S = "case-search/";
const ROUND_TRIP = `${S}the-generated-search-round-trip-remote-request-query-results`;
const MARKERS = MARKERS_HELD;

export const SEARCH_CLAIMS = defineClaims("search", {
	configShared: take(ROUND_TRIP, "schema:ShadowModule.search_config"),
	parameterRows: take(
		`${S}case-search-endpoint-id`,
		"schema:CaseSearch.default_properties",
	),
	parameter: take(
		`${S}case-search-endpoint-id`,
		"schema:DefaultCaseSearchProperty",
	),
	parameterName: take(
		`${S}case-search-endpoint-id`,
		"schema:DefaultCaseSearchProperty.property",
	),
	configModule: take(ROUND_TRIP, "schema:Module.search_config"),
	configAdvanced: take(ROUND_TRIP, "schema:AdvancedModule.search_config"),
	inactive: derived(ROUND_TRIP, "schema:CaseSearch"),
	rows: take(ROWS_HELD, "schema:CaseSearch.default_properties"),
	rowProperty: take(ROWS_HELD, "schema:DefaultCaseSearchProperty.property"),
	rowValue: take(ROWS_HELD, "schema:DefaultCaseSearchProperty.defaultValue"),
	zeroInput: take(`${S}match-all-match-none`, "csql-fn:match-all"),
	markers: take(MARKERS, "schema:CaseSearch.default_properties"),
	markerProperty: take(MARKERS, "schema:DefaultCaseSearchProperty.property"),
	markerValue: take(MARKERS, "schema:DefaultCaseSearchProperty.defaultValue"),
	includeClosedBeside: drop(
		`${S}default-properties-entry-keyed-include-closed-beside-a-prompt-or`,
		"schema:DefaultCaseSearchProperty.property",
	),
	tagBeside: drop(
		`${S}default-properties-entry-keyed-x-commcare-tag-module-name-beside`,
		"schema:DefaultCaseSearchProperty.property",
	),
	noValue: refuse(
		`${S}default-properties-entry-with-no-defaultvalue-hq-stores-an-empty`,
		"schema:DefaultCaseSearchProperty",
	),
	plainKey: take(
		`${S}default-properties-entry-keyed-by-a-plain-property-property-p`,
		"schema:DefaultCaseSearchProperty.property",
	),
	/** A filter keyed `owner_id`, which HQ's search reads as the case's owner. */
	ownerFilterKey: take(`${S}a-search-key-named-owner-id`, "csql-key:owner_id"),
	ancestorKey: take(
		`${S}default-properties-entry-keyed-by-an-ancestor-path-parent-p`,
		"schema:DefaultCaseSearchProperty.property",
	),
	projectKey: take(
		`${S}default-properties-entry-keyed-owner-id-case-id-commcare-project`,
		"schema:DefaultCaseSearchProperty.property",
	),
	defaultOrder: take(
		`${S}default-filter-orders-the-records-the-search-sends`,
		"schema:DefaultCaseSearchProperty.property",
	),
	defaultOrderValue: take(
		`${S}default-filter-orders-the-records-the-search-sends`,
		"schema:DefaultCaseSearchProperty.defaultValue",
	),
	defaultOrderFallback: take(
		`${S}default-filter-resets-order-with-index-fallback`,
		"schema:DefaultCaseSearchProperty.property",
	),
	defaultOrderFallbackValue: take(
		`${S}default-filter-resets-order-with-index-fallback`,
		"schema:DefaultCaseSearchProperty.defaultValue",
	),
	sortReserved: take(
		`${S}a-server-order-naming-a-property-nova-reserves`,
		"schema:DefaultCaseSearchProperty.property",
	),
	sortReservedValue: take(
		`${S}a-server-order-naming-a-property-nova-reserves`,
		"schema:DefaultCaseSearchProperty.defaultValue",
	),
	sortDeviceOnlyValue: take(
		`${S}a-server-order-naming-a-property-only-devices-hold`,
		"schema:DefaultCaseSearchProperty.defaultValue",
	),
	sortDeviceOnly: take(
		`${S}a-server-order-naming-a-property-only-devices-hold`,
		"schema:DefaultCaseSearchProperty.property",
	),
	unmappedOrderComparison: refuse(
		`${S}default-order-with-an-unmapped-comparison`,
		"schema:DefaultCaseSearchProperty.property",
	),
	runtimeKey: take(
		`${S}a-commcare-sort-x-commcare-custom-related-case-property-or-case`,
		"schema:DefaultCaseSearchProperty.property",
	),
	/** A literal request setting no typed filter names, kept as the value the device sends. */
	literalRequestValue: take(
		`${S}default-properties-entry-keyed-commcare-sort-x-commcare-custom`,
		"schema:DefaultCaseSearchProperty.property",
	),
	relatedTwice: refuse(
		`${S}an-x-commcare-custom-related-case-property-entry-together-with`,
		"schema:DefaultCaseSearchProperty.property",
	),
	relatedInTwoFilters: refuse(
		`${S}x-commcare-custom-related-case-property-in-two-default-filters`,
		"schema:DefaultCaseSearchProperty.property",
	),
	requestRelatedPropertyDeviceOnly: refuse(
		`${S}a-related-record-property-only-devices-hold`,
		"schema:DefaultCaseSearchProperty.property",
	),
	requestRelatedProperty: take(
		`${S}default-related-record-id-property`,
		"schema:DefaultCaseSearchProperty.property",
	),
	requestRelatedPropertyValue: take(
		`${S}default-related-record-id-property`,
		"schema:DefaultCaseSearchProperty.defaultValue",
	),
	requestRelatedRecords: take(
		`${S}default-related-record-inclusion`,
		"schema:DefaultCaseSearchProperty.property",
	),
	requestTypeValue: take(
		`${S}default-properties-entry-keyed-case-type`,
		"schema:DefaultCaseSearchProperty.defaultValue",
	),
	caseTypeKey: take(
		`${S}default-properties-entry-keyed-case-type`,
		"schema:DefaultCaseSearchProperty.property",
	),
	endpointKey: refuse(
		`${S}default-properties-entry-keyed-x-commcare-endpoint-id`,
		"schema:DefaultCaseSearchProperty.property",
	),
	registryKey: refuse(
		`${S}default-properties-entry-keyed-x-commcare-data-registry`,
		"schema:DefaultCaseSearchProperty.property",
	),
	ownersKey: take(
		`${S}default-properties-entry-keyed-commcare-blacklisted-owner-ids`,
		"schema:DefaultCaseSearchProperty.property",
	),
	/** A prompt named for a property the field's type does not fit, held with the project
	 *  space's matching (`fieldsOverAnotherType`). */
	fieldOfAnotherType: take(
		`${S}search-field-over-a-property-of-another-type`,
		"schema:CaseSearchProperty.name",
	),
	ownersTwice: refuse(
		`${S}that-entry-together-with-blacklisted-owner-ids-expression`,
		"schema:DefaultCaseSearchProperty.property",
	),
});

const C = SEARCH_CLAIMS;

/**
 * The declared keys of a search a menu does not offer that the generated search's entry names,
 * each read past as inactive at its own key: HQ's build reads a search's settings only for a
 * menu that offers it (`util.py::module_offers_search`, which `RemoteRequestsHelper` and
 * `module_uses_case_search_endpoint` ask), but for `search_on_clear` beside the case list's auto
 * select, which its validator refuses whether or not the menu searches
 * (`helpers/validators.py::ModuleBaseValidator.validate_search_config`, `deriveInactiveSearch`).
 */
const INACTIVE_KEYS = defineClaims(
	"search.inactive",
	recordFromEntries(
		[
			"additional_case_types",
			"additional_registry_cases",
			"auto_launch",
			"blacklisted_owner_ids_expression",
			"case_search_endpoint_id",
			"custom_related_case_property",
			"custom_sort_properties",
			"data_registry",
			"data_registry_workflow",
			"default_properties",
			"default_search",
			"description",
			"include_all_related_cases",
			"inline_search",
			"instance_name",
			"properties",
			"search_button_display_condition",
			"search_button_label",
			"search_on_clear",
			"title_label",
		].map((key) => [key, derived(ROUND_TRIP, `schema:CaseSearch.${key}`)]),
	) as Record<string, Claim<"derived">>,
);

/** What the settle takes from one menu's first pass. */
interface SearchReading {
	readonly module: DraftModule;
	readonly cursor: JsonCursor;
	readonly prompts: readonly PromptReading[];
	readonly rows: readonly SearchRow[];
	readonly formsReadSearch: boolean;
	readonly zeroInput: boolean;
	readonly usesProjectSearch: boolean;
	/** Whether the default filters are only HQ's two markers, on a menu with no prompt. */
	readonly markersOnly: boolean;
	readonly whole: boolean;
}

const READINGS = new WeakMap<ReadContext, Map<Uuid, SearchReading>>();

/** Search request operands need Project data before the CSQL row can bind. */
export function* searchRowDependencySlots(
	ctx: ReadContext,
): Iterable<PendingExpression> {
	for (const reading of READINGS.get(ctx)?.values() ?? [])
		for (const row of reading.rows)
			yield {
				ref: {
					entity: "module",
					uuid: reading.module.uuid,
					slot: "case_search_filter",
				},
				text: row.text,
				mode: { target: "hq-json", interpolation: "none" },
				place: row.cursor.place,
				key: "csql-key:_xpath_query",
			};
}

/** Whether a row's text is Nova's zero-input value, the literal `'match-all()'`. */
function isZeroInputText(text: unknown): boolean {
	if (typeof text !== "string") return false;
	const read = readFormSyntax(text);
	return (
		read.ok && read.node?.kind === "string" && read.node.value === "match-all()"
	);
}

/** Whether a default filter's value is a literal, the one value a request key can be typed by. */
function isLiteralValue(text: string): boolean {
	const read = readFormSyntax(text);
	return (
		read.ok && (read.node?.kind === "string" || read.node?.kind === "number")
	);
}

/** The keys whose value names properties or case types, chosen at runtime where it is computed
 *  (`case_search/models.py::_parse_commcare_sort_properties`, `utils.py::get_expanded_case_results`,
 *  `utils.py::CaseSearchQueryBuilder._get_initial_search_es`). */
const NAMING_KEYS = new Set([
	"commcare_sort",
	"x_commcare_custom_related_case_property",
	"case_type",
]);

/**
 * The finding for a default filter keyed by anything but a row or a zero-input marker. The
 * refusals of a request key come before the rows that hold the key: the related-case property
 * arriving beside `custom_related_case_property`, or in two default filters, which HQ's request
 * then carries twice (`case_search/models.py::CaseSearchRequestConfig`).
 */
function keyFinding(
	key: string,
	ownersExpression: boolean,
	relatedPropertySet: boolean,
	relatedFilters: number,
) {
	if (key === "x_commcare_custom_related_case_property" && relatedPropertySet)
		return C.relatedTwice;
	if (key === "x_commcare_custom_related_case_property" && relatedFilters > 1)
		return C.relatedInTwoFilters;
	if (key === "commcare_blacklisted_owner_ids")
		return ownersExpression ? C.ownersTwice : undefined;
	if (
		key === "case_type" ||
		key === "x_commcare_include_all_related_cases" ||
		key === "x_commcare_custom_related_case_property"
	)
		return undefined;
	if (key === "x_commcare_endpoint_id") return C.endpointKey;
	if (key === "x_commcare_data_registry") return C.registryKey;
	return undefined;
}

const BUILT_IN_ORDER_REQUEST_OVERRIDES: ReadonlySet<string> = new Set([
	"commcare_sort",
	"x_commcare_endpoint_id",
	"x_commcare_data_registry",
]);

/** The default filters: each `_xpath_query` row kept, the markers read, every other key refused. */
function readDefaultFilters(
	ctx: ReadContext,
	module: DraftModule,
	cursor: JsonCursor,
	hasPrompts: boolean,
): {
	ok: boolean;
	rows: SearchRow[];
	filters: SearchFilter[];
	requestTypes: string[];
	coveredSettings: Set<string>;
	relatedIdProperty?: string;
	/** Each key a default filter other than a row names, with the pointer of each such filter's
	 *  `property`. */
	names: Map<string, string[]>;
	zeroInput: boolean;
	markersOnly: boolean;
} {
	const { accounting } = ctx;
	const filters: SearchFilter[] = [];
	const stored = cursor.peek("default_properties");
	const entries = objectMembers(stored) ?? [];
	const prompts = cursor.peek("properties");
	const builtInReceiver =
		!cursor.peek("case_search_endpoint_id") &&
		!cursor.peek("data_registry") &&
		// Answers can replace the sort or send it to a different HQ receiver.
		(prompts === undefined ||
			(Array.isArray(prompts) &&
				!(objectMembers(prompts) ?? []).some(
					(prompt) =>
						prompt.is_group !== true &&
						prompt.exclude !== true &&
						typeof prompt.name === "string" &&
						BUILT_IN_ORDER_REQUEST_OVERRIDES.has(prompt.name),
				))) &&
		entries.every(
			(entry) =>
				entry.property !== "x_commcare_endpoint_id" &&
				entry.property !== "x_commcare_data_registry",
		);
	const orderEntries = entries.filter(
		(entry) => entry.property === "commcare_sort",
	);
	const literalSortText = (value: unknown): string | undefined => {
		if (typeof value !== "string") return undefined;
		const syntax = readFormSyntax(value);
		return syntax.ok && syntax.node?.kind === "string"
			? syntax.node.value
			: undefined;
	};
	const orderRows = entries.flatMap((entry, index) =>
		entry.property === "commcare_sort" ? [index] : [],
	);
	const texts = orderEntries.map((entry) =>
		literalSortText(entry.defaultValue),
	);
	const parsedRows =
		builtInReceiver && texts.every((v): v is string => v !== undefined)
			? readBuiltInOrderRows(texts)
			: undefined;
	const invalidRows = new Set<number>();
	if (
		builtInReceiver &&
		texts.every((text): text is string => text !== undefined)
	) {
		for (const position of invalidOrderRows(texts))
			invalidRows.add(orderRows[position]);
	}
	const ordersByRow = new Map(
		orderRows.map((index, position) => [index, parsedRows?.[position]]),
	);
	const markersOnly =
		!hasPrompts &&
		entries.length > 0 &&
		entries.every(
			(one) =>
				one.property === "include_closed" ||
				one.property === "x_commcare_tag_module_name",
		);
	const zeroInput =
		!hasPrompts &&
		entries.length === 1 &&
		entries[0]?.property === "_xpath_query" &&
		isZeroInputText(entries[0]?.defaultValue) &&
		!ctx.input.held?.explicitSearchRows.has(
			ctx.input.resolver.uuidOf(
				externalKey.searchFilter(module.uniqueId, "_xpath_query", 0),
			),
		);
	const list = cursor.list(
		"default_properties",
		"DefaultCaseSearchProperty",
		markersOnly ? C.markers : C.rows,
	);
	const ownersExpression = holdsText(
		cursor,
		"blacklisted_owner_ids_expression",
	);
	const relatedPropertySet = holdsText(cursor, "custom_related_case_property");
	// Core sends every default filter's value, blank or not (`ValueQueryData.getValues`), so two
	// filters under this key always reach HQ as two values.
	const relatedFilters = entries.filter(
		(entry) => entry.property === "x_commcare_custom_related_case_property",
	).length;
	const rows: SearchRow[] = [];
	const requestTypes: string[] = [];
	let relatedIdProperty: string | undefined;
	const coveredSettings = new Set<string>();
	const names = new Map<string, string[]>();
	const addName = (property: string, row: JsonCursor) =>
		names.set(property, [
			...(names.get(property) ?? []),
			`${row.pointer}/property`,
		]);
	let ok = true;
	list.forEach((row, index) => {
		const key = row.peek("property");
		const property = typeof key === "string" ? key : "";
		const value = row.peek("defaultValue");
		if (
			property === "include_closed" ||
			property === "x_commcare_tag_module_name"
		) {
			if (markersOnly) {
				row.take("property", C.markerProperty, String).value;
				row.take("defaultValue", C.markerValue, String).value;
			} else {
				row.drop(
					"property",
					property === "include_closed" ? C.includeClosedBeside : C.tagBeside,
				);
				row.drop(
					"defaultValue",
					property === "include_closed" ? C.includeClosedBeside : C.tagBeside,
				);
			}
			return;
		}
		// A filter with no value is refused whole, one finding at the search, whether HQ stores the
		// key blank or leaves it out (`DefaultCaseSearchProperty.defaultValue` keeps no `None`): its
		// key belongs to it.
		if (typeof value !== "string" || value.trim() === "") {
			row.refuseWhole(
				C.noValue,
				property === "" ? undefined : { name: property },
			);
			if (property !== "" && property !== "_xpath_query")
				addName(property, row);
			ok = false;
			return;
		}
		if (property !== "_xpath_query") {
			// A literal order stays among the filters at its original position.
			const heldCalculation =
				NAMING_KEYS.has(property) &&
				ctx.input.held?.explicitSearchRows.has(
					ctx.input.resolver.uuidOf(
						externalKey.searchFilter(
							module.uniqueId,
							property,
							names.get(property)?.length ?? 0,
						),
					),
				) === true;
			let indexClass: ReturnType<typeof defaultOrderIndexClass>;
			let unmappedComparison = false;
			if (property === "commcare_sort" && !heldCalculation) {
				const text = literalSortText(value);
				const parsedOrder =
					text === undefined ? undefined : readRequestOrderText(text);
				indexClass =
					text === undefined ? undefined : defaultOrderIndexClass(text);
				unmappedComparison = invalidRows.has(index);
				const parsedRow = ordersByRow.get(index);
				const order = parsedRow?.some((term) => term.comparison === "discarded")
					? parsedRow
					: (parsedOrder?.order ?? parsedRow);
				const usesFallback = order?.some(
					(term) =>
						term.comparison === "indexed-fallback" ||
						term.comparison === "discarded",
				);
				if (order !== undefined) {
					const removedSuffix = parsedOrder?.removedSuffix;
					const occurrence = names.get(property)?.length ?? 0;
					addName(property, row);
					const uuid = accounting.identity(
						ctx.identities.claim(
							externalKey.searchFilter(module.uniqueId, property, occurrence),
							`${module.uniqueId}/search/filter/${index}`,
						),
						row.place,
						"schema:DefaultCaseSearchProperty.property",
					);
					if (!uuid) {
						ok = false;
						return;
					}
					const keyClaim = usesFallback
						? C.defaultOrderFallback
						: indexClass === "reserved"
							? C.sortReserved
							: indexClass === "device-only"
								? C.sortDeviceOnly
								: C.defaultOrder;
					const valueClaim = usesFallback
						? C.defaultOrderFallbackValue
						: indexClass === "reserved"
							? C.sortReservedValue
							: indexClass === "device-only"
								? C.sortDeviceOnlyValue
								: C.defaultOrderValue;
					row.take("property", keyClaim, String).value;
					row.take("defaultValue", valueClaim, String).value;
					accounting.claimEntry(
						{ json: row, key: "property" },
						keyClaim.entry,
						"csql-key:commcare_sort",
						row.place,
					);
					// This filter's native syntax was read as one XPath string literal above.
					for (const key of [
						"xpath-expr:XPathStringLiteral",
						"xpath-token:STR",
					])
						accounting.claimEntry(
							{ json: row, key: "defaultValue" },
							"expressions-and-data/xpath-operators-and-literals",
							key,
							row.place,
						);
					if (text !== requestOrderText(order))
						sameState(
							ctx,
							C.defaultOrderValue.entry,
							`${row.pointer}/defaultValue`,
							removedSuffix
								? "search-order-unused-suffix-removed"
								: "search-order-direction-signs-respelled",
						);
					filters.push({ uuid, kind: "order", order });
					return;
				}
			}
			// The row's value is the filter the refusal names, and stands under its finding.
			const calculatedSetting =
				NAMING_KEYS.has(property) &&
				(heldCalculation ||
					!isLiteralValue(value) ||
					(property === "commcare_sort" && !unmappedComparison));
			const claim =
				calculatedSetting &&
				!(
					property === "x_commcare_custom_related_case_property" &&
					(relatedPropertySet || relatedFilters > 1)
				)
					? undefined
					: unmappedComparison
						? C.unmappedOrderComparison
						: keyFinding(
								property,
								ownersExpression,
								relatedPropertySet,
								relatedFilters,
							);
			if (claim === undefined) {
				const parsed = readFormSyntax(value);
				const name =
					parsed.ok && parsed.node?.kind === "string"
						? parsed.node.value
						: undefined;
				// HQ follows the ID saved under the literal name among each match's own saved
				// properties (`utils.py::get_expanded_case_results`, `get_case_property(...,
				// dynamic_only=True)`). A name Nova's catalog can hold is that property; any other
				// literal stays the value the device sends, which finds no saved ID Nova holds.
				const relatedName =
					property === "x_commcare_custom_related_case_property" &&
					name !== undefined &&
					(isDeviceOnlyCaseProperty(name) ||
						authoredCasePropertyNameSchema.safeParse(name).success);
				if (!calculatedSetting && (property === "case_type" || relatedName)) {
					if (
						property === "x_commcare_custom_related_case_property" &&
						name !== undefined &&
						isDeviceOnlyCaseProperty(name)
					) {
						const claim = C.requestRelatedPropertyDeviceOnly;
						const detail = { name };
						row.refuse("property", claim, detail);
						accounting.cover(
							{ json: row, key: "defaultValue" },
							manifestFindingOf(claim, row.place, detail),
						);
						ok = false;
						return;
					}
					const match =
						property === "case_type" ? C.caseTypeKey : C.requestRelatedProperty;
					const valid =
						name !== undefined &&
						(property === "case_type" ? CASE_TYPE_PATTERN.test(name) : true);
					if (!valid || name === undefined) {
						accounting.circumstance("unrecognized", row.place, {
							name: "schema:DefaultCaseSearchProperty.defaultValue",
						});
						ok = false;
						return;
					}
					row.take("property", match, String).value;
					row.take(
						"defaultValue",
						property === "case_type"
							? C.requestTypeValue
							: C.requestRelatedPropertyValue,
						String,
					).value;
					const occurrence = names.get(property)?.length ?? 0;
					addName(property, row);
					const uuid = accounting.identity(
						ctx.identities.claim(
							externalKey.searchFilter(module.uniqueId, property, occurrence),
							`${module.uniqueId}/search/filter/${index}`,
						),
						row.place,
						"schema:DefaultCaseSearchProperty.property",
					);
					if (uuid === undefined) {
						ok = false;
						return;
					}
					if (property === "case_type") {
						requestTypes.push(name);
						filters.push({ uuid, kind: "request-record-type", caseType: name });
					} else {
						relatedIdProperty = name;
						filters.push({ uuid, kind: "related-record-id", property: name });
					}
					return;
				}
				const target =
					readSearchFilterTarget(property) ??
					literalDateRangeSearchTarget(property);
				const occurrence = names.get(property)?.length ?? 0;
				addName(property, row);
				if (target === undefined) {
					const detail = { name: "schema:DefaultCaseSearchProperty.property" };
					accounting.circumstance("unrecognized", row.place, detail);
					const finding = circumstanceFinding(
						"unrecognized",
						row.place,
						detail,
					);
					accounting.cover({ json: row, key: "property" }, finding);
					accounting.cover({ json: row, key: "defaultValue" }, finding);
					ok = false;
					return;
				}
				const literalSetting =
					(property === "commcare_sort" ||
						property === "x_commcare_custom_related_case_property") &&
					isLiteralValue(value);
				const claim = literalSetting
					? C.literalRequestValue
					: calculatedSetting
						? C.runtimeKey
						: target.kind === "excluded-owners"
							? C.ownersKey
							: target.kind === "include-related-records"
								? C.requestRelatedRecords
								: "ancestors" in target && target.ancestors
									? C.ancestorKey
									: target.kind === "record-name" ||
											target.kind === "attribute" ||
											target.kind === "property"
										? C.plainKey
										: C.projectKey;
				row.take("property", claim, String).value;
				if (target.kind === "result-order") {
					accounting.claimEntry(
						{ json: row, key: "property" },
						claim.entry,
						"csql-key:commcare_sort",
						row.place,
					);
				}
				if (property === "owner_id")
					accounting.claimEntry(
						{ json: row, key: "property" },
						C.ownerFilterKey.entry,
						"csql-key:owner_id",
						row.place,
					);
				const uuid = accounting.identity(
					ctx.identities.claim(
						externalKey.searchFilter(module.uniqueId, property, occurrence),
						`${module.uniqueId}/search/filter/${index}`,
					),
					row.place,
					"schema:DefaultCaseSearchProperty.property",
				);
				if (uuid === undefined) {
					ok = false;
					return;
				}
				filters.push({ uuid, target, value: pendingPlaceholder("value") });
				ctx.pending.register(
					{
						ref: {
							entity: "module",
							uuid: module.uuid,
							slot: "search_filter_value",
							member: { filterUuid: uuid },
						},
						text: value,
						mode: { target: "hq-json", interpolation: "none" },
						place: row.place,
						key: "schema:DefaultCaseSearchProperty.defaultValue",
					},
					{ json: row, key: "defaultValue" },
				);
				return;
			}
			const detail = { name: property };
			row.refuse("property", claim, detail);
			// A key HQ's request carries twice is a class of the row and of the search's own key
			// beside it, so the refusal stands at that key too.
			const beside =
				claim === C.ownersTwice
					? "blacklisted_owner_ids_expression"
					: claim === C.relatedTwice
						? "custom_related_case_property"
						: undefined;

			const finding = manifestFindingOf(claim, row.place, detail);
			if (claim === C.relatedTwice && beside !== undefined) {
				if (!coveredSettings.has(beside))
					accounting.cover({ json: cursor, key: beside }, finding);
				coveredSettings.add(beside);
			} else if (beside !== undefined) {
				accounting.findingAt(
					claim,
					row.place,
					`${cursor.pointer}/${beside}`,
					detail,
				);
			}
			accounting.cover({ json: row, key: "defaultValue" }, finding);
			addName(property, row);
			ok = false;
			return;
		}
		row.take("property", C.rowProperty, String).value;
		// The key the row's value is sent under is the `csql-key` item HQ's search reads it as,
		// where it sits.
		accounting.claimEntry(
			{ json: row, key: "property" },
			ROWS_HELD,
			"csql-key:_xpath_query",
			row.place,
		);
		// A literal match-all may stand alone or among any number of other request rows.
		if (isZeroInputText(value)) {
			accounting.claimEntry(
				{ json: row, key: "defaultValue" },
				C.zeroInput.entry,
				"csql-fn:match-all",
				row.place,
			);
			if (!zeroInput) {
				const occurrence = names.get(property)?.length ?? 0;
				const uuid = accounting.identity(
					ctx.identities.claim(
						externalKey.searchFilter(module.uniqueId, property, occurrence),
						`${module.uniqueId}/search/filter/${index}`,
					),
					row.place,
					"schema:DefaultCaseSearchProperty.property",
				);
				if (uuid === undefined) {
					ok = false;
					return;
				}
				row.take("defaultValue", C.rowValue, String).value;
				addName(property, row);
				filters.push({ uuid, kind: "match-all" });
				return;
			}
		}
		rows.push({ index, text: value, cursor: row });
	});
	return {
		ok,
		rows,
		filters,
		requestTypes,
		relatedIdProperty,
		coveredSettings,
		names,
		zeroInput,
		markersOnly,
	};
}

/** A search the menu does not offer: each key `CaseSearch` declares that `claimed` leaves is the
 *  shell's, read past as inactive where it holds a value other than HQ's default (a key at its
 *  default declares no search, so it names no entry), and a key it does not declare is claimed as
 *  on a search the menu offers, since the shell holds no such key. */
function deriveInactiveSearch(
	module: DraftModule,
	cursor: JsonCursor,
	claimed: ReadonlySet<string>,
): void {
	const stored = module.json.peek("search_config");
	const undeclared = new Set(cursor.undeclared());
	for (const key of Object.keys(isJsonObject(stored) ? stored : {}))
		if (!claimed.has(key) && !undeclared.has(key) && cursor.used(key)) {
			if (key === "search_on_clear" && hqAutoSelects(module))
				cursor.refuse(key, SETTING_CLAIMS.searchOnClearAuto);
			else cursor.derived(key, INACTIVE_KEYS[key] ?? C.inactive);
		}
	claimUndeclaredSearchKeys(cursor);
}

/**
 * The title and the subtitle of a search the menu does not offer, where the first publish writes
 * them another way. Nova writes such a search as its shell (`hqShells.ts::caseSearchConfigShell`,
 * as HQ's Case List page saves every menu, `views/modules.py::_gather_and_update_search_properties`):
 * both blank under every app language. HQ reads neither where the menu offers no search
 * (`util.py::module_offers_search` guards every read in its build), so a stored map that is not
 * blank under exactly the app's languages is recorded under `list-settings-respelled`. The shell's
 * `auto_launch` follows where the app runs, which a reading does not know, so the first publish's
 * list compares it with the stored one itself (`lib/deployment/reading/firstPublishChanges.ts`).
 */
function recordInactiveSearchRespellings(
	ctx: ReadContext,
	cursor: JsonCursor,
): void {
	const codes = appCodes(ctx);
	const blank = recordFromEntries(codes.map((code) => [code, ""] as const));
	for (const key of ["title_label", "description"] as const)
		if (!spelledAsShown(cursor.peek(key), blank, codes))
			sameState(
				ctx,
				INACTIVE_KEYS[key]?.entry ?? C.inactive.entry,
				`${cursor.pointer}/${key}`,
				"list-settings-respelled",
			);
}

/** A repeated key is a second value in the request. Its ordinal distinguishes its
 * expression from the first value, while the service identity is shared across menus. */
function readProjectSearch(
	ctx: ReadContext,
	module: DraftModule,
	cursor: JsonCursor,
	endpointId: number,
	config: Partial<OrdinaryCaseSearchConfig>,
): ReturnType<typeof readDefaultFilters> {
	const place = searchPlace(module);
	let searchUuid = ctx.draft.projectSearches.get(endpointId);
	if (searchUuid === undefined) {
		searchUuid = ctx.accounting.identity(
			ctx.identities.claim(
				externalKey.projectSearch(endpointId),
				module.uniqueId,
			),
			place,
			"schema:CaseSearch.case_search_endpoint_id",
		);
		if (searchUuid !== undefined) {
			const uuid = searchUuid;
			const name =
				ctx.input.held?.projectSearchNames?.[uuid]?.name ??
				`${module.module.name || "Project"} search`;
			ctx.writeDraft(() => {
				ctx.draft.projectSearches.set(endpointId, uuid);
				ctx.draft.appSettings.projectSearches ??= recordFromEntries([]);
				ctx.draft.appSettings.projectSearches[uuid] = { name };
			});
		}
	}
	cursor.take("case_search_endpoint_id", SETTING_CLAIMS.endpoint, Number).value;
	const defaults: NonNullable<
		OrdinaryCaseSearchConfig["projectSearch"]
	>["defaults"] = [];
	const names = new Map<string, string[]>();
	let ok = searchUuid !== undefined;
	for (const row of cursor.list(
		"default_properties",
		"DefaultCaseSearchProperty",
		C.parameterRows,
	)) {
		const name = row.peek("property");
		const value = row.peek("defaultValue");
		if (
			typeof name !== "string" ||
			!isProjectSearchParameter(name) ||
			typeof value !== "string" ||
			!value.trim()
		) {
			// Leave the exact unread key for accounting. A malformed service request cannot be adopted.
			ok = false;
			continue;
		}
		const sites = names.get(name) ?? [];
		const ordinal = sites.length;
		sites.push(`${row.pointer}/property`);
		names.set(name, sites);
		const uuid = ctx.accounting.identity(
			ctx.identities.claim(
				externalKey.projectSearchParameter(module.uniqueId, name, ordinal),
				row.pointer,
			),
			place,
			"schema:DefaultCaseSearchProperty.property",
		);
		if (!uuid) {
			ok = false;
			continue;
		}
		row.takeClass(C.parameter).value;
		row.take("property", C.parameterName, String).value;
		ctx.pending.register(
			{
				ref: {
					entity: "module",
					uuid: module.uuid,
					slot: "project_search_parameter",
					member: { parameterUuid: uuid },
				},
				text: value,
				mode: { target: "hq-json", interpolation: "none" },
				place,
				key: "schema:DefaultCaseSearchProperty.defaultValue",
			},
			{ json: row, key: "defaultValue" },
		);
		defaults.push({ uuid, name, value: pendingPlaceholder("value") });
	}
	if (searchUuid !== undefined) config.projectSearch = { searchUuid, defaults };
	return {
		ok,
		rows: [],
		names,
		filters: [],
		requestTypes: [],
		coveredSettings: new Set(),
		zeroInput: false,
		markersOnly: false,
	};
}

/** Before any expression binds: every menu's search, read from its `search_config`, and the type each date
 *  Search field declares written into the draft's catalog before any expression binds. */
export function readSearches(ctx: ReadContext, app: DraftApp): void {
	const readings = READINGS.get(ctx) ?? new Map<Uuid, SearchReading>();
	READINGS.set(ctx, readings);
	for (const module of app.modules) {
		const cursor = module.json.object(
			"search_config",
			"CaseSearch",
			module.docType === "ShadowModule"
				? C.configShared
				: module.docType === "AdvancedModule"
					? C.configAdvanced
					: C.configModule,
			searchPlace(module),
		);
		const offers = offersSearch(cursor);
		const inactiveInline = inactiveInlineSearchSettings(
			module.json.peek("search_config"),
		);
		const keptInlineKeys = inactiveInline
			? ["inline_search", "auto_launch", "default_search"]
			: [];
		if (inactiveInline) {
			const claims = WORKFLOW_CLAIMS.noSearchRows;
			cursor.take("inline_search", claims.inlineSearch, Boolean).value;
			cursor.take("auto_launch", claims.autoLaunch, Boolean).value;
			cursor.take("default_search", claims.defaultSearch, Boolean).value;
			ctx.writeDraft(() => {
				module.module.heldInactiveSearchInline = inactiveInline;
			});
		}
		// A menu with no case type lists no cases: a search it does not offer is its shell's,
		// claimed as inactive, and one it offers is left unclaimed, which the accounting names.
		if (module.module.caseType === undefined) {
			if (!offers) {
				readAdditionalSearchRecordTypes(ctx, module, cursor, false);
				const name = readSearchResultsName(
					ctx,
					module,
					cursor,
					searchPlace(module),
				);
				deriveInactiveSearch(
					module,
					cursor,
					new Set([
						"additional_case_types",
						...(name.claimed ? ["instance_name"] : []),
						...keptInlineKeys,
					]),
				);
				recordInactiveSearchRespellings(ctx, cursor);
			}
			continue;
		}
		const config: Partial<OrdinaryCaseSearchConfig> = {};
		if (!offers) {
			const settings = readSearchSettings(ctx, module, cursor, false, config);
			deriveInactiveSearch(
				module,
				cursor,
				new Set([...settings.claimed, ...keptInlineKeys]),
			);
			recordInactiveSearchRespellings(ctx, cursor);
			if (
				settings.owners !== undefined &&
				config.excludedOwnerIds !== undefined
			) {
				const owners = config.excludedOwnerIds;
				ctx.writeDraft(() => {
					(
						module.module as { caseSearchConfig?: CaseSearchConfig }
					).caseSearchConfig = {
						searchActionEnabled: false,
						excludedOwnerIds: owners,
					};
				});
			}
			continue;
		}
		const hasPrompts =
			Array.isArray(cursor.peek("properties")) &&
			(cursor.peek("properties") as unknown[]).length > 0;
		const endpoint = cursor.peek("case_search_endpoint_id");
		const usesProjectSearch = isProjectSearchId(endpoint);
		const filters = usesProjectSearch
			? readProjectSearch(ctx, module, cursor, endpoint, config)
			: readDefaultFilters(ctx, module, cursor, hasPrompts);
		const caseType = module.module.caseType;
		const { prompts, groups, groupRefused } = readSearchPrompts(
			ctx,
			module,
			cursor,
			filters.names,
			usesProjectSearch,
		);
		// A property the search's rows read, and a simple Search field's, is a property of the
		// catalog, as every expression's is. A record attribute an order names (`@case_type`,
		// `@status`) is the record's own, never a property (`requestOrder.ts::ATTRIBUTE_KEYS`).
		const propertySource =
			filters.relatedIdProperty ?? cursor.peek("custom_related_case_property");
		const orderedProperties = [
			...filters.filters.flatMap((row) => ("order" in row ? row.order : [])),
			...(readDedicatedOrder(cursor.peek("custom_sort_properties")) ?? []),
		]
			.filter((term) => term.comparison !== "discarded" && !term.literalKey)
			.map((term) => term.property)
			.filter((property) => !CASE_NODE_ATTRIBUTE_PROPERTIES.has(property));
		const properties = [
			...filters.filters.flatMap((row) =>
				"target" in row &&
				row.target.kind === "property" &&
				!row.target.ancestors
					? [row.target.property]
					: [],
			),
			...filters.rows.flatMap((row) => searchRowProperties(row.text)),
			...prompts.flatMap((prompt) =>
				!usesProjectSearch &&
				!prompt.refused &&
				prompt.input.kind === "simple" &&
				prompt.input.via === undefined
					? [prompt.input.property]
					: [],
			),
		].filter((property) => !CASE_NODE_ATTRIBUTE_PROPERTIES.has(property));
		// A row's relation functions name the related cases' types: a `parent` hop is a parent link
		// the catalog gives the child where it gives none, and each property a relation's filter
		// reads is a property of the related type. Rows bind at the settle, outside the expression
		// stage's scan, so they are declared here.
		const relations = filters.rows.map((row) =>
			searchRowRelations(row.text, caseType),
		);
		// A value the device works out in a row reads the cases the menu's own slot reads (the case
		// a menu above chose, a case of a type its read tests), declared as an expression's are.
		const holeReads = filters.rows.flatMap((row) =>
			searchRowHoleReads(
				row.text,
				module.uuid,
				() => provisionalDocument(ctx),
				expressionEnvOf(ctx),
			),
		);
		const related =
			relations.some(
				(one) => one.links.length > 0 || one.properties.length > 0,
			) ||
			properties.length > 0 ||
			orderedProperties.length > 0 ||
			(typeof propertySource === "string" && propertySource !== "") ||
			holeReads.length > 0 ||
			filters.requestTypes.length > 0;
		if (related && app.caseTypes != null)
			ctx.writeDraft(() => {
				app.caseTypes = produce(app.caseTypes ?? [], (draft) => {
					const told = ctx.input.held?.caseTypes;
					for (const name of filters.requestTypes) {
						if (
							!draft.some((type) => type.name === name) &&
							name !== USERCASE_CASE_TYPE
						)
							draft.push({ name, properties: [] });
					}
					const extras = cursor.peek("additional_case_types");
					const requested = new Set([
						caseType,
						...filters.requestTypes,
						...(Array.isArray(extras) ? extras : []),
					]);
					if (
						typeof propertySource === "string" &&
						authoredCasePropertyNameSchema.safeParse(propertySource).success &&
						!isDeviceOnlyCaseProperty(propertySource)
					) {
						if (
							!draft.some(
								(type) =>
									requested.has(type.name) &&
									type.properties.some(
										(property) => property.name === propertySource,
									),
							)
						) {
							noteProperty(draft, caseType, propertySource, told);
						}
					}
					for (const property of properties)
						noteProperty(draft, caseType, property, told);
					for (const property of orderedProperties) {
						const owners = [...requested].filter(
							(name): name is string =>
								typeof name === "string" &&
								(draft.some(
									(type) =>
										type.name === name &&
										type.properties.some((one) => one.name === property),
								) ||
									told?.declaredTypeOf(name, property) !== undefined),
						);
						for (const owner of owners.length ? owners : [caseType])
							noteProperty(draft, owner, property, told);
					}
					for (const { links, properties: reads } of relations) {
						rememberReadParents(ctx, links);
						for (const link of links) declareScannedParent(draft, link);
						for (const read of reads)
							noteProperty(draft, read.caseType, read.property, told);
					}
					for (const read of holeReads)
						noteProperty(draft, read.caseType, read.property, told);
				});
			});
		const workflow = readSearchWorkflow(ctx, module, cursor);
		const settings = readSearchSettings(
			ctx,
			module,
			cursor,
			true,
			config,
			filters.coveredSettings,
		);
		const search: OrdinaryCaseSearchConfig = { ...config, ...(workflow ?? {}) };
		// Standalone Search owns a flag-dependent remote selection datum.
		// An inline form entry uses the menu's list datum with all its types.
		if (
			ctx.input.advancedCaseSearchApplied === false &&
			search.formsReadSearch !== true &&
			search.projectSearch === undefined &&
			sourceOffersAdditionalCaseTypes(ctx.input.source.raw, module.uniqueId)
		)
			search.resultRecordTypes = "primary-only";
		// Search fields turn the search on with Nova's own settings, as a settings object that holds
		// none does (`effectiveCaseSearchConfig`), so a search with fields and no setting is read
		// with no settings object (`emptySearchSettingsBesideFieldsAreAbsent`).
		const settled =
			prompts.length > 0 &&
			module.module.caseListConfig !== undefined &&
			Object.values(search).every((value) => value === undefined)
				? undefined
				: search;
		ctx.writeDraft(() => {
			const list = module.module.caseListConfig as CaseListConfig | undefined;
			if (list !== undefined) {
				list.searchInputs = prompts.map(({ input }) => {
					if (!groupRefused || input.group === undefined) return input;
					const { group: _group, ...ungrouped } = input;
					return ungrouped;
				});
				if (groups.length > 0 && !groupRefused) list.searchInputGroups = groups;
				if (filters.filters.length) list.searchFilters = filters.filters;
			}
			const target = module.module as { caseSearchConfig?: CaseSearchConfig };
			if (settled === undefined) delete target.caseSearchConfig;
			else target.caseSearchConfig = settled;
		});
		const ownersHeld =
			settings.ownersWithoutClause !== true ||
			readOwnersWithoutClause(ctx, module, cursor);
		const declared = Array.isArray(cursor.peek("properties"))
			? (cursor.peek("properties") as unknown[]).length
			: 0;
		readings.set(module.uuid, {
			module,
			cursor,
			prompts,
			rows: filters.rows,
			formsReadSearch: workflow?.formsReadSearch === true,
			zeroInput: filters.zeroInput,
			usesProjectSearch,
			markersOnly: filters.markersOnly,
			whole:
				filters.ok &&
				settings.ok &&
				ownersHeld &&
				workflow !== undefined &&
				!groupRefused &&
				prompts.length + groups.length === declared &&
				prompts.every((prompt) => !prompt.refused),
		});
	}
	declareDateFieldsBeforeBinding(ctx, app, readings);
}

/**
 * A search's owner exclusion stored with no clause in the list filter, decided once the menu's
 * fields are in the draft: the stored list is bound as a proposal over the provisional document
 * (`expressions/readExpression.ts::readExpression`), and where Nova's list writes no clause for
 * the tree (`settings.ts::holdsOwnersWithoutClause`) the list is registered for the expression
 * stage and the search holds it; the settle's projection then holds the whole search. Returns
 * whether the exclusion is held.
 */
function readOwnersWithoutClause(
	ctx: ReadContext,
	module: DraftModule,
	cursor: JsonCursor,
): boolean {
	const registration = ownersWithoutClauseRegistration(module, cursor);
	if (registration === undefined) return true;
	const placeholder = pendingPlaceholder("value");
	const trial = withCandidate(provisionalDocument(ctx), (draft) => {
		const mod = draft.modules[module.uuid];
		if (mod === undefined) return;
		mod.caseSearchConfig = {
			...(mod.caseSearchConfig ?? {}),
			excludedOwnerIds: placeholder,
		} as CaseSearchConfig;
	});
	const inner = withoutNormalizeSpace(registration.text);
	if (inner !== registration.text) {
		const legacy = { ...registration, text: inner };
		const judged = readExpression(trial, legacy, expressionEnvOf(ctx));
		if (
			judged.kind !== "refused" &&
			sharedOwnerRuleFits(ctx, module, trial, judged.candidate)
		) {
			ctx.pending.register(legacy, {
				json: cursor,
				key: "blacklisted_owner_ids_expression",
			});
			ctx.writeDraft(() => {
				const target = module.module as { caseSearchConfig?: CaseSearchConfig };
				target.caseSearchConfig = {
					...target.caseSearchConfig,
					excludedOwnerIds: placeholder,
				} as CaseSearchConfig;
			});
			return true;
		}
	}
	const assigned = registerListOwner(ctx, module);
	const uuid = ctx.accounting.identity(
		ctx.identities.claim(
			externalKey.searchFilter(
				module.uniqueId,
				"search-setting:excluded-owners",
				0,
			),
			`${module.uniqueId}/search/excluded-owners`,
		),
		cursor.place,
		registration.key,
	);
	if (!uuid) return false;
	ctx.writeDraft(() => {
		const list = module.module.caseListConfig as CaseListConfig;
		if (assigned !== undefined) {
			const target = module.module as { caseSearchConfig?: CaseSearchConfig };
			target.caseSearchConfig = {
				...target.caseSearchConfig,
				excludedOwnerIds: placeholder,
			} as CaseSearchConfig;
		}
		list.searchFilters = [
			...(list.searchFilters ?? []),
			{
				uuid,
				target: { kind: "excluded-owners", placement: "search-setting" },
				value: placeholder,
			},
		];
	});
	ctx.pending.register(
		{
			...registration,
			ref: {
				entity: "module",
				uuid: module.uuid,
				slot: "search_filter_value",
				member: { filterUuid: uuid },
			},
		},
		{ json: cursor, key: "blacklisted_owner_ids_expression" },
	);
	return true;
}

/** The types the catalog gives a menu's case type's properties: declared, else its writers'. */
function propertyTypes(doc: BlueprintDoc, caseType: string | undefined) {
	return (
		effectiveCaseTypes(doc).find((type) => type.name === caseType)
			?.properties ?? []
	);
}

/** The types declared before the expression stage, per reading: each case type and property
 *  declared, with the type. */
const EARLY_DECLARATIONS = new WeakMap<
	ReadContext,
	readonly {
		readonly caseType: string;
		readonly property: string;
		readonly dataType: CasePropertyDataType;
	}[]
>();

/**
 * The types the Search fields give properties no writer types, written into the draft's catalog
 * before the expression stage, so every slot that reads such a property (a search's own rows, a
 * filter comparing it with a date) binds against the type the field declares. A date range field
 * over such a property declares it `date`, one of the two types the gate takes for a date range
 * field (`SEARCH_INPUT_TYPE_PROPERTY_TYPES`), which the field's print, HQ's prompt alone, does
 * not tell apart, so a record slot's comparison types it instead where one compares it
 * (`dateRangeGuesses.ts`); a field whose row is its derivation
 * declares the type under which the row reads as that derivation (`rows.ts::dateFieldDeclarations`);
 * and a property a row compares with a value of a known type takes that type, under which the row
 * reads back (`rows.ts::rowEarlyReads`). The same reading of the rows names the worker's own data
 * they read (`searchRowUserFields`). Last, a case list's `date` order element declares the date
 * class for a property nothing else types and no expression reads (`declareDateSorts`). A Hidden
 * Value writer is typed only once its expression is bound, so the settle takes back each
 * declaration a writer then types (`settleSearches`). The first menu to declare a property decides
 * its type.
 */
function declareDateFieldsBeforeBinding(
	ctx: ReadContext,
	app: DraftApp,
	readings: ReadonlyMap<Uuid, SearchReading>,
): void {
	const doc = provisionalDocument(ctx);
	const declarations: {
		caseType: string;
		property: string;
		dataType: CasePropertyDataType;
	}[] = [];
	const guesses = new Set<string>();
	const userFields: string[] = [];
	const sessionUserFields: string[] = [];
	const declare = (
		caseType: string,
		property: string,
		dataType: CasePropertyDataType,
	) => {
		if (
			!declarations.some(
				(one) => one.caseType === caseType && one.property === property,
			)
		)
			declarations.push({ caseType, property, dataType });
	};
	for (const module of app.modules) {
		const reading = readings.get(module.uuid);
		const mod = menuWithInheritedCaseSettings(doc, module.uuid);
		const caseType = mod?.caseType;
		if (reading === undefined || !reading.whole || caseType === undefined)
			continue;
		const properties = propertyTypes(doc, caseType);
		for (const input of mod?.caseListConfig?.searchInputs ?? [])
			if (
				input.kind === "simple" &&
				input.type === "date-range" &&
				input.via === undefined &&
				properties.find((property) => property.name === input.property)
					?.data_type === undefined
			) {
				const before = declarations.length;
				declare(caseType, input.property, "date");
				if (declarations.length > before)
					guesses.add(guessKey(caseType, input.property));
			}
		for (const { property, dataType } of dateFieldDeclarations(
			ctx,
			doc,
			module,
			reading,
		))
			declare(caseType, property, dataType);
		const early = rowEarlyReads(ctx, doc, module, reading);
		for (const one of early.types)
			declare(one.caseType, one.property, one.dataType);
		for (const field of early.userFields)
			if (!userFields.includes(field)) userFields.push(field);
		for (const field of early.sessionUserFields)
			if (!sessionUserFields.includes(field)) sessionUserFields.push(field);
	}
	declareDateSorts(ctx, app, doc, declare);
	EARLY_DECLARATIONS.set(ctx, declarations);
	noteDateRangeGuesses(ctx, guesses);
	ROW_USER_FIELDS.set(ctx, { userFields, sessionUserFields });
	const catalog = app.caseTypes;
	if (declarations.length === 0 || catalog === undefined || catalog === null)
		return;
	const next = produce(catalog, (draft) => {
		for (const { caseType, property, dataType } of declarations) {
			const declared = draft
				.find((one) => one.name === caseType)
				?.properties.find((one) => one.name === property);
			if (declared !== undefined) declared.data_type = dataType;
		}
	});
	ctx.writeDraft(() => {
		app.caseTypes = next;
	});
}

/**
 * The type a case list's `date` order element declares for a property nothing else types and no
 * expression reads (`caseList/order.ts::dateSortDeclarations`), after every Search field's and
 * row's own. The element is one print of the date class's three types, so the declaration is the
 * first of them; an expression that reads the property binds under the member the source was
 * written for, a date compared with a day, a date and time with a moment, so a property any
 * pending expression reads (`expressions/scanReads.ts::scanReads`) takes no declaration here.
 */
function declareDateSorts(
	ctx: ReadContext,
	app: DraftApp,
	doc: BlueprintDoc,
	declare: (
		caseType: string,
		property: string,
		dataType: CasePropertyDataType,
	) => void,
): void {
	const inputs = readProjectionInputs(ctx);
	const found = app.modules.flatMap((module) => {
		const list = caseListReadings(ctx).get(module.uuid);
		return list === undefined || !list.whole
			? []
			: dateSortDeclarations(
					doc,
					module.uuid,
					list.sort,
					inputs.assets !== undefined,
					inputs.lookupNaming,
				);
	});
	if (found.length === 0) return;
	const read = new Set(
		scanReads(ctx.pending.list(), doc, expressionEnvOf(ctx)).caseProperties.map(
			(one) => JSON.stringify([one.caseType, one.property]),
		),
	);
	for (const one of found)
		if (!read.has(JSON.stringify([one.caseType, one.property])))
			declare(one.caseType, one.property, one.dataType);
}

/** The names of the worker's own data each reading's search rows read, per reading. */
const ROW_USER_FIELDS = new WeakMap<
	ReadContext,
	{
		readonly userFields: readonly string[];
		readonly sessionUserFields: readonly string[];
	}
>();

/**
 * The names of the worker's own data the reading's search filter rows read, in the order first
 * read (`rows.ts::rowEarlyReads`), known once the searches' first pass has run. A row binds at the
 * settle, outside the expression stage's slots, so the worker properties minted from that stage's
 * reads must take these too, or the row would read the name back as no property of the app.
 * `sessionUserFields` are those a row reads from the session and not the worker's own case.
 */
export function searchRowUserFields(ctx: ReadContext): {
	readonly userFields: readonly string[];
	readonly sessionUserFields: readonly string[];
} {
	return ROW_USER_FIELDS.get(ctx) ?? { userFields: [], sessionUserFields: [] };
}

/** `doc` without each early declaration a writer of the bound document types: the writer's type
 *  is the property's, as it is in the document the reading's source was emitted from. */
function takeBackWriterTypedDeclarations(
	ctx: ReadContext,
	doc: BlueprintDoc,
): BlueprintDoc {
	const early = EARLY_DECLARATIONS.get(ctx) ?? [];
	if (early.length === 0) return doc;
	const removing = (
		draft: BlueprintDocShape,
		keep: (one: (typeof early)[number]) => boolean,
	) => {
		for (const one of early) {
			if (keep(one)) continue;
			const declared = draft.caseTypes
				?.find((type) => type.name === one.caseType)
				?.properties.find((property) => property.name === one.property);
			if (declared?.data_type === one.dataType) delete declared.data_type;
		}
	};
	const without = withCandidate(doc, (draft) => removing(draft, () => false));
	return withCandidate(doc, (draft) =>
		removing(
			draft,
			(one) =>
				propertyTypes(without, one.caseType).find(
					(property) => property.name === one.property,
				)?.data_type === undefined,
		),
	);
}

/**
 * Each simple field that rides its bare prompt key (`simpleArmNeedsXPathQueryEmission`) whose
 * property the app's writers type as something its type does not admit
 * (`SEARCH_INPUT_TYPE_PROPERTY_TYPES`, the table the gate refuses Nova's own matching by), held
 * with the project space's matching. The project space matches a bare key by its own rule
 * whatever Nova names the field's matching, a date range over text by the date HQ's index reads
 * from the stored text (`case_search.py::case_property_date_range`, the `.date` multifield), and
 * the gate admits that matching over any type, which the projection writes alike. A field its
 * search matches through a condition is derived only where its type fits
 * (`rows.ts::typeFitsProperty`), and keeps its condition elsewhere.
 */
function fieldsOverAnotherType(ctx: ReadContext, reading: SearchReading): void {
	const doc = ctx.doc;
	const mod = doc && menuWithInheritedCaseSettings(doc, reading.module.uuid);
	if (doc === undefined || mod?.caseType === undefined) return;
	chargeWork("visit", reading.prompts.length);
	const prompts = new Map(
		reading.prompts.map((prompt) => [prompt.uuid, prompt]),
	);
	const native = new Set<Uuid>();
	for (const input of mod.caseListConfig?.searchInputs ?? []) {
		if (
			input.kind !== "simple" ||
			input.matching === "project-space" ||
			simpleArmNeedsXPathQueryEmission(input)
		)
			continue;
		const allowed = SEARCH_INPUT_TYPE_PROPERTY_TYPES[input.type];
		const property = casePropertyIn(
			effectiveCaseTypes(doc),
			mod.caseType,
			input.property,
		);
		// As at the gate, a declared property with no concrete writer
		// type has text semantics. A missing property is a separate finding.
		if (
			allowed === undefined ||
			property === undefined ||
			allowed.includes(effectiveDataType(property))
		)
			continue;
		native.add(input.uuid);
		// The prompt's name is a use of this class too: it names a property the field's type does
		// not fit.
		const prompt = prompts.get(input.uuid);
		if (prompt !== undefined)
			ctx.accounting.claimEntryClass(
				{ json: prompt.cursor, key: "name" },
				C.fieldOfAnotherType.entry,
				"schema:CaseSearchProperty.name",
				searchPlace(reading.module),
			);
	}
	if (native.size === 0) return;
	ctx.doc = withCandidate(doc, (draft) => {
		for (const input of draft.modules[reading.module.uuid]?.caseListConfig
			?.searchInputs ?? [])
			if (input.kind === "simple" && native.has(input.uuid))
				input.matching = "project-space";
	});
}

/**
 * A menu whose search a finding keeps from the settle places none of its rows: each row's value
 * stands under that finding, the first at the search or at its menu, so the close names no row
 * the reading never reached as unrecognized beside the finding that kept it out. Where no finding
 * stands there and a Search field's choices come from a lookup table the reading was not told of
 * (`prompts.ts::PromptReading.unreadTable`), each row waits on project data's read of that table,
 * as the field does, and is handed to it.
 */
function coverUnsettledRows(ctx: ReadContext, reading: SearchReading): void {
	const search = searchPlace(reading.module);
	if (search.kind !== "search") return;
	const menu = whereText({
		kind: "menu",
		menu: search.menu,
		name: search.name,
	});
	const findings = ctx.accounting.findings();
	const finding =
		findings.find((one) => whereText(one.place) === whereText(search)) ??
		findings.find((one) => whereText(one.place) === menu);
	if (finding === undefined) {
		const table = reading.prompts.find(
			(prompt) => prompt.unreadTable !== undefined,
		)?.unreadTable;
		if (table !== undefined)
			for (const row of reading.rows)
				ctx.accounting.handOffAt(
					{ json: row.cursor, key: "defaultValue" },
					"lookup-table-read",
					table,
				);
		return;
	}
	for (const row of reading.rows)
		ctx.accounting.cover({ json: row.cursor, key: "defaultValue" }, finding);
}

/**
 * After the binding: each searching menu's rows placed, its fields' arms decided, and its whole
 * search accepted by the projection.
 */
export function settleSearches(ctx: ReadContext, app: DraftApp): void {
	const differingRows = new Set<Uuid>();
	let settled: SearchReading[];
	try {
		settled = settleSearchChecks(ctx, app, differingRows);
	} finally {
		// A check's refusal no settle reached stands as the expression stage made it.
		settleDeferredRefusals(ctx);
	}
	const guardRewrites = new Set<string>();
	if (settled.length > 0) {
		chargeWork("visit", ctx.facts.rewrites.length);
		for (const row of ctx.facts.rewrites)
			if (row.id === "search-value-guards" && row.pointer !== undefined)
				guardRewrites.add(row.pointer);
	}
	for (const { module, cursor, prompts } of settled) {
		// A rejected prefix can bind as part of the complete check. Wait for
		// that verdict before letting a finding explain a mismatch in the
		// request rows, which the settings comparison does not examine.
		const place = searchPlace(module);
		if (differingRows.has(module.uuid) && !ctx.accounting.hasFindingAt(place))
			ctx.accounting.circumstance("unrecognized", place, {
				name: "schema:DefaultCaseSearchProperty.defaultValue",
			});
		settleSearchSettings(ctx, module, cursor, prompts, guardRewrites);
	}
}

/**
 * Each held Search button condition, over the document its menus settled: one that reads an
 * instance the menu's case list does not load is refused, since HQ's build declares no instance
 * for what only the Search action's `relevant` reads and the list then stops on the device
 * (`suite/case-search/buttonCondition.ts::searchButtonUndeclaredInstances`, the gate's
 * `CASE_SEARCH_BUTTON_DISPLAY_CONDITION_NOT_ON_THE_LIST`). It runs after the menus settle, since
 * a menu's parent selection is among what the list loads.
 */
export function settleSearchButtonConditions(
	ctx: ReadContext,
	app: DraftApp,
): void {
	const doc = ctx.doc;
	const readings = READINGS.get(ctx);
	if (doc === undefined || readings === undefined) return;
	for (const module of app.modules) {
		const reading = readings.get(module.uuid);
		if (reading === undefined || !reading.whole) continue;
		let undeclared: readonly string[];
		try {
			undeclared = searchButtonUndeclaredInstances(doc, module.uuid);
		} catch (error) {
			rethrowWorkStop(error);
			continue;
		}
		if (undeclared.length === 0) continue;
		ctx.accounting.findingAt(
			SETTING_CLAIMS.buttonNotOnTheList,
			searchPlace(module),
			`${reading.cursor.pointer}/search_button_display_condition`,
			{ name: "search_button_display_condition" },
		);
	}
}

type VisibleInput = Exclude<Draft<SearchInputDef>, { kind: "hidden" }>;
interface CheckField {
	readonly module: DraftModule;
	readonly prompt: PromptReading;
}
interface CheckRule extends CheckField {
	readonly registration: PendingExpression;
}

/** Each field owns one check. Walk each affected menu's inputs once per
 * pass, including when a provisional refusal removed many validations. */
function editChecks<T extends CheckField>(
	doc: BlueprintDoc,
	fields: readonly T[],
	edit: (field: VisibleInput, check: T) => void,
): BlueprintDoc {
	if (!fields.length) return doc;
	const menus = Map.groupBy(fields, ({ module }) => module.uuid);
	return withCandidate(doc, (draft) => {
		for (const [uuid, checks] of menus) {
			const inputs = draft.modules[uuid]?.caseListConfig?.searchInputs ?? [];
			chargeWork("visit", inputs.length + checks.length);
			const byUuid = new Map(checks.map((check) => [check.prompt.uuid, check]));
			for (const field of inputs) {
				const check = byUuid.get(field.uuid);
				if (check && field.kind !== "hidden") edit(field, check);
			}
		}
	});
}

interface ReadCheck {
	readonly registration: PendingExpression;
	readonly expression: ExpressionReading["bound"][number];
	readonly claims: ExpressionReading["claims"];
	readonly circumstances: ExpressionReading["circumstances"];
	readonly rewrites: ExpressionReading["rewrites"];
	readonly level: ReturnType<ExpressionReading["levels"]["get"]>;
}

/** A check reads answers, never another field's validation. Bind the
 * independent rules together against one catalog. A rejected trial must
 * leave a previously absent validation absent. A diagnostic pass over a
 * rejected message reads the original slots and commits no changes. */
function readChecks(
	ctx: ReadContext,
	doc: BlueprintDoc,
	checks: readonly CheckRule[],
	diagnostic = false,
) {
	const readings = new Map<PendingExpression, ReadCheck>();
	if (checks.length === 0) return { doc, readings };
	const opened: CheckRule[] = [];
	const trial = diagnostic
		? doc
		: editChecks(doc, checks, (field, check) => {
				if (field.validation) return;
				field.validation = { rule: pendingPlaceholder("condition") };
				opened.push(check);
			});
	const result = readExpressions(
		trial,
		checks.map(({ registration }) => registration),
		expressionEnvOf(ctx),
	);
	const claims = Map.groupBy(result.claims, (row) => row.source);
	const circumstances = Map.groupBy(result.circumstances, (row) => row.source);
	const rewrites = Map.groupBy(result.rewrites, (row) => row.source);
	chargeWork(
		"visit",
		checks.length +
			result.claims.length +
			result.circumstances.length +
			result.rewrites.length,
	);
	let accepted = false;
	for (const [index, { registration }] of checks.entries()) {
		const expression = result.bound[index];
		if (expression !== undefined) accepted = true;
		readings.set(registration, {
			registration,
			expression,
			level: result.levels.get(index),
			claims: claims.get(index) ?? [],
			circumstances: circumstances.get(index) ?? [],
			rewrites: rewrites.get(index) ?? [],
		});
	}
	if (diagnostic || !accepted) return { doc, readings };
	const failed = opened.filter(
		(check) => readings.get(check.registration)?.expression === undefined,
	);
	return {
		doc: editChecks(result.doc, failed, (field) => {
			delete field.validation;
		}),
		readings,
	};
}

function recordCheck(
	ctx: ReadContext,
	index: number,
	check: ReadCheck,
	at: ClaimSite,
) {
	const { expression, registration, level } = check;
	// The batch source is local to this pass. The pending registry uses
	// the slot's original position across the entire app.
	const claims = check.claims.map((claim) => ({ ...claim, source: index }));
	for (const claim of claims) applyExpressionClaim(ctx, claim, at);
	for (const row of check.circumstances)
		applyExpressionCircumstance(ctx, { ...row, source: index }, at);
	if (expression === undefined) return;
	ctx.pending.replaceOutcome(index, {
		expression,
		claims,
		claim: claims.find((claim) => claim.key === registration.key),
		...(level === undefined ? {} : { level }),
	});
	for (const { source: _source, ...rewrite } of check.rewrites)
		recordExpressionRewrite(ctx, index, rewrite);
}

interface ToldCheck extends CheckRule {
	readonly told: NonNullable<PromptReading["toldGuard"]>;
	readonly prefixRefused: boolean;
	readonly messageAsTold: boolean;
	readonly keepMessage: boolean;
	readonly guardPositions?: number[];
}

type DropProvisionalCheck = (index: number, pointer: string) => void;

function settleSearchChecks(
	ctx: ReadContext,
	app: DraftApp,
	differingRows: Set<Uuid>,
): SearchReading[] {
	if (ctx.doc === undefined) return [];
	const readings = READINGS.get(ctx);
	if (readings === undefined) return [];
	ctx.doc = takeBackWriterTypedDeclarations(ctx, ctx.doc);
	const placed: SearchReading[] = [];
	for (const module of app.modules) {
		const reading = readings.get(module.uuid);
		if (reading === undefined) continue;
		if (!reading.whole || ctx.doc.modules[module.uuid] === undefined) {
			for (const prompt of reading.prompts) {
				if (prompt.validationRule !== undefined)
					settleDeferredRefusal(ctx, prompt.validationRule);
				toldGuardAsRead(ctx, prompt);
			}
			coverUnsettledRows(ctx, reading);
			continue;
		}
		if (!reading.usesProjectSearch) {
			const { rowsDiffer } = classifySearchRows(ctx, module, {
				rows: reading.rows,
				prompts: reading.prompts,
				formsReadSearch: reading.formsReadSearch,
				zeroInput: reading.zeroInput,
				markersOnly: reading.markersOnly,
			});
			if (rowsDiffer) differingRows.add(module.uuid);
			fieldsOverAnotherType(ctx, reading);
		}
		placed.push(reading);
	}
	// Both passes can rebind checks. Remove their provisional rewrites in
	// one pass, preserving replacements appended at the very same pointers.
	const original = ctx.facts.rewrites.length;
	const replaced = new Set<string>();
	const dropCheck: DropProvisionalCheck = (index, pointer) => {
		dropDeferredClaims(ctx, index);
		replaceDeferredRefusal(ctx, index);
		replaced.add(`${pointer}/test`);
	};
	const settled = settleToldChecks(ctx, placed, dropCheck);
	settleUntoldChecks(ctx, settled, dropCheck);
	if (original && replaced.size) {
		chargeWork("visit", ctx.facts.rewrites.length);
		ctx.facts.rewrites = ctx.facts.rewrites.filter((row, index) => {
			if (index >= original) return true;
			const { pointer } = row;
			return pointer === undefined || !replaced.has(pointer);
		});
	}
	return settled;
}

/** A told check read as its message tells: Nova's guard alone, or the field's rule before it. */
function toldGuardAsRead(ctx: ReadContext, prompt: PromptReading): void {
	if (prompt.toldGuard === undefined) return;
	prompt.toldGuard.recordText(true);
	if (prompt.validationRule === undefined)
		prompt.toldGuard.check.derived("test", PROMPT_CLAIMS.validationGuard);
	else {
		settleDeferredClaims(ctx, prompt.validationRule);
		settleDeferredRefusal(ctx, prompt.validationRule);
	}
}

/**
 * A check whose message names a guard's sentence (`prompts.ts::PromptReading.toldGuard`) is
 * Nova's guard, alone or after the field's rule, only where it is the guard Nova's publish joins
 * to that field (`settings.ts::projectedRuntimeGuards`): the stored test ends with that guard's
 * clauses and the sentence is that guard's, or the guard read alone holds part of its clauses,
 * which the first publish completes (`settings.ts::partOfGuard`). Nova guards no field of a project search, whose
 * answers HQ sends as they are, and no field of a menu's own Search whose answer the search's
 * query never quotes; a field it does guard may hold a check whose clauses or sentence are
 * another's. Wherever the message's word is not borne out, the guard's clauses and sentence are
 * the field's own, and CommCare runs the check whole: Web Apps refuses an answer it fails before
 * searching (`RemoteQuerySessionManager.validateUserAnswers`, the same on every search), and
 * Android submits even when the check fails. So the rule is read like an untold check
 * (`settleUntoldChecks`), held where Nova types it and refused for its own reason where not:
 * - on a field Nova doesn't guard, the whole test is the rule and the whole text its message;
 * - on a field Nova guards whose test holds none of the guard's clauses in place, the whole test
 *   is the rule, the message as told where the sentence is that guard's (the publish joins the
 *   guard to the rule and prints the stored text), else the whole text kept as the field's own
 *   (`keepMessage`), the guard joined at the first publish (`search-value-guards`);
 * - on a field Nova guards whose test holds the guard's clauses under another sentence, or in
 *   another place, the clauses before and around them are the rule, placed as stored, with the
 *   whole text kept as the field's own.
 * Where removing the guard leaves no valid condition, the whole check can still bind.
 * The writer skips guard clauses already in the rule and joins the wording independently.
 * Returns `readings` with each check read so holding its rule's registration where the rule is
 * held (`PromptReading.validationRule`, which a guard read alone had none of) and, where its
 * message is the whole text, that text, the one the settle compares the projection's with
 * (`PromptReading.validationText`).
 */
function settleToldChecks(
	ctx: ReadContext,
	readings: readonly SearchReading[],
	dropCheck: DropProvisionalCheck,
): SearchReading[] {
	const doc = ctx.doc;
	if (!doc) return readings.slice();
	const checks: ToldCheck[] = [];
	for (const reading of readings) {
		const told = reading.prompts.filter(
			(prompt) => prompt.toldGuard !== undefined,
		);
		const mod = doc.modules[reading.module.uuid];
		if (told.length === 0 || mod === undefined) continue;
		const guards = projectedRuntimeGuards(ctx, doc, mod, told);
		for (const prompt of told) {
			const own = prompt.toldGuard;
			if (own === undefined) continue;
			const index = prompt.validationRule;
			// A provisional prefix can be a numeric count. Only the
			// complete check decides whether it stands in a boolean test.
			const refused = index !== undefined && refusalDeferred(ctx, index);
			const pending =
				index === undefined || claimsDeferred(ctx, index) || refused;
			const stored = own.check.peek("test");
			const guard = guards.get(prompt.cursor.pointer);
			const ending =
				guard === undefined || typeof stored !== "string"
					? undefined
					: guardEnding(stored, guard.test);
			const named = guard?.message.key === own.key;
			const matchesSplit =
				ending !== undefined &&
				named &&
				ending.guardPositions === undefined &&
				ending.whole === (index === undefined);
			// The sentence splits off the last conjunct. The generated guard can
			// have several. A prefix that binds may still contain a generated
			// clause, which must disappear with the query that required it.
			const samePrefix =
				matchesSplit &&
				(index === undefined || ctx.pending.list()[index].text === ending.rule);
			if (
				!pending ||
				typeof stored !== "string" ||
				(samePrefix && !refused) ||
				// Part of the guard alone, whose first publish adds the rest (`search-value-guards`).
				(guard !== undefined &&
					named &&
					index === undefined &&
					partOfGuard(stored, guard.test))
			) {
				toldGuardAsRead(ctx, prompt);
				continue;
			}
			// The writer joins the sentence even when the author's complete
			// rule already contains the guard and it adds no more clauses.
			const messageAsTold =
				named && index !== undefined && (ending === undefined || matchesSplit);
			checks.push({
				module: reading.module,
				prompt,
				told: own,
				registration: { ...own.whole, text: ending?.rule ?? stored },
				prefixRefused: samePrefix && refused,
				messageAsTold,
				keepMessage: guard !== undefined && !messageAsTold,
				...(ending?.rule !== undefined &&
					ending.guardPositions !== undefined && {
						guardPositions: ending.guardPositions,
					}),
			});
		}
	}
	if (!checks.length) return readings.slice();
	const first = readChecks(
		ctx,
		doc,
		checks.filter((check) => !check.prefixRefused),
	);
	// A count is numeric alone but valid in a conjunction. Preserve the
	// full check when the writer reproduces it without adding a second guard.
	const retry = checks.flatMap((check) =>
		first.readings.get(check.registration)?.expression === undefined &&
		check.registration.text !== check.told.whole.text
			? [{ ...check, registration: check.told.whole }]
			: [],
	);
	const whole = readChecks(ctx, first.doc, retry);
	const settled = new Map<PromptReading, PromptReading>();
	const edits: (CheckField & { validation: VisibleInput["validation"] })[] = [];
	for (const check of checks) {
		const { module, prompt, told, messageAsTold } = check;
		const full = whole.readings.get(told.whole);
		const useWhole = full?.expression !== undefined;
		const result = useWhole ? full : first.readings.get(check.registration);
		if (!result) {
			toldGuardAsRead(ctx, prompt);
			continue;
		}
		const at = { json: told.check, key: "test" };
		told.recordText(messageAsTold);
		const previous = prompt.validationRule;
		if (previous !== undefined) dropCheck(previous, told.check.pointer);
		const index = previous ?? ctx.pending.register(result.registration, at);
		recordCheck(ctx, index, result, at);
		if (result.expression !== undefined) {
			const asRead = prompt.input;
			const message = messageAsTold
				? asRead.kind === "hidden"
					? undefined
					: asRead.validation?.message
				: sourceText(ctx, told.texts);
			edits.push({
				module,
				prompt,
				validation: {
					rule: result.expression as never,
					...(message !== undefined &&
						message !== "" && {
							message,
							...(check.keepMessage && { keepMessage: true as const }),
						}),
					...(!useWhole &&
						check.guardPositions !== undefined && {
							guardPositions: check.guardPositions,
						}),
				},
			});
			if (!messageAsTold && message !== "")
				ctx.translations.set(
					makeTranslationUnitId(
						"search-input",
						prompt.uuid,
						"validation-message",
					),
					"text",
					translatedTexts(ctx, told.texts),
				);
			if (previous === undefined)
				ctx.searchChecks.push({
					moduleUuid: module.uuid,
					inputUuid: prompt.uuid,
					check: told.check,
					place: searchPlace(module),
				});
		}
		settled.set(prompt, {
			...prompt,
			...(result.expression !== undefined && { validationRule: index }),
			...(!messageAsTold && { validationText: told.texts }),
		});
	}
	ctx.doc = editChecks(whole.doc, edits, (field, edit) => {
		field.validation = edit.validation;
	});
	return readings.map((reading) => ({
		...reading,
		prompts: reading.prompts.map((prompt) => settled.get(prompt) ?? prompt),
	}));
}

/** Match a customized guard by its actual generated test after all search rows are placed.
 * A guard carried alone supplies its text in every language. Where only joins were printed,
 * all occurrences of the same guard must agree on a split that leaves every authored rule
 * its own message. The full-menu projection checks the recovered rule and wording. */
function settleUntoldChecks(
	ctx: ReadContext,
	readings: readonly SearchReading[],
	dropCheck: DropProvisionalCheck,
): void {
	const doc = ctx.doc;
	if (!doc) return;
	const fields = readings.flatMap((reading) => {
		const mod = doc.modules[reading.module.uuid];
		const asked = reading.prompts.filter(
			(prompt) =>
				prompt.validationRule !== undefined &&
				(refusalDeferred(ctx, prompt.validationRule) ||
					claimsDeferred(ctx, prompt.validationRule)),
		);
		if (!mod || !asked.length) return [];
		const endings = runtimeGuardEndings(ctx, doc, mod, asked);
		return asked.flatMap((prompt) => {
			const index = prompt.validationRule;
			if (index === undefined) return [];
			const ending = endings.get(prompt);
			if (!ending || !prompt.validationText) {
				settleDeferredRefusal(ctx, index);
				settleDeferredClaims(ctx, index);
				return [];
			}
			return [
				{
					prompt,
					index,
					ending,
					texts: prompt.validationText,
					module: reading.module,
				},
			];
		});
	});
	const groups = Map.groupBy(fields, (field) => field.ending.message.key);
	const codes = appCodes(ctx);
	const source = sourceCode(ctx);
	if (!source) return;
	const trials: CheckRule[] = [];
	const diagnostics: CheckRule[] = [];
	const decisions: (CheckField & {
		index: number;
		point: Extract<ClaimSite, { json: JsonCursor }>;
		ending: (typeof fields)[number]["ending"];
		registration: PendingExpression | undefined;
		kept: boolean;
		keepOwnMessage: boolean;
		usesNativeMessage: boolean;
		fieldMessages: Readonly<Record<string, string>>;
	})[] = [];
	for (const [key, group] of groups) {
		const sentence = group[0].ending.message.message;
		const knownJoin = group.some(({ ending, texts }) =>
			ending.whole
				? !!texts[source]
				: texts[source]?.endsWith(` ${sentence}`) === true,
		);
		const texts = recordFromEntries(
			codes.flatMap((code) => {
				const alone = group.find(
					(field) => field.ending.whole && field.texts[code],
				)?.texts[code];
				const joined = group.flatMap((field) =>
					!field.ending.whole && field.texts[code] ? [field.texts[code]] : [],
				);
				if (alone === undefined && joined.length === 0) return [];
				const text = readGuardText(sentence, alone, joined);
				return text ? [[code, text] as const] : [];
			}),
		);
		if (knownJoin && Object.keys(texts).length > 0)
			ctx.translations.set(
				makeTranslationUnitId("system", "search-validation", key),
				"text",
				translatedTexts(ctx, texts, true),
			);
		for (const { prompt, index, ending, module, texts: stored } of group) {
			const point = ctx.pending.site(index).at;
			if (!("json" in point)) continue;
			const rule = ending.rule;
			const ownMessages = recordFromEntries(
				codes.flatMap((code) => {
					const suffix = ` ${texts[code]}`;
					const whole = stored[code] ?? "";
					return whole.endsWith(suffix)
						? [[code, whole.slice(0, -suffix.length)] as const]
						: [];
				}),
			);
			const usesNativeMessage =
				(ending.whole || rule !== undefined) &&
				codes.every((code) => (stored[code] ?? "") === "");
			const joined =
				knownJoin && codes.every((code) => ownMessages[code]?.trim());
			const keepOwnMessage =
				rule !== undefined &&
				!joined &&
				codes.every((code) => stored[code]?.trim());
			const fieldMessages = keepOwnMessage ? stored : ownMessages;
			const kept =
				usesNativeMessage ||
				(ending.whole
					? codes.every(
							(code) => stored[code] !== "" && stored[code] === texts[code],
						)
					: rule !== undefined && (joined || keepOwnMessage));
			let registration: PendingExpression | undefined;
			if (rule) {
				const { deferRefusal: _defer, ...own } = ctx.pending.list()[index];
				registration = { ...own, text: rule };
				(kept ? trials : diagnostics).push({ module, prompt, registration });
			}
			decisions.push({
				module,
				prompt,
				registration,
				index,
				point,
				ending,
				kept,
				usesNativeMessage,
				keepOwnMessage,
				fieldMessages,
			});
		}
	}
	const read = readChecks(ctx, doc, trials);
	// If the wording cannot be held, keep the rule's independent findings
	// as well. Its declarations and any tree it binds are diagnostic only.
	const rejected = readChecks(ctx, doc, diagnostics, true);
	const edits: (CheckField & { apply: (input: VisibleInput) => void })[] = [];
	for (const {
		prompt,
		module,
		registration,
		index,
		point,
		ending,
		kept,
		usesNativeMessage,
		keepOwnMessage,
		fieldMessages,
	} of decisions) {
		if (!kept) {
			const place = searchPlace(module);
			const detail = { name: "schema:Assertion.text" };
			ctx.accounting.circumstance("unrecognized", place, detail);
			settleDeferredRefusal(
				ctx,
				index,
				circumstanceFinding("unrecognized", place, detail),
			);
			const failure = registration && rejected.readings.get(registration);
			if (failure && failure.expression === undefined)
				recordCheck(ctx, index, failure, point);
			continue;
		}

		let positions = ending.guardPositions;
		if (registration) {
			const result = read.readings.get(registration);
			if (!result) throw new Error("Missing Search rule reading.");
			if (result.expression === undefined) {
				if (!claimsDeferred(ctx, index)) {
					settleDeferredRefusal(ctx, index);
					continue;
				}
				// The full rule already bound. Its own clauses place the guard.
				settleDeferredClaims(ctx, index);
				positions = undefined;
			} else {
				dropCheck(index, point.json.pointer);
				recordCheck(ctx, index, result, point);
			}
		}
		if (ending.whole) dropCheck(index, point.json.pointer);
		edits.push({
			module,
			prompt,
			apply(input) {
				if (ending.whole && !usesNativeMessage) delete input.validation;
				else if (input.validation) {
					if (positions !== undefined)
						input.validation.guardPositions = positions;
					if (usesNativeMessage) {
						if (ending.whole)
							input.validation.rule = pendingPlaceholder("condition");
						delete input.validation.message;
					} else {
						input.validation.message = fieldMessages[source];
						if (keepOwnMessage) input.validation.keepMessage = true;
					}
				}
			},
		});
		if (!ending.whole && !usesNativeMessage)
			ctx.translations.set(
				makeTranslationUnitId(
					"search-input",
					prompt.uuid,
					"validation-message",
				),
				"text",
				translatedTexts(ctx, fieldMessages),
			);
		if (ending.whole)
			point.json.derived(point.key, PROMPT_CLAIMS.validationGuard);
	}
	ctx.doc = editChecks(read.doc, edits, (field, edit) => edit.apply(field));
}
