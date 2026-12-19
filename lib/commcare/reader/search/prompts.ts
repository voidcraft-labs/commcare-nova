/**
 * A search's prompts read into its Search fields: each entry of
 * `search_config.properties`, in order, one `searchInputs` entry, its keys
 * claimed by their rows and its expressions registered. Which arm a visible
 * field takes is decided with the rows of `_xpath_query` (`rows.ts`), so
 * this pass writes each field at a proposal that keeps the document whole:
 * simple over its name without `exclude`, advanced with a condition to come
 * with it.
 */

import type {
	BlueprintDoc,
	LookupTableId,
	SearchInputDef,
	SearchInputGroup,
	Uuid,
} from "@/lib/domain";
import { isAdvancedCaseIndexIdentifier } from "@/lib/domain/caseOperationIdentifiers";
import { authoredCasePropertyNameSchema } from "@/lib/domain/casePropertyName";
import {
	isSearchChoiceSlot,
	type RelationPath,
} from "@/lib/domain/expression/types";
import {
	type LanguageTag,
	makeTranslationUnitId,
	type TranslationUnitId,
} from "@/lib/domain/localization";
import { sameLookupRead } from "@/lib/domain/lookupRead";
import {
	DEFAULT_SEARCH_MODE_KIND,
	isParentPathSearchProperty,
	isSearchAddressClearComponent,
	isSearchAddressFieldName,
	isSearchAddressPickerSelectable,
	normalizeSharedSearchHeadingKeys,
	type OrdinarySearchInputOptions,
	SAVED_ADDRESS_WORKER_FIELDS,
	type SavedSearchAddressDefault,
	SEARCH_ADDRESS_PARTS,
	SEARCH_GROUP_MEMBERSHIP_KEY_PATTERN,
	SEARCH_INPUT_NAME_PATTERN,
	SEARCH_INPUT_REQUIRED_DEFAULT_MESSAGE,
	SEARCH_LABEL_KEY_PATTERN,
	type SearchAddressReceiver,
	sameSearchAddressEvent,
	savedAddressStartingExpression,
	savedSearchAddressDefaultSchema,
	searchAddressEventType,
	searchAddressPartsReachInheritedValue,
	searchAddressReceiverSchema,
	searchAddressSubscriptionHasWorkerSetup,
	searchAddressSubscriptionKeepsNamespace,
	searchAddressSubscriptionTopics,
	UNMATCHED_ADDRESS_TOPIC_PATTERN,
} from "@/lib/domain/modules";
import {
	NO_ENTRIES,
	ownRecordValue,
	recordFromEntries,
} from "@/lib/domain/records";
import type { SearchRuntimeValidationMessage } from "@/lib/domain/searchRuntimeValidationMessages";
import {
	searchInputGroupHintUnitId,
	searchInputGroupLabelUnitId,
	type TranslationUnitRole,
} from "@/lib/domain/translationUnits";
import {
	circumstanceFinding,
	type Finding,
	type HqPlace,
} from "@/lib/publish/hqFindings";
import { isProjectSearchParameter } from "../../hq/projectSearch";
import {
	intersectObservedSuiteSources,
	suiteSearchScope,
} from "../../hq/suiteDetailSources";
import { pythonStrip } from "../../localeFile";
import {
	bindLookupRead,
	lookupReadNames,
	lookupReadPath,
} from "../../lookup/readPath";
import { isSearchChoiceFixture } from "../../queriedChoices";
import {
	isBuiltInSearchSetting,
	isLiteralRelatedDateRangeKey,
	isNativeLiteralSearchProperty,
	isNativeRelatedSearchParameter,
	searchKeyCountsRelatedRecords,
	searchKeyJoinsConditions,
} from "../../suite/case-search/nativeFilters";
import {
	DEFAULT_FILTER_REQUEST_KEY,
	isReservedSearchInputName,
} from "../../suite/case-search/reservedInputNames";
import { savedAddressDefaultWire } from "../../suite/case-search/savedAddressDefault";
import { restoredCaseNameSearchNodeset } from "../../suite/case-search/searchPrompts";
import { xmlTextIssue } from "../../xmlText";
import { type FormSyntax, literalInstanceId } from "../../xpath/formSyntax";
import { scannedInstances } from "../../xpath/instanceSources";
import { serializeWire } from "../../xpath/wire/serialize";
import { applicationReading } from "../appShell";
import { withCandidate } from "../candidate";
import {
	appCodes,
	type HeldTexts,
	heldTextsIn,
	languageMap,
	shownTexts,
	sourceCode,
	sourceText,
	translatedTexts,
	unheldTextsIn,
} from "../caseList/columns";
import { sameState } from "../caseList/details";
import {
	type Claim,
	defineClaims,
	derived,
	drop,
	refuse,
	take,
} from "../claims";
import type { DraftModule, ReadContext } from "../context";
import { instanceIdsIn } from "../expressions/surfaceUses";
import {
	holdText,
	recordTextRewrite,
	type UnheldText,
	unheldRefusal,
} from "../heldText";
import { interpolateHqXPath } from "../hqInterpolation";
import { externalKey, externalKeyText } from "../identity";
import { isJsonObject, type JsonCursor, sameJson } from "../jsonCursor";
import { manifestFindingOf } from "../languages";
import { lookupNameRefusal, undiscoveredLookupName } from "../lookupNames";
import {
	type PendingExpression,
	pendingPlaceholder,
} from "../pendingExpressions";
import { sourceFactories } from "../sourceFactories";
import { sameXPathText } from "../syntaxCompare";
import { readFormSyntax, readStoredNameSyntax } from "../syntaxRead";
import { readGuardText } from "./guardSplit";
import { itemsetSource, itemsetTableTag } from "./itemsetSource";
import { requiredCaseChildAsBlank } from "./requiredCaseChild";
import { BLANK_IS_ABSENT, spelledAsShown } from "./settings";
import { storedPrompts, withoutRuntimeGuard } from "./systemSentences";
import { searchPlace } from "./workflow";

const S = "case-search/";

/** The entry a required or validation test with no message in any language is read under. */
const NO_MESSAGE = `${S}a-required-or-validation-test-with-no-message-in-any-language`;

function restoredCaseNameClaims(status: "open" | "closed") {
	const entry = `${S}itemset-reads-${status}-record-names-with-an-editor-table`;
	return defineClaims(`search.prompts.${status}CaseNames`, {
		nodeset: take(entry, "schema:Itemset.nodeset"),
		label: take(entry, "schema:Itemset.label"),
		value: take(entry, "schema:Itemset.value"),
		sort: take(entry, "schema:Itemset.sort"),
		input: take(entry, "schema:CaseSearchProperty.input_"),
		itemset: take(entry, "schema:CaseSearchProperty.itemset"),
		table: take(entry, "schema:Itemset.instance_id"),
	});
}

const RESTORED_CASE_NAME_CLAIMS = {
	open: restoredCaseNameClaims("open"),
	closed: restoredCaseNameClaims("closed"),
};

export const PROMPT_CLAIMS = defineClaims("search.prompts", {
	order: take(`${S}prompt-order`, "schema:CaseSearch.properties"),
	name: take(
		`${S}name-prompt-key-case-property`,
		"schema:CaseSearchProperty.name",
	),
	parentName: take(
		`${S}prompt-key-matching-a-direct-parent-property`,
		"schema:CaseSearchProperty.name",
	),
	parentDateName: take(
		`${S}prompt-key-matching-a-direct-parent-date`,
		"schema:CaseSearchProperty.name",
	),
	nestedParentDateName: take(
		`${S}prompt-key-matching-two-parent-links-for-a-date`,
		"schema:CaseSearchProperty.name",
	),
	thirdParentDateName: take(
		`${S}prompt-key-matching-three-parent-links-for-a-date`,
		"schema:CaseSearchProperty.name",
	),
	fifthParentDateName: take(
		`${S}prompt-key-matching-five-parent-links-for-a-date`,
		"schema:CaseSearchProperty.name",
	),
	fourthParentDateName: take(
		`${S}prompt-key-matching-four-parent-links-for-a-date`,
		"schema:CaseSearchProperty.name",
	),
	nestedParentName: take(
		`${S}prompt-key-matching-two-parent-links`,
		"schema:CaseSearchProperty.name",
	),
	thirdParentName: take(
		`${S}prompt-key-matching-three-parent-links`,
		"schema:CaseSearchProperty.name",
	),
	nameOutside: refuse(
		`${S}prompt-key-outside-nova-s-name-grammar`,
		"schema:CaseSearchProperty.name",
	),
	relatedNameUnread: refuse(
		`${S}related-prompt-key-hq-s-search-cannot-read`,
		"schema:CaseSearchProperty.name",
	),
	relatedNameConditions: refuse(
		`${S}related-prompt-key-hq-reads-as-several-conditions`,
		"schema:CaseSearchProperty.name",
	),
	relatedNameCount: refuse(
		`${S}related-prompt-key-hq-reads-as-a-count-of-related-records`,
		"schema:CaseSearchProperty.name",
	),
	nameContainsApostrophe: refuse(
		`${S}prompt-key-containing-an-apostrophe`,
		"schema:CaseSearchProperty.name",
	),
	relatedDateRange: take(
		`${S}date-range-matching-a-related-case-property`,
		"schema:CaseSearchProperty.name",
	),
	nameReserved: refuse(
		`${S}a-prompt-that-reaches-hq-as-its-own-key-named-as-a-config-keys`,
		"schema:CaseSearchProperty.name",
	),
	nameShared: refuse(
		`${S}a-default-filter-and-a-search-property-sharing-one-name`,
		"schema:CaseSearchProperty.name",
	),
	nameAttribute: take(
		`${S}prompt-named-for-a-case-attribute-hq-matches-itself`,
		"schema:CaseSearchProperty.name",
	),
	ownerKey: take(`${S}a-search-key-named-owner-id`, "csql-key:owner_id"),
	label: take(`${S}label-lang`, "schema:CaseSearchProperty.label"),
	hint: take(`${S}hint-lang`, "schema:CaseSearchProperty.hint"),
	/** A hint on a hidden prompt, which no runtime shows (`readPrompt`). */
	hiddenHint: drop(
		`${S}hint-on-a-hidden-prompt`,
		"schema:CaseSearchProperty.hint",
	),
	barcode: take(
		`${S}appearance-barcode-scan`,
		"schema:CaseSearchProperty.appearance",
	),
	addressPicker: take(
		`${S}address-picker-on-a-search-screen`,
		"schema:CaseSearchProperty.appearance",
	),
	addressStoredDefault: take(
		`${S}address-picker-with-a-saved-text-default`,
		"schema:CaseSearchProperty.default_value",
	),
	address: refuse(
		`${S}appearance-address-geocoder-broadcast-emitted-input-address`,
		"schema:CaseSearchProperty.appearance",
	),
	addressLeadingDigit: refuse(
		`${S}address-picker-name-begins-with-a-digit`,
		"schema:CaseSearchProperty.appearance",
	),
	addressRequired: refuse(
		`${S}appearance-address-with-required-or-validations`,
		"schema:CaseSearchProperty.appearance",
	),
	/** An address field whose name, beyond a leading digit, is no plain CSS identifier: Web Apps
	 *  finds the picker's place by `#<name>_mapbox` and cannot attach it (`readPrompt`). */
	addressNameOutsideSelector: refuse(
		`${S}address-picker-name-web-apps-cannot-select`,
		"schema:CaseSearchProperty.appearance",
	),
	/** `appearance: address` beside any other `input_`, which HQ's build writes over it
	 *  (`readPrompt`). */
	addressUnderInput: drop(
		`${S}appearance-address-beside-an-input-hq-s-build-writes-over-it`,
		"schema:CaseSearchProperty.appearance",
	),
	appearanceOther: drop(
		`${S}appearance-any-other-value`,
		"schema:CaseSearchProperty.appearance",
	),
	/** `appearance: barcode_scan` beside an input type, which no runtime reads (`readPrompt`). */
	barcodeUnderInput: drop(
		`${S}appearance-barcode-scan-beside-an-input-type`,
		"schema:CaseSearchProperty.appearance",
	),
	date: take(`${S}input-date`, "schema:CaseSearchProperty.input_"),
	dateBare: take(
		`${S}date-prompt-matched-by-hq-s-own-rule`,
		"schema:CaseSearchProperty.input_",
	),
	dateRange: take(`${S}input-daterange`, "schema:CaseSearchProperty.input_"),
	select1: take(
		`${S}input-select1-lookup-itemset`,
		"schema:CaseSearchProperty.input_",
	),
	select: take(
		`${S}input-select-multi-lookup-itemset`,
		"schema:CaseSearchProperty.input_",
	),
	itemset: take(
		`${S}input-select1-lookup-itemset`,
		"schema:CaseSearchProperty.itemset",
	),
	itemsetMulti: take(
		`${S}input-select-multi-lookup-itemset`,
		"schema:CaseSearchProperty.itemset",
	),
	itemsetCheckbox: take(
		`${S}input-checkbox-itemset`,
		"schema:CaseSearchProperty.itemset",
	),
	reports: refuse(
		`${S}input-select1-select-commcare-reports-itemset-mobile-ucr`,
		"schema:CaseSearchProperty.input_",
	),
	checkbox: take(
		`${S}input-checkbox-itemset`,
		"schema:CaseSearchProperty.input_",
	),
	itemsetInstance: take(
		`${S}itemset-instance-id-item-list-tag-nodeset-label-value-over`,
		"schema:Itemset.instance_id",
	),
	itemsetNodeset: take(
		`${S}itemset-instance-id-item-list-tag-nodeset-label-value-over`,
		"schema:Itemset.nodeset",
	),
	itemsetLabel: take(
		`${S}itemset-instance-id-item-list-tag-nodeset-label-value-over`,
		"schema:Itemset.label",
	),
	itemsetValue: take(
		`${S}itemset-instance-id-item-list-tag-nodeset-label-value-over`,
		"schema:Itemset.value",
	),
	itemsetSort: take(
		`${S}itemset-sort-over-a-lookup-field`,
		"schema:Itemset.sort",
	),
	queriedTable: take(
		`${S}queried-search-choice-rows`,
		"schema:Itemset.instance_id",
	),
	itemsetScheme: refuse(
		`${S}itemset-scheme-other-than-item-list-commcare-reports`,
		"schema:Itemset.instance_id",
	),
	/** An editor table recovered from the rows path. HQ writes the path alone
	 *  into the suite and discovers the runtime instances from it. */
	itemsetInstanceElsewhere: drop(
		`${S}itemset-without-the-item-list-its-instance-id-names`,
		"schema:Itemset.instance_id",
	),
	itemsetParentPathNodeset: refuse(
		`${S}choice-binding-climbs-to-a-parent`,
		"schema:Itemset.nodeset",
	),
	itemsetParentPathLabel: refuse(
		`${S}choice-binding-climbs-to-a-parent`,
		"schema:Itemset.label",
	),
	itemsetParentPathValue: refuse(
		`${S}choice-binding-climbs-to-a-parent`,
		"schema:Itemset.value",
	),
	itemsetParentPathSort: refuse(
		`${S}choice-binding-climbs-to-a-parent`,
		"schema:Itemset.sort",
	),
	itemsetUnknownAnswersNodeset: refuse(
		`${S}choice-reads-an-unavailable-search-answer-instance`,
		"schema:Itemset.nodeset",
	),
	itemsetUnknownAnswersLabel: refuse(
		`${S}choice-reads-an-unavailable-search-answer-instance`,
		"schema:Itemset.label",
	),
	itemsetUnknownAnswersValue: refuse(
		`${S}choice-reads-an-unavailable-search-answer-instance`,
		"schema:Itemset.value",
	),
	itemsetUnknownAnswersSort: refuse(
		`${S}choice-reads-an-unavailable-search-answer-instance`,
		"schema:Itemset.sort",
	),
	/** A queried choice list whose label is a translation key, claimed beside the label's
	 *  expression once the expression stage has claimed it
	 *  (`assemble.ts::claimSearchTranslationLabels`). */
	itemsetTranslationLabel: take(
		`${S}search-choice-translation-key-label`,
		"schema:Itemset.label",
	),
	itemsetTranslationEndsEarly: refuse(
		`${S}choice-translation-key-label-closes-early`,
		"schema:Itemset.label",
	),
	itemsetWildcardRoot: refuse(
		`${S}choice-binding-does-not-name-the-lookup-root`,
		"schema:Itemset.nodeset",
	),
	itemsetMissingLookupColumn: refuse(
		`${S}choice-nodes-from-a-missing-lookup-column`,
		"schema:Itemset.nodeset",
	),
	caseItemsetMissingEditorSource: refuse(
		`${S}case-itemset-without-an-editor-source`,
		"schema:Itemset.nodeset",
	),
	itemsetMissingEditorBinding: refuse(
		`${S}itemset-nodeset-other-than-a-table-s-item-list`,
		"schema:Itemset.nodeset",
	),
	/** A label, value or sort ref naming a column the told table lacks: a read of what is not
	 *  there, which a device reads blank for every choice. */
	itemsetColumn: refuse(
		"expressions-and-data/an-expression-core-cannot-evaluate-as-its-author-meant",
		null,
	),
	/** No `input_`, HQ's own default (`CaseSearchProperty.input_` is `None`, which its source read
	 *  leaves out): a plain text field. */
	text: take(`${S}text-prompt-no-input`, "schema:CaseSearchProperty.input_"),
	inputUnnamed: refuse(
		`${S}input-no-runtime-names`,
		"schema:CaseSearchProperty.input_",
	),
	addressDuplicateInput: take(
		`${S}address-picker-redundant-input`,
		"schema:CaseSearchProperty.input_",
	),
	legacyAddressPicker: take(
		`${S}legacy-address-input-kept-as-address-appearance`,
		"schema:CaseSearchProperty.input_",
	),
	inputAddress: refuse(
		`${S}legacy-address-input-without-address-appearance`,
		"schema:CaseSearchProperty.input_",
	),
	itemsetRichLabel: take(
		`${S}itemset-refs-to-item-attributes-attr-or-property-qualified`,
		"schema:Itemset.label",
	),
	itemsetRichValue: take(
		`${S}itemset-refs-to-item-attributes-attr-or-property-qualified`,
		"schema:Itemset.value",
	),
	itemsetRichSort: take(
		`${S}itemset-refs-to-item-attributes-attr-or-property-qualified`,
		"schema:Itemset.sort",
	),
	required: take(
		`${S}required-test-text`,
		"schema:CaseSearchProperty.required",
	),
	requiredText: take(`${S}required-test-text`, "schema:Assertion.text"),
	requiredAlways: take(`${S}required-test-text`, "schema:Assertion.test"),
	validation: take(
		`${S}validations-0-test-text`,
		"schema:CaseSearchProperty.validations",
	),
	validationText: take(`${S}validations-0-test-text`, "schema:Assertion.text"),
	validationGuard: derived(
		`${S}validations-0-test-text`,
		"schema:Assertion.test",
	),
	validationsLater: refuse(
		`${S}validations-1`,
		"schema:CaseSearchProperty.validations",
	),
	hiddenValue: take(
		`${S}hidden-exclude-with-a-default-value-on-a-prompt-with-no-itemset`,
		"schema:CaseSearchProperty.hidden",
	),
	hiddenExclude: take(
		`${S}hidden-exclude-with-a-default-value-on-a-prompt-with-no-itemset`,
		"schema:CaseSearchProperty.exclude",
	),
	hiddenNoDefault: take(
		`${S}hidden-exclude-without-a-default-value-on-a-prompt-with-no`,
		"schema:CaseSearchProperty.hidden",
	),
	hiddenNoDefaultExclude: take(
		`${S}hidden-exclude-without-a-default-value-on-a-prompt-with-no`,
		"schema:CaseSearchProperty.exclude",
	),
	hiddenNoExclude: take(
		`${S}hidden-without-exclude-on-a-prompt-with-no-itemset-input-type-or`,
		"schema:CaseSearchProperty.hidden",
	),
	hiddenWidget: take(
		`${S}hidden-on-a-prompt-that-carries-an-itemset-input-type-or`,
		"schema:CaseSearchProperty.hidden",
	),
	hiddenChecked: refuse(
		`${S}hidden-together-with-required-or-validations`,
		"schema:CaseSearchProperty.hidden",
	),
	exclude: take(`${S}exclude`, "schema:CaseSearchProperty.exclude"),
	allowBlank: take(
		`${S}allow-blank-value`,
		"schema:CaseSearchProperty.allow_blank_value",
	),
	/** Web Apps hides this saved checkbox with its prompt. */
	allowBlankHidden: take(
		`${S}allow-blank-value-on-a-hidden-prompt`,
		"schema:CaseSearchProperty.allow_blank_value",
	),
	/** `allow_blank_value` on a prompt named `owner_id` without `exclude` that sends its blank: a
	 *  shown one, or a hidden one with choices an address picker's box ticks. HQ refuses the blank
	 *  sent beside an owner (`readPrompt`). */
	allowBlankOwner: refuse(
		`${S}allow-blank-value-on-a-prompt-named-owner-id`,
		"schema:CaseSearchProperty.allow_blank_value",
	),
	addressReceiverClearsText: take(
		`${S}address-receiver-clears-text`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	addressReceiverSuffix: take(
		`${S}address-receiver-with-an-unused-suffix`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	addressReceiver: take(
		`${S}address-picker-receiver-on-a-search-screen`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	addressReceiverUnmatchedTopic: take(
		`${S}address-receiver-on-an-unmatched-topic-without-a-component`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	addressReceiverSingle: take(
		`${S}address-receiver-single-choice-lookup-position`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	addressReceiverDuplicate: take(
		`${S}address-receiver-shared-with-a-choice-field`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	addressReceiverNoComponent: refuse(
		`${S}address-receiver-matching-a-picker-without-a-component`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	addressReceiverDormant: take(
		`${S}address-receiver-dormant-subscription`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	addressReceiverWorkerSetup: refuse(
		`${S}address-subscription-prevents-web-search-from-opening`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	addressReceiverEvents: take(
		`${S}address-receiver-combined-event-subscriptions`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	receiver: refuse(
		`${S}receiver-expression`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	addressReceiverReservedComponent: refuse(
		`${S}address-receiver-uses-a-reserved-component-name`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	receiverOther: refuse(
		`${S}receiver-expression-on-a-prompt-whose-editor-appearance-is`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	/** A `receiver_expression` on a prompt with a stored appearance and no choice list, which
	 *  HQ's build never writes (`readPrompt`). */
	receiverUnbuilt: drop(
		`${S}receiver-expression-hq-s-build-never-writes`,
		"schema:CaseSearchProperty.receiver_expression",
	),
	blankReceiver: drop(
		BLANK_IS_ABSENT,
		"schema:CaseSearchProperty.receiver_expression",
	),
	blankDefault: drop(
		BLANK_IS_ABSENT,
		"schema:CaseSearchProperty.default_value",
	),
	blankInput: drop(BLANK_IS_ABSENT, "schema:CaseSearchProperty.input_"),
	blankAppearance: drop(
		BLANK_IS_ABSENT,
		"schema:CaseSearchProperty.appearance",
	),
	blankRequiredTest: drop(
		BLANK_IS_ABSENT,
		"schema:CaseSearchProperty.required",
	),
	/** A requirement's or a check's text blank in every language: a requirement with no message,
	 *  a check that shows CommCare's sentence (`readPrompt`). */
	requiredNoMessage: take(NO_MESSAGE, "schema:Assertion.text"),
	validationNoMessage: take(NO_MESSAGE, "schema:Assertion.text"),
	group: take(`${S}is-group-group-key`, "schema:CaseSearchProperty.is_group"),
	groupName: take(`${S}is-group-group-key`, "schema:CaseSearchProperty.name"),
	groupLabel: take(`${S}is-group-group-key`, "schema:CaseSearchProperty.label"),
	groupHint: take(`${S}is-group-group-key`, "schema:CaseSearchProperty.hint"),
	groupLayout: refuse(
		`${S}search-group-layout-unreadable`,
		"schema:CaseSearchProperty.group_key",
	),
	/** A heading name CommCare HQ builds that Nova's wording key grammar leaves out
	 *  (`SEARCH_LABEL_KEY_PATTERN`), and a heading's or field's key HQ builds that the membership
	 *  grammar leaves out (`SEARCH_GROUP_MEMBERSHIP_KEY_PATTERN`). */
	groupNameOutside: refuse(
		`${S}search-heading-name-or-key-outside-nova-s-grammar`,
		"schema:CaseSearchProperty.name",
	),
	groupKeyOutside: refuse(
		`${S}search-heading-name-or-key-outside-nova-s-grammar`,
		"schema:CaseSearchProperty.group_key",
	),
	groupHeading: refuse(
		`${S}search-group-heading-unreadable`,
		"schema:CaseSearchProperty.label",
	),
	groupMissing: refuse(
		`${S}groups-present-and-an-input-without-group-key`,
		"schema:CaseSearchProperty.group_key",
	),
	groupKey: take(
		`${S}is-group-group-key`,
		"schema:CaseSearchProperty.group_key",
	),
	unmatchedGroupKey: take(
		`${S}field-key-without-a-search-heading`,
		"schema:CaseSearchProperty.group_key",
	),
	/** A held check on the Name field the search matches with HQ's quoted Name query, which lets
	 *  an answer holding both quote marks through (`nameCheckAdmitsBothQuotes`), claimed beside
	 *  the check's own class once the settle has chosen the field's matcher
	 *  (`assemble.ts::claimNameChecksAdmittingBothQuotes`). */
	nameCheckAdmitsBothQuotes: take(
		`${S}name-check-allows-both-quote-delimiters`,
		"schema:Assertion.test",
	),
	/** A held heading whose saved key names no wording, claimed beside `groupKey` once the
	 *  document's wording is known (`assemble.ts::claimSearchHeadingsWithoutWording`). */
	headingKeyWithoutWording: take(
		`${S}search-heading-key-without-wording`,
		"schema:CaseSearchProperty.group_key",
	),
});

const P = PROMPT_CLAIMS;

/** The case attributes a prompt can be named for, and the case's name, which HQ's search reads
 *  by its own rule (`case_search/const.py::INDEXED_METADATA_BY_KEY`: `@case_id`, `@owner_id`,
 *  `@status`, and `name`, the case's name, which Nova names `case_name`). */
export const ATTRIBUTE_PROMPT_NAMES = new Set([
	"case_id",
	"owner_id",
	"status",
	"name",
]);

/** One prompt as the pass read it, for the arms the settle decides. */
export interface PromptReading {
	readonly cursor: JsonCursor;
	readonly uuid: Uuid;
	readonly name: string;
	readonly type: Exclude<SearchInputDef, { kind: "hidden" }>["type"] | "hidden";
	readonly exclude: boolean;
	/** The registrations of the prompt's expressions. */
	readonly default?: number;
	readonly hiddenValue?: number;
	readonly requiredWhen?: number;
	readonly validationRule?: number;
	readonly optionsFilter?: number;
	/** By language code, the whole text Nova prints for the field's validation as the reading
	 *  holds the stored one (`readValidation`): its message, held as every app string is, with
	 *  the guard's text joined after it. The settle compares the projection's with it. */
	readonly validationText?: Readonly<Record<string, string>>;
	/** A check whose message names Nova's guard: the guard alone, or after the field's own rule
	 *  (`validationRule`, whose claims wait). It is Nova's guard only where Nova's publish guards
	 *  the field; elsewhere the whole check is the field's own, `whole` read as one rule with the
	 *  message in `texts` (`index.ts::settleToldChecks`). */
	readonly toldGuard?: {
		readonly check: JsonCursor;
		readonly whole: PendingExpression;
		readonly texts: Readonly<Record<string, string>>;
		/** The catalog key of the guard whose sentence the message names. */
		readonly key: string;
		/** Records the text Nova prints for the check: `asTold`, the message apart from the
		 *  guard's sentence joined after it; otherwise the whole stored message. */
		readonly recordText: (asTold: boolean) => void;
	};
	readonly canonicalReceiver?: string;
	/** The provisional entry written into the draft. */
	readonly input: SearchInputDef;
	/** Whether a finding stands for the prompt, or project data's rules settle a read of it
	 *  (`unreadTables`): the field is in the provisional document for the expressions that read
	 *  it, and keeps its search out of the settle. */
	readonly refused: boolean;
	/** The tag of the lookup table the field's choices come from, where the reading was not told
	 *  of the table: the search waits on project data's read of it. */
	readonly unreadTable?: string;
}

function parse(text: unknown, storedNames = false): FormSyntax | undefined {
	if (typeof text !== "string") return undefined;
	const read = storedNames ? readStoredNameSyntax(text) : readFormSyntax(text);
	return read.ok ? read.node : undefined;
}

/** A simple column selection still names its row source when a positional
 * or value filter narrows the selected nodes. */
function lookupItemsetColumn(
	text: unknown,
	suiteSources: ReadonlyMap<string, string>,
) {
	let node = parse(text, true);
	while (node?.kind === "filter") node = node.base;
	if (
		typeof text !== "string" ||
		node?.kind !== "child" ||
		node.descendant ||
		node.step.kind !== "name" ||
		node.step.wildcard ||
		!node.left
	)
		return undefined;
	const source = itemsetSource(
		text.slice(node.left.from, node.left.to),
		suiteSources,
	);
	return source === undefined
		? undefined
		: { ...source, column: node.step.name };
}

/** Core resolves the binding relative to the selected node before it
 * evaluates any predicate. A parent axis within a predicate isn't a step
 * in the binding and remains available to XPath. */
function itemsetBindingClimbs(node: FormSyntax | undefined): boolean {
	switch (node?.kind) {
		case "parent":
			return true;
		case "axis":
			return node.axis === "parent";
		case "group":
			return itemsetBindingClimbs(node.value);
		case "filter":
			return itemsetBindingClimbs(node.base);
		case "child":
			return itemsetBindingClimbs(node.left) || itemsetBindingClimbs(node.step);
		case "call":
			return node.name === "jr:itext" && itemsetBindingClimbs(node.args[0]);
		default:
			return false;
	}
}

/** Core recognizes the wildcard within a loaded fixture, but the first
 * element below instance() must name the fixture's root. */
function lookupItemsetWithWildcardRoot(node: FormSyntax | undefined): boolean {
	if (node?.kind === "filter") return lookupItemsetWithWildcardRoot(node.base);
	if (node?.kind !== "child") return false;
	return (
		(node.step.kind === "name" &&
			node.step.wildcard &&
			literalInstanceId(node.left)?.value.startsWith("item-list:") === true) ||
		lookupItemsetWithWildcardRoot(node.left)
	);
}

function isCaseRowsItemsetWithoutEditorSource(
	itemset: Record<string, unknown>,
) {
	if (Object.hasOwn(itemset, "instance_id")) return false;
	let node = parse(itemset.nodeset);
	while (node?.kind === "filter") node = node.base;
	if (
		node?.kind !== "child" ||
		node.step.kind !== "name" ||
		node.step.name !== "case"
	)
		return false;
	const root = node.left;
	return (
		root?.kind === "child" &&
		root.step.kind === "name" &&
		root.step.name === "casedb" &&
		literalInstanceId(root.left)?.value === "casedb"
	);
}

/**
 * The appearance HQ's Case List page shows for a prompt (`case_claim.js::_getAppearance`): the
 * stored `appearance`, or none; a selection's lookup or Mobile UCR choice over it; `address` where
 * the stored appearance is; and the input type over all of them where it is a date, a date range
 * or a checkbox.
 */
function editorAppearance(prompt: JsonCursor): string {
	const stored = prompt.peek("appearance");
	let appearance = typeof stored === "string" ? stored : "";
	const input = prompt.peek("input_");
	if (input === "select1" || input === "select") {
		const itemset = prompt.peek("itemset");
		const instanceId = isJsonObject(itemset) ? itemset.instance_id : undefined;
		appearance =
			typeof instanceId === "string" && instanceId.includes("commcare-reports")
				? "report_fixture"
				: "lookup_table_fixture";
	}
	if (stored === "address") appearance = "address";
	if (input === "date" || input === "daterange" || input === "checkbox")
		appearance = input;
	return appearance;
}

/** The appearances HQ's Case List page shows that take no value another screen sends a prompt:
 *  every one but a plain text field and a lookup or Mobile UCR selection. */
const RECEIVER_REFUSED_APPEARANCES = new Set([
	"barcode_scan",
	"address",
	"date",
	"daterange",
	"checkbox",
]);

/** The input types a stored `barcode_scan` appearance can stand beside in a field Nova reads,
 *  where no runtime reads the appearance (`readPrompt`). */
const BARCODE_UNREAD_INPUTS = new Set([
	"date",
	"daterange",
	"checkbox",
	"select1",
	"select",
]);

function receiverSelector(source: unknown): RegExpExecArray | null {
	return typeof source === "string"
		? /^([A-Za-z0-9_\u0080-\u{10FFFF}]+)-([^"\\\r\n\f-]*)(?:-([^"\\\r\n\f]*))?$/u.exec(
				source,
			)
		: null;
}

/** The bundled pubsub subscribes to an event list. A namespace qualifies
 * the subscription, while the picker still publishes the base event name. */
function readAddressSubscriptions(
	ctx: ReadContext,
	module: DraftModule,
	source: unknown,
	publishers: ReadonlySet<string>,
): Extract<SearchAddressReceiver, { kind: "address-events" }> | undefined {
	if (typeof source !== "string" || /["\\\r\n\f]/.test(source))
		return undefined;
	const separator = source.indexOf("-");
	if (separator < 1) return undefined;
	const topic = source.slice(0, separator);
	if (
		!/[.\t ]/.test(topic) &&
		![...publishers].some(
			(name) => name !== topic && sameSearchAddressEvent(name, topic),
		)
	)
		return undefined;
	const [fields, ...suffix] = source.slice(separator + 1).split("-");
	const parts = fields.split("||");
	if (searchAddressPartsReachInheritedValue(parts)) return undefined;
	const subscriptions = Array.from(
		topic.matchAll(/([\t ]*)([^\t ]+)/g),
		([, before, value]) => {
			const type = searchAddressEventType(value);
			const namespace = value.slice(type.length);
			const matching = [...publishers].filter((name) =>
				sameSearchAddressEvent(name, type),
			);
			if (matching.length === 0)
				return { before, event: { kind: "inactive" as const, name: value } };
			const [source, ...otherSources] = matching.map((name) =>
				ctx.input.resolver.uuidOf(
					externalKey.searchInput(module.uniqueId, name),
				),
			);
			return {
				before,
				event: {
					kind: "picker" as const,
					source,
					...(otherSources.length > 0 && { otherSources }),
					...((matching.length > 1 || matching[0] !== type) && {
						eventName: type,
					}),
					...(namespace !== "" && { namespace }),
				},
			};
		},
	);
	const result = searchAddressReceiverSchema.safeParse({
		kind: "address-events",
		subscriptions,
		trailingSpace: /[\t ]*$/.exec(topic)?.[0] ?? "",
		parts,
		...(suffix.length > 0 && { suffix: suffix.join("-") }),
	});
	return result.success && result.data.kind === "address-events"
		? result.data
		: undefined;
}

/** Web Apps uses only the first two pieces, but the full saved selector
 * also groups the inputs it updates. Keep the same recipient when removing
 * a suffix by checking that the resulting selector is unique in this menu. */
function canonicalAddressReceivers(
	prompts: readonly JsonCursor[],
	sources: ReadonlySet<string>,
): ReadonlyMap<JsonCursor, string> {
	const selectors = prompts.map(
		(prompt) => [prompt, prompt.peek("receiver_expression")] as const,
	);
	const candidates = new Map<JsonCursor, string>();
	for (const [prompt, raw] of selectors) {
		if (typeof raw !== "string") continue;
		const match =
			/^([A-Za-z_][A-Za-z0-9_]*-[A-Za-z_][A-Za-z0-9_]*)-[A-Za-z_][A-Za-z0-9_]*$/.exec(
				raw,
			);
		const canonical = match?.[1];
		const wire = receiverSelector(canonical);
		if (
			!canonical ||
			!wire ||
			!sources.has(wire[1]) ||
			!knownAddressParts([wire[2]]) ||
			prompt.peek("is_group") === true ||
			prompt.peek("hidden") === true ||
			editorAppearance(prompt) !== "" ||
			prompt.peek("input_") ||
			prompt.used("itemset")
		)
			continue;
		const sharesRecipient = selectors.some(
			([other, value]) =>
				other !== prompt &&
				typeof value === "string" &&
				(value === canonical || value.startsWith(`${canonical}-`)),
		);
		if (!sharesRecipient) candidates.set(prompt, canonical);
	}
	return candidates;
}

function knownAddressParts(parts: readonly string[]): boolean {
	return parts.every((part) =>
		(SEARCH_ADDRESS_PARTS as readonly string[]).includes(part),
	);
}

/** Web Apps updates every DOM field with the same receive selector together.
 * A shared selector that includes a choice has distinct worker behavior. */
function addressReceiverDuplicates(
	prompts: readonly JsonCursor[],
	sourceNames: ReadonlySet<string>,
): ReadonlySet<JsonCursor> {
	const selectors = new Map<
		string,
		{ prompts: JsonCursor[]; hasChoice: boolean }
	>();
	for (const prompt of prompts) {
		if (prompt.peek("is_group") === true) continue;
		const wire = receiverSelector(prompt.peek("receiver_expression"));
		if (
			!wire ||
			!sourceNames.has(wire[1]) ||
			wire[2].split("||").some((part) => Object.hasOwn(Object.prototype, part))
		)
			continue;
		const input = prompt.peek("input_");
		const appearance = editorAppearance(prompt);
		const itemset = prompt.peek("itemset");
		const choice =
			appearance === "lookup_table_fixture" &&
			isJsonObject(itemset) &&
			typeof itemset.nodeset === "string" &&
			itemset.nodeset !== "";
		if (!choice && (appearance !== "" || Boolean(input))) continue;
		const previous = selectors.get(wire[0]);
		if (previous === undefined)
			selectors.set(wire[0], { prompts: [prompt], hasChoice: choice });
		else {
			previous.prompts.push(prompt);
			previous.hasChoice ||= choice;
		}
	}
	return new Set(
		[...selectors.values()].flatMap(({ prompts, hasChoice }) =>
			hasChoice && prompts.length > 1 ? prompts : [],
		),
	);
}

/** Whether a prompt carries a widget: an itemset, an input type, or an appearance that gives one
 *  (a barcode scan, an address); a blank input type is none, and any other appearance dresses no
 *  widget Nova holds, which the reading drops (`P.appearanceOther`, `readPrompt`). */
function carriesWidget(prompt: JsonCursor): boolean {
	const appearance = prompt.peek("appearance");
	return (
		prompt.used("itemset") ||
		(prompt.used("input_") && prompt.peek("input_") !== "") ||
		appearance === "barcode_scan" ||
		appearance === "address"
	);
}

/**
 * Reads each prompt of a searching menu into a Search field at its provisional arm, and keeps
 * what the settle needs. A prompt that raised a finding is read as far as the finding leaves it
 * (`PromptReading.refused`); a group's own entry, which is no field, has no reading.
 */
/** Workers group fields by their saved key, independent of where the
 * editor holds each heading. Keep the physical row order when they differ. */
function searchHeadingPlacement(prompts: readonly JsonCursor[]) {
	const first = new Map<string, JsonCursor>();
	for (const row of prompts) {
		const key = row.peek("group_key");
		if (
			row.peek("is_group") === true &&
			typeof key === "string" &&
			key &&
			!first.has(key)
		)
			first.set(key, row);
	}
	const last = new Map<string, JsonCursor>();
	const members = new Map<JsonCursor, JsonCursor[]>();
	const afterPrompt = new Map<JsonCursor, JsonCursor | null>();
	const physicalFields = new Map<JsonCursor, JsonCursor[]>();
	let previousField: JsonCursor | null = null;
	let previousHeading: JsonCursor | undefined;
	let differs = false;
	for (const row of prompts) {
		const key = row.peek("group_key");
		if (row.peek("is_group") === true) {
			if (typeof key === "string" && key) last.set(key, row);
			afterPrompt.set(row, previousField);
			previousHeading = row;
			continue;
		}
		previousField = row;
		if (previousHeading !== undefined) {
			const rows = physicalFields.get(previousHeading);
			if (rows === undefined) physicalFields.set(previousHeading, [row]);
			else rows.push(row);
		}
		const heading =
			typeof key === "string" ? (last.get(key) ?? first.get(key)) : undefined;
		if (heading === undefined) {
			if (typeof key === "string" && key && first.size) differs = true;
			continue;
		}
		if (heading !== previousHeading) differs = true;
		const rows = members.get(heading);
		if (rows === undefined) members.set(heading, [row]);
		else rows.push(row);
	}
	return {
		members,
		physicalFields,
		afterPrompt: differs ? afterPrompt : undefined,
	};
}

/**
 * Whether CommCare HQ builds a Search heading saved under `key` and `labelKey` (its `name`), and
 * its Case Search editor keeps it. HQ's build stops on a heading with no key (`validators.py`,
 * "invalid grouping from ungrouped search property") and on a key XML cannot carry (lxml's
 * "All strings must be XML compatible", the key being an attribute of the suite), and on a name
 * whose wording line `hqReadsBackSearchHeadingName` refuses; its editor deletes a heading with no
 * name on its next save (`case_claim.js::_getProperties` skips a property with a blank name).
 */
function hqBuildsAndKeepsSearchHeading(
	key: unknown,
	labelKey: unknown,
): boolean {
	return (
		typeof key === "string" &&
		key !== "" &&
		xmlTextIssue(key) === undefined &&
		typeof labelKey === "string" &&
		labelKey !== "" &&
		hqReadsBackSearchHeadingName(labelKey)
	);
}

/**
 * Whether CommCare HQ's build reads back the app strings it writes under a heading's name
 * `name`: its wording under `search_property.m<n>.<name>` and its hint under `<name>.hint`
 * (`app_strings.py`), each one `dumps` line of the key stripped, `=` and the text
 * (`commcare_translations.py::dumps`, which escapes a `#` in the text and none in the key).
 * HQ's build reads each file back (`loads`): split at line breaks, each piece cut at its first
 * `#` no backslash precedes, stripped, and a piece left with text but no `=` stops the build
 * (`line.index('=')`, "substring not found").
 */
function hqReadsBackSearchHeadingName(name: string): boolean {
	for (const key of [
		`search_property.m0.${name}`,
		`search_property.m0.${name}.hint`,
	])
		for (const piece of `${pythonStrip(key)}=text`.split("\n")) {
			const kept = pythonStrip(piece.split(/(?<!\\)#/u)[0] ?? "");
			if (kept !== "" && !kept.includes("=")) return false;
		}
	return true;
}

function readSearchGroups(
	ctx: ReadContext,
	module: DraftModule,
	prompts: readonly JsonCursor[],
	place: HqPlace,
) {
	const groups: SearchInputGroup[] = [];
	const placement = searchHeadingPlacement(prompts);
	const headingAnchors = new Map<Uuid, JsonCursor | null>();
	const fields = prompts.filter((row) => row.peek("is_group") !== true);
	const fieldNames = new Set(fields.map((row) => row.peek("name")));
	const sharedLabels = new Map<Uuid, string>();
	const memberships = new Map<JsonCursor, Uuid>();
	const groupKeys = new Map<Uuid, string>();
	const headingRefusals = new Map<JsonCursor, Finding>();
	const headingsByKey = new Map<string, { uuid: Uuid; index: number }>();
	const savedHeadings = prompts.filter((row) => row.peek("is_group") === true);
	const fixedKeys = new Set(
		savedHeadings.flatMap((row) => {
			const key = row.peek("group_key");
			const labelKey = row.peek("name");
			return typeof key === "string" &&
				typeof labelKey === "string" &&
				labelKey !== key
				? [key, labelKey]
				: [];
		}),
	);
	// A heading's label and hint can share a locale key with another row's
	// wording. Preserve the heading name wherever moving it would break this
	// alias, including a heading that supplies another heading's caption.
	const lookupKeys = new Set([
		...fieldNames,
		...savedHeadings.flatMap((row) => [
			row.peek("group_key"),
			row.peek("name"),
		]),
	]);
	const fieldWordingKeys = new Set(
		fields.flatMap((row) => {
			const name = row.peek("name");
			if (typeof name !== "string") return [];
			const required = row.peek("required");
			const validations = row.peek("validations");
			return [
				`${name}.hint`,
				...(isJsonObject(required) && required.test
					? [`${name}.required.text`]
					: []),
				...(Array.isArray(validations) && validations.length
					? [`${name}.validation.0.text`]
					: []),
			];
		}),
	);
	for (const row of savedHeadings) {
		const name = row.peek("name");
		if (
			typeof name === "string" &&
			(lookupKeys.has(`${name}.hint`) || fieldWordingKeys.has(name))
		)
			fixedKeys.add(name);
	}
	const codes = appCodes(ctx);
	const headings = new Map(
		savedHeadings.map((row, position) => {
			const copy = promptText(
				ctx,
				row.peek("label"),
				codes,
				"search-input-group-label",
			);
			const label = sourceText(ctx, copy.texts);
			const names = (placement.physicalFields.get(row) ?? []).flatMap(
				(field) => {
					const name = field.peek("name");
					return typeof name === "string" ? [name] : [];
				},
			);
			const identity = externalKey.searchInputGroup(
				module.uniqueId,
				names,
				position,
				{
					key: String(row.peek("group_key") ?? ""),
					label,
				},
			);
			return [row, { copy, label, identity }] as const;
		}),
	);
	const headingKeys = new Set(
		[...headings.values()].map(({ identity }) => externalKeyText(identity)),
	);
	let refused = false;
	for (const [index, row] of prompts.entries()) {
		if (row.peek("is_group") !== true) continue;
		const key = row.peek("group_key");
		const labelKey = row.peek("name");
		const nameOutside =
			typeof labelKey !== "string" || !SEARCH_LABEL_KEY_PATTERN.test(labelKey);
		if (
			typeof key !== "string" ||
			!SEARCH_GROUP_MEMBERSHIP_KEY_PATTERN.test(key) ||
			nameOutside
		) {
			const claim = !hqBuildsAndKeepsSearchHeading(key, labelKey)
				? P.groupLayout
				: nameOutside
					? P.groupNameOutside
					: P.groupKeyOutside;
			const detail = { name: String(key ?? "") };
			row.refuseWhole(claim, detail);
			// Each field the heading holds stands under the heading's finding.
			const finding = manifestFindingOf(claim, place, detail);
			for (const member of placement.members.get(row) ?? [])
				headingRefusals.set(member, finding);
			refused = true;
			continue;
		}
		const members = placement.members.get(row) ?? [];
		const heading = headings.get(row);
		if (heading === undefined) continue;
		const { copy, label, identity } = heading;
		if (copy.held === undefined) {
			const detail = { name: key };
			row.refuseWhole(P.groupHeading, detail);
			const finding = manifestFindingOf(P.groupHeading, place, detail);
			for (const member of members) headingRefusals.set(member, finding);
			refused = true;
			continue;
		}
		const uuid = ctx.accounting.identity(
			ctx.identities.claim(
				identity,
				`${module.uniqueId}/search/groups/${index}`,
				headingKeys,
			),
			place,
			"schema:CaseSearchProperty.group_key",
		);
		if (uuid === undefined) {
			refused = true;
			continue;
		}
		groupKeys.set(uuid, key);
		const anchor = placement.afterPrompt?.get(row);
		if (anchor !== undefined) headingAnchors.set(uuid, anchor);
		const firstHeading = headingsByKey.get(key);
		if (firstHeading === undefined) headingsByKey.set(key, { uuid, index });
		row.take("is_group", P.group, Boolean).value;
		row.take("name", P.groupName, String).value;
		row.take("group_key", P.groupKey, String).value;
		row.take("label", P.groupLabel, languageMap).value;
		const labelFallbacks = readGroupWording(
			ctx,
			row.peek("label"),
			copy,
			label,
			codes,
			searchInputGroupLabelUnitId(uuid),
		);
		const hint = row.used("hint")
			? promptText(ctx, row.peek("hint"), codes, "search-input-group-hint")
			: undefined;
		if (hint !== undefined) claimText(row, "hint", P.groupHint, hint);
		const hintFallbacks =
			hint?.held === undefined
				? undefined
				: readGroupWording(
						ctx,
						row.peek("hint"),
						hint,
						sourceText(ctx, hint.texts),
						codes,
						searchInputGroupHintUnitId(uuid),
					);
		ctx.searchHeadings.push({ moduleUuid: module.uuid, key, row, place });
		groups.push({
			uuid,
			label,
			...(fixedKeys.has(key) && { savedGroupKey: key }),
			...(labelKey !== key && { savedLabelKey: labelKey }),
			...(labelFallbacks !== undefined && { labelFallbacks }),
			...(hint?.held !== undefined && { hint: sourceText(ctx, hint.texts) }),
			...(hintFallbacks !== undefined && { hintFallbacks }),
		});
		if (!fixedKeys.has(key) && fieldNames.has(key)) sharedLabels.set(uuid, key);
		else if (
			!fixedKeys.has(key) &&
			key !== `group_header_${firstHeading?.index ?? index}`
		) {
			for (const owningRow of [row, ...members])
				sameState(
					ctx,
					P.groupKey.entry,
					`${owningRow.pointer}/group_key`,
					"list-settings-respelled",
				);
			sameState(
				ctx,
				P.groupName.entry,
				`${row.pointer}/name`,
				"list-settings-respelled",
			);
		}
		for (const member of members) memberships.set(member, uuid);
	}
	const grouped = prompts.some((row) => row.peek("is_group") === true);
	const unmatchedGroupKeys = new Map(
		fields.flatMap((row) => {
			const key = row.peek("group_key");
			return typeof key === "string" &&
				SEARCH_GROUP_MEMBERSHIP_KEY_PATTERN.test(key) &&
				!memberships.has(row) &&
				!headingRefusals.has(row)
				? [[row, key] as const]
				: [];
		}),
	);
	return {
		groups: normalizeSharedSearchHeadingKeys(
			groups.map((group) => {
				const key = groupKeys.get(group.uuid);
				const sharedHeadingKey =
					key === undefined || fieldNames.has(key) || fixedKeys.has(key)
						? undefined
						: headingsByKey.get(key)?.uuid;
				return sharedHeadingKey === undefined
					? group
					: { ...group, sharedHeadingKey };
			}),
		),
		sharedLabels,
		headingAnchors,
		memberships,
		unmatchedGroupKeys,
		headingRefusals,
		refused:
			refused ||
			(grouped &&
				prompts.some(
					(row) =>
						row.peek("is_group") !== true &&
						!memberships.has(row) &&
						!unmatchedGroupKeys.has(row),
				)),
		grouped,
	};
}

/** A Search heading's label or hint in each language: a language the stored
 *  map leaves out or saves blank is a fallback, and a language other than the
 *  source that saves other text than the heading's own (`own`) a translation.
 *  One that saves the heading's own text reads as no translation, since the
 *  heading shows that text there either way, and an export writes it there
 *  for a language that holds none. */
function readGroupWording(
	ctx: ReadContext,
	value: unknown,
	copy: PromptText,
	own: string,
	codes: readonly string[],
	unit: TranslationUnitId,
): SearchInputGroup["labelFallbacks"] {
	const stored = languageMap(value);
	const tags = applicationReading(ctx)?.languages.tagOf;
	const fallbacks: NonNullable<SearchInputGroup["labelFallbacks"]> = {};
	const explicit = new Map<LanguageTag, string>();
	const original = sourceCode(ctx);
	for (const code of codes) {
		const tag = tags?.get(code);
		if (tag === undefined) continue;
		const raw = ownRecordValue(stored, code);
		if (raw === undefined || raw === "") {
			fallbacks[tag] = raw === "" ? "blank" : "inherit";
		} else if (code !== original) {
			const text = copy.texts[code];
			if (text !== undefined && text !== own) explicit.set(tag, text);
		}
	}
	ctx.translations.set(unit, "text", explicit);
	for (const tag of explicit.keys()) ctx.translations.own(unit, tag);
	return Object.keys(fallbacks).length > 0 ? fallbacks : undefined;
}

export function readSearchPrompts(
	ctx: ReadContext,
	module: DraftModule,
	config: JsonCursor,
	defaultFilterNames: ReadonlyMap<string, readonly string[]>,
	projectService = false,
) {
	const place = searchPlace(module);
	const prompts = config.list(
		"properties",
		"CaseSearchProperty",
		P.order,
		() => place,
	);
	const groupReading = readSearchGroups(ctx, module, prompts, place);
	// Each of these texts is emitted into the same remote request. Exclude
	// group headings and gated defaults, which need their own target facts.
	const suiteSources = new Map<string, string>();
	const scan = (text: unknown, interpolateDots?: boolean) => {
		if (typeof text !== "string") return;
		const runtime =
			interpolateDots === undefined
				? { ok: true as const, text }
				: interpolateHqXPath(text, { interpolateDots });
		if (runtime.ok)
			for (const [id, source] of scannedInstances(
				runtime.text,
				sourceFactories(ctx.input),
				undefined,
				(name) =>
					ctx.accounting.circumstance("unbuildable-data-source-name", place, {
						name,
					}),
			))
				suiteSources.set(id, source);
	};
	for (const prompt of prompts) {
		if (prompt.peek("is_group") === true) continue;
		const itemset = prompt.peek("itemset");
		if (isJsonObject(itemset)) scan(itemset.nodeset);
		scan(prompt.peek("default_value"));
		const required = prompt.peek("required");
		if (isJsonObject(required)) scan(required.test, true);
		const validations = prompt.peek("validations");
		if (Array.isArray(validations)) {
			for (const rule of validations)
				if (isJsonObject(rule)) scan(rule.test, false);
		}
	}
	const addressDefaults = readStoredAddressDefaults(prompts);
	const sourceNames = new Set(
		prompts.filter(canReadAddressPrompt).flatMap((prompt) => {
			const name = prompt.peek("name");
			return typeof name === "string" ? [name] : [];
		}),
	);
	// A saved publisher can have a name Nova cannot hold. Its raw name
	// still decides whether an otherwise inert receive topic can fire.
	const savedPublisherNames = new Set(
		prompts.flatMap((prompt) => {
			const name = prompt.peek("name");
			return typeof name === "string" &&
				prompt.peek("is_group") !== true &&
				(prompt.peek("input_") === "address" ||
					(prompt.peek("appearance") === "address" && !prompt.peek("input_")))
				? [name]
				: [];
		}),
	);
	// The pickers whose own box a worker can tick in Web Apps: a shown one that offers it.
	const blankPickers = new Set(
		prompts.filter(canReadAddressPrompt).flatMap((prompt) => {
			const name = prompt.peek("name");
			return typeof name === "string" &&
				prompt.peek("allow_blank_value") === true &&
				prompt.peek("hidden") !== true
				? [name]
				: [];
		}),
	);
	const receiverDuplicates = addressReceiverDuplicates(prompts, sourceNames);
	const canonicalReceivers = canonicalAddressReceivers(prompts, sourceNames);
	const occupiedNames = new Set(
		prompts.flatMap((prompt) => {
			const name = prompt.peek("name");
			return typeof name === "string" && SEARCH_INPUT_NAME_PATTERN.test(name)
				? [name]
				: [];
		}),
	);
	const savedNames = new Map<string, string>();
	for (const prompt of prompts) {
		const binding = parentPathPromptBinding(prompt);
		if (binding === undefined) continue;
		const key = binding.key;
		const uuid = ctx.input.resolver.uuidOf(
			externalKey.searchInput(module.uniqueId, key),
		);
		const previous = ctx.input.held?.parentPathSearchNames.get(uuid);
		if (previous !== undefined && !occupiedNames.has(previous)) {
			savedNames.set(key, previous);
			occupiedNames.add(previous);
		}
	}
	const liveCaptionKeys = new Set(
		prompts.map((prompt) =>
			prompt.peek(prompt.peek("is_group") === true ? "group_key" : "name"),
		),
	);
	const out: PromptReading[] = [];
	for (const prompt of prompts) {
		if (prompt.peek("is_group") === true) continue;
		const headingRefusal = groupReading.headingRefusals.get(prompt);
		if (headingRefusal !== undefined)
			ctx.accounting.cover({ json: prompt, key: "group_key" }, headingRefusal);
		const savedGroupKey = groupReading.unmatchedGroupKeys.get(prompt);
		const reading = readPrompt(
			ctx,
			module,
			prompt,
			place,
			defaultFilterNames,
			groupReading.grouped && headingRefusal === undefined,
			groupReading.memberships.get(prompt),
			savedGroupKey,
			headingRefusal !== undefined,
			liveCaptionKeys.has(`${prompt.peek("name")}.hint`),
			suiteSources,
			projectService,
			addressDefaults.get(prompt),
			sourceNames,
			savedPublisherNames,
			receiverDuplicates.has(prompt),
			canonicalReceivers.get(prompt),
			occupiedNames,
			savedNames,
			blankPickers,
		);
		if (reading !== undefined)
			out.push(
				savedGroupKey === undefined
					? reading
					: { ...reading, input: { ...reading.input, savedGroupKey } },
			);
	}
	const linkedPrompts = out.map((prompt): PromptReading => {
		const input = prompt.input;
		if (
			input.kind === "address" ||
			input.addressReceiver?.kind !== "unsubscribed"
		)
			return prompt;
		const configured = input.addressReceiver;
		const source = out.find(
			({ input }) =>
				input.kind === "address" && input.name === configured.topic,
		);
		if (source === undefined) return prompt;
		return {
			...prompt,
			input: {
				...input,
				addressReceiver: {
					kind: "address",
					source: source.uuid,
					...(configured.suffix !== undefined && { suffix: configured.suffix }),
					parts: configured.fields.split("||"),
				},
			},
		};
	});
	const inputIds = new Map(
		linkedPrompts.map((prompt) => [prompt.cursor, prompt.uuid]),
	);
	return {
		prompts: linkedPrompts,
		groups: groupReading.groups.map((group) => {
			const name = groupReading.sharedLabels.get(group.uuid);
			const field =
				name === undefined
					? undefined
					: linkedPrompts.find(({ cursor }) => cursor.peek("name") === name);
			const anchor = groupReading.headingAnchors.get(group.uuid);
			const afterInput = anchor == null ? anchor : inputIds.get(anchor);
			return {
				...group,
				...(field !== undefined && { sharedLabelWith: field.uuid }),
				...(afterInput !== undefined && { afterInput }),
			};
		}),
		groupRefused: groupReading.refused,
	};
}

/** Retain the representation already used by older imported apps when the
 * spelling matches. Other values use the shared Search expression reader. */
function readStoredAddressDefaults(
	prompts: readonly JsonCursor[],
): ReadonlyMap<JsonCursor, SavedSearchAddressDefault> {
	const defaults = new Map<JsonCursor, SavedSearchAddressDefault>();
	for (const prompt of prompts) {
		const stored = prompt.peek("default_value");
		if (typeof stored !== "string" || !stored || !canReadAddressPrompt(prompt))
			continue;
		const parsed = readFormSyntax(stored);
		if (!parsed.ok || !parsed.node) continue;
		const node = parsed.node;
		const candidates =
			node.kind === "string"
				? [node.value]
				: node.kind === "call" && node.name === "concat"
					? storedAddressConcat(node.args)
					: [];
		for (const candidate of candidates) {
			const saved = savedSearchAddressDefaultSchema.safeParse(candidate);
			if (
				saved.success &&
				serializeWire(savedAddressDefaultWire(saved.data), { target: "suite" })
					.text === stored
			) {
				defaults.set(prompt, saved.data);
				break;
			}
		}
	}
	return defaults;
}

function storedAddressConcat(parts: readonly FormSyntax[]) {
	if (parts.length !== 2) return [];
	const [first, second] = parts;
	if (first.kind !== "string") return [];
	if (second.kind === "string") return [[first.value, second.value]];
	// The exact source comparison still requires a plain session reference.
	return SAVED_ADDRESS_WORKER_FIELDS.map((worker) => ({
		prefix: first.value,
		worker,
	}));
}

/** The older field storage produced the same native query input. */
function hasLegacyAddressInput(prompt: JsonCursor): boolean {
	const appearance = prompt.peek("appearance");
	return (
		prompt.peek("input_") === "address" &&
		(appearance === undefined || appearance === null || appearance === "")
	);
}

/**
 * Whether HQ's build leaves the prompt's `receiver_expression` out of the suite: it writes `receive`
 * only for a prompt with no appearance or with a choice list (`remote_requests.py::build_query_prompts`:
 * `if not prop.appearance or prop.itemset.nodeset`), so on any other prompt no runtime subscribes it,
 * and HQ's Case List page discards it on a save (`views/modules.py::_update_search_properties` keeps it
 * only for appearance `fixture` or none).
 */
function receiverUnbuilt(prompt: JsonCursor): boolean {
	const appearance = prompt.peek("appearance");
	const itemset = prompt.peek("itemset");
	const nodeset = isJsonObject(itemset) ? itemset.nodeset : undefined;
	return (
		typeof appearance === "string" &&
		appearance !== "" &&
		!(typeof nodeset === "string" && nodeset !== "")
	);
}

function canReadAddressPrompt(prompt: JsonCursor): boolean {
	const required = prompt.peek("required");
	const validations = prompt.peek("validations");
	const itemset = prompt.peek("itemset");
	return (
		typeof prompt.peek("name") === "string" &&
		isSearchAddressFieldName(String(prompt.peek("name"))) &&
		prompt.peek("is_group") !== true &&
		(prompt.peek("appearance") === "address" ||
			hasLegacyAddressInput(prompt)) &&
		(!prompt.peek("input_") || prompt.peek("input_") === "address") &&
		(!prompt.peek("receiver_expression") || receiverUnbuilt(prompt)) &&
		(!isJsonObject(required) || !required.test) &&
		(!Array.isArray(validations) || validations.length === 0) &&
		(!isJsonObject(itemset) || !itemset.nodeset)
	);
}

const PARENT_PROMPT_CLAIMS = [
	P.parentName,
	P.nestedParentName,
	P.thirdParentName,
] as const;

function relatedPromptKey(key: string) {
	const parts = key.split("/");
	const property = parts.pop();
	const [first, ...rest] = parts;
	return first &&
		property &&
		parts.every(isAdvancedCaseIndexIdentifier) &&
		isParentPathSearchProperty(property)
		? { property, first, rest, hops: parts.length }
		: undefined;
}

/** A labeled text or date prompt carried by native parent links. */
function parentPathPromptBinding(prompt: JsonCursor):
	| {
			readonly key: string;
			readonly property: string;
			readonly via: Extract<RelationPath, { kind: "ancestor" }>;
			readonly nameClaim:
				| (typeof PARENT_PROMPT_CLAIMS)[number]
				| typeof P.parentDateName
				| typeof P.nestedParentDateName
				| typeof P.thirdParentDateName
				| typeof P.fourthParentDateName
				| typeof P.fifthParentDateName;
	  }
	| undefined {
	const key = prompt.peek("name");
	if (typeof key !== "string") return undefined;
	const related = relatedPromptKey(key);
	if (
		related === undefined ||
		!isNativeRelatedSearchParameter(key) ||
		prompt.peek("exclude") === true
	)
		return undefined;
	const { property, first, rest, hops } = related;
	const widget = prompt.peek("input_");
	const nameClaim =
		widget === "date"
			? hops < 5
				? [
						P.parentDateName,
						P.nestedParentDateName,
						P.thirdParentDateName,
						P.fourthParentDateName,
					][hops - 1]
				: P.fifthParentDateName
			: !widget ||
					widget === "select1" ||
					widget === "select" ||
					widget === "checkbox"
				? PARENT_PROMPT_CLAIMS[Math.min(hops, PARENT_PROMPT_CLAIMS.length) - 1]
				: undefined;
	if (!nameClaim) return undefined;
	return {
		key,
		property,
		nameClaim,
		via: {
			kind: "ancestor",
			via: [
				{ identifier: first },
				...rest.map((identifier) => ({ identifier })),
			],
		},
	};
}

function reserveParentPromptAlias(key: string, occupied: Set<string>): string {
	const base = key.replace(/[^A-Za-z0-9_-]/gu, "_");
	let name = base;
	for (let suffix = 2; occupied.has(name); suffix++) name = `${base}_${suffix}`;
	occupied.add(name);
	return name;
}

function readPrompt(
	ctx: ReadContext,
	module: DraftModule,
	prompt: JsonCursor,
	place: HqPlace,
	defaultFilterNames: ReadonlyMap<string, readonly string[]>,
	grouped: boolean,
	group: Uuid | undefined,
	savedGroupKey: string | undefined,
	headingRefused: boolean,
	keepHiddenHint: boolean,
	suiteSources: ReadonlyMap<string, string>,
	projectService: boolean,
	storedAddressDefault: SavedSearchAddressDefault | undefined,
	addressSources: ReadonlySet<string>,
	savedPublisherNames: ReadonlySet<string>,
	receiverDuplicate: boolean,
	canonicalReceiver: string | undefined,
	occupiedNames: Set<string>,
	savedNames: ReadonlyMap<string, string>,
	blankPickers: ReadonlySet<string>,
): PromptReading | undefined {
	const stored = prompt.peek("name");
	const name = typeof stored === "string" ? stored : "";
	const exclude = prompt.peek("exclude") === true;
	const named = { name: name };
	// Each refusal is the one finding for its cause, at the key that holds it, and the reading
	// goes on: every other key of the prompt is read as it would be, or, where the refusal leaves
	// nothing to read it into, stands under that finding (`cover`), so the close names none of
	// them. A refused prompt is still a field of the provisional document (`PromptReading.refused`),
	// so the expressions of the other fields that read it bind; it keeps the search out of the
	// settle.
	// Each claimed key and the refusal it stands under, if any, so a key read only beside another can stand under its refusal.
	const claimed = new Map<string, Finding | undefined>();
	const site = (at: JsonCursor, key: string) => `${at.pointer}\u0000${key}`;
	let refused = false;
	let unreadTable: string | undefined;
	const refuseWith = (
		key: string,
		claim: Claim<"refuse">,
		at: JsonCursor = prompt,
		detail: { readonly name: string; readonly reason?: string } = named,
	): Finding => {
		const finding = manifestFindingOf(claim, place, detail);
		if (at.used(key)) {
			at.refuse(key, claim, detail);
			claimed.set(site(at, key), finding);
		} else ctx.accounting.finding(claim, place, detail);
		refused = true;
		return finding;
	};
	const unrecognizedAt = (surfaceKey: string): Finding => {
		const detail = { name: surfaceKey };
		ctx.accounting.circumstance("unrecognized", place, detail);
		refused = true;
		return circumstanceFinding("unrecognized", place, detail);
	};
	const cover = (at: JsonCursor, keys: readonly string[], by: Finding) => {
		for (const key of keys)
			if (at.used(key) && !claimed.has(site(at, key))) {
				ctx.accounting.cover({ json: at, key }, by);
				claimed.set(site(at, key), by);
			}
	};
	const refusedHere = (key: string) => claimed.has(site(prompt, key));
	// A blank `""` is the key absent: HQ's Case List page writes `receiver_expression: ""` for
	// every plain or lookup prompt and `default_value` for a multi-select one on each save
	// (`views/modules.py::_update_search_properties`), and HQ's build and Web Apps read each only
	// where it holds text (`remote_requests.py`: `if prop.default_value`; `query.js`, `receive`).
	// A blank `input_` or `appearance` is no widget: HQ's build writes neither where it is blank
	// (`remote_requests.py::build_query_prompts`: `if prop.input_`, `if prop.appearance`), so both
	// runtimes show a plain text field, and HQ's Case List page reads a plain text field
	// (`case_claim.js::_getAppearance`), whose save writes neither.
	// A `required` whose test is blank is no requirement, whatever its text: HQ's build writes no
	// `<required>` and no text for it (`remote_requests.py`, `app_strings.py`:
	// `if prop.required.test`).
	const storedRequired = prompt.peek("required");
	const requiredTest = isJsonObject(storedRequired)
		? storedRequired.test
		: undefined;
	const requires =
		prompt.used("required") &&
		requiredTest !== null &&
		requiredTest !== undefined &&
		requiredTest !== "";
	for (const [key, claim, blank] of [
		[
			"receiver_expression",
			P.blankReceiver,
			prompt.peek("receiver_expression") === "",
		],
		["default_value", P.blankDefault, prompt.peek("default_value") === ""],
		["input_", P.blankInput, prompt.peek("input_") === ""],
		["appearance", P.blankAppearance, prompt.peek("appearance") === ""],
		["required", P.blankRequiredTest, prompt.used("required") && !requires],
	] as const)
		if (blank && prompt.used(key)) {
			prompt.drop(key, claim);
			claimed.set(site(prompt, key), undefined);
			sameState(
				ctx,
				claim.entry,
				`${prompt.pointer}/${key}`,
				"list-settings-respelled",
			);
		}
	const holds = (
		key: "receiver_expression" | "default_value" | "input_" | "appearance",
	) => prompt.used(key) && prompt.peek(key) !== "";
	// Each text as HQ's build shows it in each app language (`app_strings.py`, `clean_trans` of
	// the map): a language the map lacks, or holds blank, shows another language's text.
	// Each is held as every app string is (`caseList/columns.ts::heldTextsIn`): no space at
	// either end, and a label or message blank-looking in a language beside the source's text
	// takes the source's text there.
	//
	// A text Nova's gate admits no spelling of is one finding, at its own key (`claimText`), and
	// the prompt is still read over each language's text as HQ's build shows it, so the field
	// stays in the provisional document for every expression that reads it and nothing else the
	// prompt holds is reported for that text.
	const codes = appCodes(ctx);
	const readText = (stored: unknown, role: TranslationUnitRole): PromptText =>
		promptText(ctx, stored, codes, role);
	const labelRead = readText(prompt.peek("label"), "search-input-label");
	const hintRead = readText(prompt.peek("hint"), "search-input-hint");
	const requiredRead: PromptText = requires
		? readText(
				isJsonObject(storedRequired) ? storedRequired.text : undefined,
				"search-input-required-message",
			)
		: {
				held: { texts: NO_ENTRIES, workersSeeAnother: false },
				texts: NO_ENTRIES,
			};
	const label = labelRead.texts;
	const hiddenValueOnly =
		prompt.peek("hidden") === true && !carriesWidget(prompt);
	const relatedParameter =
		!projectService && isNativeRelatedSearchParameter(name);
	const parentBinding =
		relatedParameter && !hiddenValueOnly
			? parentPathPromptBinding(prompt)
			: undefined;
	const settingsPrompt =
		!projectService && !exclude && isBuiltInSearchSetting(name);
	const literalRange =
		!projectService &&
		!exclude &&
		prompt.peek("input_") === "daterange" &&
		isLiteralRelatedDateRangeKey(name) &&
		(relatedParameter || !prompt.used("allow_blank_value"));
	const literalPropertyPrompt =
		!projectService &&
		(isNativeLiteralSearchProperty(name) ||
			literalRange ||
			(parentBinding === undefined && relatedParameter));
	const hintMap = hintRead.texts;
	const requiredMap = requiredRead.texts;
	// A key CommCare HQ reads as part of the request (a setting, a tag, an unsearched key, an
	// owner, project space or reverse-index filter, CSQL) never searches the property it names.
	if (
		projectService
			? !exclude && !isProjectSearchParameter(name)
			: name === DEFAULT_FILTER_REQUEST_KEY ||
				(!exclude && !settingsPrompt && isReservedSearchInputName(name))
	)
		refuseWith("name", P.nameReserved);
	else if (parentBinding === undefined && name.includes("'"))
		refuseWith("name", P.nameContainsApostrophe);
	else if (parentBinding === undefined && !SEARCH_INPUT_NAME_PATTERN.test(name))
		refuseWith("name", P.nameOutside);
	else if (defaultFilterNames.has(name)) {
		refuseWith("name", P.nameShared);
		// The name is a class of each default filter that shares it too, so the refusal stands at
		// each one's `property`.
		for (const pointer of defaultFilterNames.get(name) ?? [])
			ctx.accounting.findingAt(P.nameShared, place, pointer, named);
	}
	if (grouped && savedGroupKey !== undefined)
		prompt.take("group_key", P.unmatchedGroupKey, String).value;
	else if (group !== undefined || savedGroupKey !== undefined)
		prompt.take("group_key", P.groupKey, String).value;
	// A member of a heading the reading refused stands under the heading's finding
	// (`readSearchGroups`), whatever its own key.
	else if (!headingRefused && prompt.used("group_key")) {
		const key = prompt.peek("group_key");
		refuseWith(
			"group_key",
			typeof key === "string" && xmlTextIssue(key) === undefined
				? P.groupKeyOutside
				: P.groupLayout,
		);
	} else if (grouped) refuseWith("group_key", P.groupMissing);
	const address = canReadAddressPrompt(prompt);
	const inputType = editorAppearance(prompt);
	const sourceReceiver = prompt.peek("receiver_expression");
	let addressReceiver: SearchAddressReceiver | undefined;
	if (holds("receiver_expression") && receiverUnbuilt(prompt)) {
		prompt.drop("receiver_expression", P.receiverUnbuilt);
		sameState(
			ctx,
			P.receiverUnbuilt.entry,
			`${prompt.pointer}/receiver_expression`,
			"list-settings-respelled",
		);
	} else if (holds("receiver_expression")) {
		const wire = receiverSelector(canonicalReceiver ?? sourceReceiver);
		const parts = wire?.[2].split("||") ?? [];
		const events = readAddressSubscriptions(
			ctx,
			module,
			sourceReceiver,
			addressSources,
		);

		const validSource = wire !== null && addressSources.has(wire[1]);
		// A bare publisher name subscribes successfully in Web Apps, then
		// the address message reaches a receiver with no component to split.
		const topics =
			typeof sourceReceiver === "string"
				? searchAddressSubscriptionTopics(sourceReceiver)
				: [];
		const hasNativeSetup = topics.some(searchAddressSubscriptionHasWorkerSetup);
		const unstableNamespace = topics.some(
			(topic) => !searchAddressSubscriptionKeepsNamespace(topic),
		);
		const hasPublisher = topics.some((topic) =>
			[...savedPublisherNames].some((name) =>
				sameSearchAddressEvent(name, topic),
			),
		);
		const bareTopic =
			typeof sourceReceiver === "string" &&
			!sourceReceiver.includes("-") &&
			topics.some((topic) =>
				[...addressSources].some((name) => sameSearchAddressEvent(name, topic)),
			);
		if (RECEIVER_REFUSED_APPEARANCES.has(inputType))
			refuseWith("receiver_expression", P.receiverOther);
		else if (hasNativeSetup)
			refuseWith("receiver_expression", P.addressReceiverWorkerSetup);
		else if (unstableNamespace) refuseWith("receiver_expression", P.receiver);
		else if (
			!hasPublisher &&
			typeof sourceReceiver === "string" &&
			sourceReceiver !== "" &&
			!sourceReceiver.includes("\0") &&
			topics.every(
				(topic) =>
					!Object.hasOwn(Object.prototype, searchAddressEventType(topic)),
			) &&
			(wire === null || events !== undefined) &&
			!UNMATCHED_ADDRESS_TOPIC_PATTERN.test(sourceReceiver)
		) {
			prompt.take("receiver_expression", P.addressReceiverDormant, String)
				.value;
			addressReceiver = {
				kind: "dormant-subscription",
				selector: sourceReceiver,
			};
		} else if (events !== undefined) {
			prompt.take("receiver_expression", P.addressReceiverEvents, String).value;
			addressReceiver = events;
		} else if (
			wire !== null &&
			addressSources.has(wire[1]) &&
			Object.hasOwn(Object.prototype, wire[2]) &&
			inputType === "" &&
			!prompt.peek("input_")
		) {
			refuseWith("receiver_expression", P.addressReceiverReservedComponent);
		} else if (
			wire !== null &&
			addressSources.has(wire[1]) &&
			isSearchAddressClearComponent(wire[2]) &&
			inputType === "" &&
			!prompt.peek("input_")
		) {
			prompt.take("receiver_expression", P.addressReceiverClearsText, String)
				.value;
			addressReceiver = {
				kind: "address-clear",
				source: ctx.input.resolver.uuidOf(
					externalKey.searchInput(module.uniqueId, wire[1]),
				),
				component: wire[2],
				...(wire[3] !== undefined && {
					suffix: wire[3],
				}),
			};
		} else if (bareTopic)
			refuseWith("receiver_expression", P.addressReceiverNoComponent);
		else if (
			wire === null &&
			typeof sourceReceiver === "string" &&
			UNMATCHED_ADDRESS_TOPIC_PATTERN.test(sourceReceiver) &&
			!hasPublisher
		) {
			prompt.take(
				"receiver_expression",
				P.addressReceiverUnmatchedTopic,
				String,
			).value;
			addressReceiver = { kind: "unsubscribed-topic", topic: sourceReceiver };
		} else if (
			wire === null ||
			(validSource && searchAddressPartsReachInheritedValue(parts))
		)
			refuseWith("receiver_expression", P.receiver);
		else {
			const claim = receiverDuplicate
				? P.addressReceiverDuplicate
				: canonicalReceiver !== undefined
					? P.addressReceiverSuffix
					: validSource && prompt.peek("input_") === "select1"
						? P.addressReceiverSingle
						: P.addressReceiver;
			prompt.take("receiver_expression", claim, String).value;
			if (canonicalReceiver !== undefined)
				sameState(
					ctx,
					claim.entry,
					`${prompt.pointer}/receiver_expression`,
					"search-address-receiver-suffix-removed",
				);
			addressReceiver = {
				kind: "unsubscribed",
				topic: wire[1],
				fields: wire[2],
				...(wire[3] !== undefined && { suffix: wire[3] }),
			};
		}
	}
	const hidden = prompt.peek("hidden") === true;
	const checked = requires || prompt.used("validations");
	const appearance = prompt.peek("appearance");
	const input = prompt.peek("input_");
	// HQ's build writes a stored `input_` over the `input="address"` an address appearance gives
	// the prompt, and writes no `appearance` for it (`remote_requests.py::build_query_prompts`):
	// beside any `input_` but `address`, the suite holds the prompt the `input_` alone gives, less
	// a `receiver_expression` without a choice list (`receiverUnbuilt`, which drops it), so no
	// runtime shows an address field and the appearance is read as nothing. HQ's Case List page shows a
	// date, date range or checkbox input over it (`case_claim.js::_getAppearance` tests those last)
	// and an address field over a selection, which only an app's source can hold: the page's save
	// of an address field keeps no `input_` and no choice list (`views/modules.py::_update_search_properties`).
	const inputOverAddress =
		typeof input === "string" && input !== "" && input !== "address";
	// A hidden prompt with no widget that leaves its key out of the request is a value the search
	// never matches by its name, Nova's hidden arm; any other hidden prompt is a Search field Web
	// Apps does not draw (`hidden: true`), read as a shown one is. A hidden prompt Nova cannot hold
	// is read as a Hidden Value, and each key whose meaning the refusal names (its checks, its
	// widget, `exclude`) stands under the refusal's finding.
	const widget = carriesWidget(prompt);
	const hiddenArm =
		hidden &&
		(exclude || projectService || settingsPrompt || literalPropertyPrompt) &&
		!widget;
	let hiddenRefused = false;
	let addressRefused: Finding | undefined;
	const allowsBlank = prompt.used("allow_blank_value");
	// An `owner_id` prompt without `exclude` reaches HQ as the owner filter, which refuses any
	// second value (`case_search/models.py::SearchCriteria._validate_multiple_terms`), so a ticked
	// box beside an answer stops the search ("Multiple values are only supported for simple text
	// and range searches"), while the box alone searches every owner. A shown prompt has its own
	// box. A hidden one sends its blank only where an address picker's box ticks it and it draws
	// again, which only a prompt with choices does (`hiddenSearchFieldSendsBlank`): Web Apps ticks
	// every prompt whose receive topic is the picker's name (`query.js::toggleBlankSearch`).
	const ownItemset = prompt.peek("itemset");
	const blankReachesHidden =
		isJsonObject(ownItemset) &&
		typeof ownItemset.nodeset === "string" &&
		ownItemset.nodeset !== "" &&
		typeof sourceReceiver === "string" &&
		blankPickers.has(sourceReceiver.split("-", 1)[0] ?? "");
	if (
		allowsBlank &&
		!address &&
		(!hidden || blankReachesHidden) &&
		!exclude &&
		name === "owner_id"
	)
		refuseWith("allow_blank_value", P.allowBlankOwner);
	if (hidden && checked) {
		hiddenRefused = true;
		cover(
			prompt,
			[
				"exclude",
				"input_",
				"itemset",
				"appearance",
				"validations",
				...(requires ? ["required"] : []),
			],
			refuseWith("hidden", P.hiddenChecked),
		);
	} else if (appearance === "address" && !inputOverAddress && !address) {
		// A field whose name Nova refuses is no field Nova holds, so its address appearance stands
		// under that refusal; Web Apps cannot attach the picker to a name that is no plain CSS
		// identifier, a leading digit's own entry.
		const nameRefusal = claimed.get(site(prompt, "name"));
		if (checked) addressRefused = refuseWith("appearance", P.addressRequired);
		else if (/^[0-9]/.test(name))
			addressRefused = refuseWith("appearance", P.addressLeadingDigit);
		else if (!isSearchAddressPickerSelectable(name))
			addressRefused = refuseWith("appearance", P.addressNameOutsideSelector);
		else if (nameRefusal !== undefined) {
			addressRefused = nameRefusal;
			cover(prompt, ["appearance"], nameRefusal);
		} else addressRefused = refuseWith("appearance", P.address);
		// HQ's build writes a choice list beside `input="address"`, which the refused field's finding names.
		const storedItemset = prompt.peek("itemset");
		if (isJsonObject(storedItemset) && storedItemset.nodeset)
			cover(prompt, ["itemset"], addressRefused);
	}
	const validations = prompt.peek("validations");
	// An address field's checks are the address finding's, which names them: HQ's Case List page
	// blanks every check of an address field on a save (`case_claim.js::_getProperties`).
	if (!hiddenRefused && Array.isArray(validations) && validations.length > 1) {
		if (addressRefused !== undefined)
			cover(prompt, ["validations"], addressRefused);
		else refuseWith("validations", P.validationsLater);
	}
	// A check whose message is blank in every language (a language with no text shows another's,
	// `shownTexts`, so the source's is blank only where every one is): HQ's build writes a blank
	// text for a requirement (`app_strings.py`, `clean_trans` of the map), which Nova holds as a
	// requirement with no message (`noMessage`), and no text for a validation
	// (`remote_requests.py`: `if validation.has_text`), whose worker reads Core's own sentence,
	// which Nova holds as a check with no message of its own.
	const requiredBlank =
		requires &&
		requiredRead.held !== undefined &&
		sourceText(ctx, requiredMap) === "";
	const storedValidation = Array.isArray(validations)
		? validations[0]
		: undefined;
	const validationRead = isJsonObject(storedValidation)
		? readText(storedValidation.text, "search-input-validation-message")
		: undefined;
	const validation = readValidation(
		ctx,
		storedValidation,
		validationRead?.texts ?? NO_ENTRIES,
	);
	const validationBlank =
		validation?.kind === "checked" &&
		validationRead?.held !== undefined &&
		sourceText(ctx, validation.messages) === "";
	// HQ builds a check's text wherever any value of its map is a nonempty string, the app's
	// languages or not (`models/base.py::has_text`: `any(self.text.values())`), so a check blank
	// in every language the app has, beside text under a language it no longer has, shows the
	// worker a blank message, where Nova's publish of a check with no message shows Core's own
	// sentence: the worker reads another message after the next publish.
	const validationShownBlank =
		validationBlank &&
		isJsonObject(storedValidation) &&
		isJsonObject(storedValidation.text) &&
		Object.values(storedValidation.text).some(
			(value) => typeof value === "string" && value !== "",
		);
	const readsRequired = requires && !hiddenRefused && !refusedHere("required");
	const readsValidation = !hiddenRefused && !refusedHere("validations");

	let type: PromptReading["type"] =
		hiddenArm || hiddenRefused ? "hidden" : "text";
	// The hidden arm reads no widget, so an appearance that gives none is dropped here, as the
	// widget block drops it on a shown field.
	if (
		hiddenArm &&
		!hiddenRefused &&
		typeof appearance === "string" &&
		appearance !== ""
	)
		prompt.drop("appearance", P.appearanceOther);
	let options: OrdinarySearchInputOptions | undefined;
	let optionsFilterText: string | undefined;
	let itemsetCursor: JsonCursor | undefined;
	const queriedChoices: {
		readonly slot:
			| "search_choice_rows"
			| "search_choice_label"
			| "search_choice_value"
			| "search_choice_sort";
		readonly key: "nodeset" | "label" | "value" | "sort";
		readonly text: string;
		readonly cursor: JsonCursor;
	}[] = [];
	if (type !== "hidden") {
		if (input === "date") {
			prompt.take("input_", exclude ? P.date : P.dateBare, String).value;
			type = "date";
		} else if (input === "daterange") {
			prompt.take("input_", P.dateRange, String).value;
			type = "date-range";
		} else if (
			input === "select1" ||
			input === "select" ||
			input === "checkbox"
		) {
			const widget =
				input === "select1"
					? P.select1
					: input === "checkbox"
						? P.checkbox
						: P.select;
			const binding =
				input === "select1"
					? P.itemset
					: input === "checkbox"
						? P.itemsetCheckbox
						: P.itemsetMulti;
			const itemset = prompt.peek("itemset");
			const instance = isJsonObject(itemset) ? itemset.instance_id : undefined;
			// The scheme HQ's build checks, where the itemset names an instance
			// (`helpers/validators.py::validate_search_config`: `instance_id.split(':', 1)[0]`).
			const scheme =
				typeof instance === "string" && instance !== ""
					? instance.split(":")[0]
					: undefined;
			const source = isJsonObject(itemset)
				? itemsetSource(itemset.nodeset, suiteSources)
				: undefined;
			// The instance HQ's Case List page shows the field's table by (`case_claim.js::itemsetModel`:
			// `lookupTableNodeset` reads `instance_id`), which neither runtime reads: HQ's build writes
			// the nodeset alone (`remote_requests.py::build_query_prompts`) and declares each instance
			// the nodeset reads (`post_process/instances.py`). The editor can name a different
			// table from the one a worker reads.
			const namesSource =
				source !== undefined && instance === `item-list:${source.tag}`;
			const caseType = module.module.caseType;
			const editorTag =
				typeof instance === "string" && scheme === "item-list"
					? instance.slice("item-list:".length)
					: undefined;
			const editorTable = editorTag
				? ctx.input.lookup.table(editorTag)
				: undefined;
			const caseNamesNodeset = isJsonObject(itemset)
				? itemset.nodeset
				: undefined;
			const caseNamesStatus =
				input === "select1" &&
				module.docType === "Module" &&
				!projectService &&
				!prompt.peek("receiver_expression") &&
				caseType !== undefined &&
				editorTable !== undefined &&
				isJsonObject(itemset) &&
				typeof caseNamesNodeset === "string" &&
				itemset.value === "case_name" &&
				itemset.label === "case_name" &&
				itemset.sort === "case_name"
					? (["open", "closed"] as const).find((status) =>
							sameXPathText(
								caseNamesNodeset,
								serializeWire(restoredCaseNameSearchNodeset(caseType, status), {
									target: "suite",
								}).text,
							),
						)
					: undefined;

			const readInstanceElsewhere = (cursor: JsonCursor) => {
				cursor.drop("instance_id", P.itemsetInstanceElsewhere);
				if (scheme === "item-list")
					ctx.accounting.claimEntry(
						{ json: cursor, key: "instance_id" },
						"expressions-and-data/item-list-tag-read-through-nova-s-typed-lookup-carriers",
						"instance-scheme:item-list",
						place,
					);
				sameState(
					ctx,
					P.itemsetInstanceElsewhere.entry,
					`${cursor.pointer}/instance_id`,
					"list-settings-respelled",
				);
			};
			const ITEMSET_KEYS = [
				"instance_id",
				"nodeset",
				"label",
				"value",
				"sort",
			] as const;
			if (
				caseNamesStatus !== undefined &&
				caseType !== undefined &&
				editorTable !== undefined
			) {
				const claims = RESTORED_CASE_NAME_CLAIMS[caseNamesStatus];
				const cursor = prompt.object("itemset", "Itemset", claims.itemset);
				prompt.take("input_", claims.input, String).value;
				cursor.take("instance_id", claims.table, String).value;
				cursor.take("nodeset", claims.nodeset, String).value;
				cursor.take("label", claims.label, String).value;
				cursor.take("value", claims.value, String).value;
				cursor.take("sort", claims.sort, String).value;
				ctx.accounting.claimEntry(
					{ json: cursor, key: "instance_id" },
					"expressions-and-data/item-list-tag-read-through-nova-s-typed-lookup-carriers",
					"instance-scheme:item-list",
					place,
				);
				type = "select";
				options = {
					kind: "restored-case-names",
					caseType,
					tableId: editorTable.tableId as LookupTableId,
					...(caseNamesStatus === "closed" && { status: "closed" }),
				};
			} else if (scheme === "commcare-reports")
				cover(prompt, ["itemset"], refuseWith("input_", P.reports));
			else if (itemset === undefined)
				cover(
					prompt,
					["input_"],
					refuseWith("itemset", P.itemsetMissingEditorBinding),
				);
			else if (!isJsonObject(itemset))
				cover(
					prompt,
					["input_", "itemset"],
					unrecognizedAt("schema:CaseSearchProperty.itemset"),
				);
			else {
				const cursor = prompt.object("itemset", "Itemset", binding);
				const parsedLabel = parse(itemset.label, true);
				const translationLabel =
					typeof itemset.label === "string" &&
					parsedLabel?.kind === "call" &&
					parsedLabel.name === "jr:itext" &&
					parsedLabel.args.length === 1
						? itemset.label.slice(
								parsedLabel.args[0].from,
								parsedLabel.args[0].to,
							)
						: undefined;
				const label = lookupReadPath(itemset.label, "stored-xml");
				const value = lookupReadPath(itemset.value, "stored-xml");
				const sortText = itemset.sort;
				const sort =
					typeof sortText === "string" && sortText !== ""
						? lookupReadPath(sortText, "stored-xml")
						: undefined;
				// Keep an explicitly named editor table even when workers select
				// rows from another source. If the editor has none, only the root
				// of the rows path itself can identify the table.
				const queryTag =
					editorTag || source?.tag || itemsetTableTag(itemset.nodeset);
				const needsQuery =
					source === undefined ||
					(!namesSource && editorTable !== undefined) ||
					label === undefined ||
					value === undefined ||
					sort === undefined;
				const table =
					source === undefined || source.undiscovered
						? undefined
						: ctx.input.lookup.table(source.tag);
				const valueColumn =
					value === undefined || !table
						? undefined
						: bindLookupRead(value, table);
				const labelColumn =
					label === undefined || !table
						? undefined
						: bindLookupRead(label, table);
				const sortColumn =
					sort === undefined || !table
						? undefined
						: bindLookupRead(sort, table);
				const selectedColumn =
					source === undefined
						? lookupItemsetColumn(itemset.nodeset, suiteSources)
						: undefined;
				const selectionTable =
					selectedColumn && !selectedColumn.undiscovered
						? ctx.input.lookup.table(selectedColumn.tag)
						: undefined;
				const absentColumn =
					selectedColumn &&
					selectionTable &&
					selectionTable.column(selectedColumn.column) === undefined
						? selectedColumn.column
						: undefined;
				const bindingSyntax = {
					nodeset: parse(itemset.nodeset, true),
					label:
						parsedLabel?.kind === "call" && translationLabel !== undefined
							? parsedLabel.args[0]
							: parsedLabel,
					value: parse(itemset.value, true),
					sort: parse(itemset.sort, true),
				};
				const parentBindings = [
					["nodeset", P.itemsetParentPathNodeset],
					["label", P.itemsetParentPathLabel],
					["value", P.itemsetParentPathValue],
					["sort", P.itemsetParentPathSort],
				] as const;
				const parentBinding = parentBindings.find(([key]) =>
					itemsetBindingClimbs(bindingSyntax[key]),
				);
				const choiceBindings = [
					["nodeset", P.itemsetUnknownAnswersNodeset],
					["label", P.itemsetUnknownAnswersLabel],
					["value", P.itemsetUnknownAnswersValue],
					["sort", P.itemsetUnknownAnswersSort],
				] as const;
				const namedResults = sourceFactories(ctx.input).namedResults;
				// ItemSetParsingUtils binds paths, even when the editor table
				// itself still needs to be fetched. A calculation standing in
				// for a path fails independently of the table's columns.
				const calculation = choiceBindings.find(([key]) => {
					const syntax = bindingSyntax[key];
					return (
						syntax?.kind === "binary" ||
						syntax?.kind === "negative" ||
						syntax?.kind === "string" ||
						syntax?.kind === "number" ||
						syntax?.kind === "call"
					);
				});
				const unknownAnswers = choiceBindings.find(([key]) => {
					const syntax = bindingSyntax[key];
					return (
						syntax !== undefined &&
						[...instanceIdsIn(syntax)].some(
							(id) =>
								id.startsWith("search-input:results:") &&
								id !== "search-input:results:inline" &&
								!namedResults.has(id.slice("search-input:".length)),
						)
					);
				});
				const nameRefusal = source?.undiscovered
					? undiscoveredLookupName(source.tag)
					: table === undefined || source === undefined
						? undefined
						: (lookupNameRefusal(source.tag, "search_input_options", "tag") ??
							[
								{ read: label, bound: labelColumn },
								{ read: value, bound: valueColumn },
								{ read: sort, bound: sortColumn },
							].flatMap(({ read, bound }) => {
								if (read === undefined || bound === undefined) return [];
								return lookupReadNames(read).flatMap((name) => {
									const refusal = lookupNameRefusal(
										name,
										"search_input_options",
										"column",
									);
									return refusal === undefined ? [] : [refusal];
								});
							})[0]);
				if (nameRefusal !== undefined) {
					const raised = refuseWith("nodeset", nameRefusal.claim, cursor, {
						name: nameRefusal.name,
					});
					cover(cursor, ITEMSET_KEYS, raised);
					cover(prompt, ["input_"], raised);
				} else if (scheme !== undefined && scheme !== "item-list") {
					// An instance of another scheme, which HQ's build refuses.
					const raised = refuseWith("instance_id", P.itemsetScheme, cursor);
					cover(cursor, ITEMSET_KEYS, raised);
					cover(prompt, ["input_"], raised);
				} else if (unknownAnswers !== undefined) {
					const [key, claim] = unknownAnswers;
					const raised = refuseWith(key, claim, cursor, named);
					cover(cursor, ITEMSET_KEYS, raised);
					cover(prompt, ["input_"], raised);
				} else if (translationLabel?.includes(")")) {
					const raised = refuseWith(
						"label",
						P.itemsetTranslationEndsEarly,
						cursor,
						named,
					);
					cover(cursor, ITEMSET_KEYS, raised);
					cover(prompt, ["input_"], raised);
				} else if (parentBinding !== undefined) {
					const [key, claim] = parentBinding;
					const raised = refuseWith(key, claim, cursor, { name: key });
					cover(cursor, ITEMSET_KEYS, raised);
					cover(prompt, ["input_"], raised);
				} else if (lookupItemsetWithWildcardRoot(parse(itemset.nodeset))) {
					const raised = refuseWith(
						"nodeset",
						P.itemsetWildcardRoot,
						cursor,
						named,
					);
					cover(cursor, ITEMSET_KEYS, raised);
					cover(prompt, ["input_"], raised);
				} else if (absentColumn !== undefined) {
					const raised = refuseWith(
						"nodeset",
						P.itemsetMissingLookupColumn,
						cursor,
						{ name: absentColumn },
					);
					cover(cursor, ITEMSET_KEYS, raised);
					cover(prompt, ["input_"], raised);
				} else if (calculation !== undefined) {
					const raised = refuseWith(calculation[0], P.itemsetColumn, cursor, {
						...named,
						reason: "parse:invalid-lookup-selector",
					});
					cover(cursor, ITEMSET_KEYS, raised);
					cover(prompt, ["input_"], raised);
				} else if (
					typeof itemset.nodeset !== "string" ||
					!itemset.nodeset ||
					typeof itemset.label !== "string" ||
					!itemset.label ||
					typeof itemset.value !== "string" ||
					!itemset.value ||
					typeof itemset.sort !== "string" ||
					!itemset.sort ||
					!queryTag
				) {
					// The editor save requires all five bindings (modules.py::_get_itemset).
					// In particular Core preserves source order without a sort binding,
					// so filling in a label sort could change the choices workers see.
					const raised = refuseWith(
						"nodeset",
						input !== "checkbox" &&
							isCaseRowsItemsetWithoutEditorSource(itemset)
							? P.caseItemsetMissingEditorSource
							: P.itemsetMissingEditorBinding,
						cursor,
					);
					cover(cursor, ITEMSET_KEYS, raised);
					cover(prompt, ["input_"], raised);
				} else if (needsQuery) {
					prompt.take("input_", widget, String).value;
					const queryTable = editorTag
						? editorTable
						: ctx.input.lookup.table(queryTag);
					if (queryTable === undefined) {
						// As for column-based choices, project data settles the missing table.
						for (const key of ITEMSET_KEYS)
							cursor.handOff(key, "lookup-table-read", queryTag);
						ctx.facts.unreadTables.push({ tag: queryTag, place });
						unreadTable = queryTag;
						refused = true;
					} else {
						const tableId = queryTable.tableId as LookupTableId;
						if (editorTag) {
							cursor.take("instance_id", P.queriedTable, String).value;
							ctx.accounting.claimEntry(
								{ json: cursor, key: "instance_id" },
								"expressions-and-data/item-list-tag-read-through-nova-s-typed-lookup-carriers",
								"instance-scheme:item-list",
								place,
							);
						} else readInstanceElsewhere(cursor);
						type =
							input === "select1"
								? "select"
								: input === "checkbox"
									? "checkboxes"
									: "multi-select";
						if (translationLabel !== undefined && type !== "multi-select")
							ctx.searchTranslationLabels.push({ itemset: cursor, place });
						options = {
							kind: "query",
							tableId,
							...(translationLabel !== undefined && {
								labelAsTranslationId: true as const,
							}),
							rows: { kind: "table-rows", tableId, where: [] },
							rowLabel: { kind: "term", term: { kind: "choice-row-node" } },
							rowValue: { kind: "term", term: { kind: "choice-row-node" } },
							rowSort: { kind: "term", term: { kind: "choice-row-node" } },
						};
						queriedChoices.push(
							{
								slot: "search_choice_rows",
								key: "nodeset",
								text: itemset.nodeset,
								cursor,
							},
							{
								slot: "search_choice_label",
								key: "label",
								text: translationLabel ?? itemset.label,
								cursor,
							},
							{
								slot: "search_choice_value",
								key: "value",
								text: itemset.value,
								cursor,
							},
							{
								slot: "search_choice_sort",
								key: "sort",
								text: itemset.sort,
								cursor,
							},
						);
					}
				} else if (table === undefined) {
					// Project data's lookup table rules settle the read (`unreadTables`); the prompt's
					// other keys are what Nova holds of a field over a table.
					if (namesSource)
						cursor.handOff("instance_id", "lookup-table-read", source.tag);
					else readInstanceElsewhere(cursor);
					ctx.facts.unreadTables.push({ tag: source.tag, place });
					unreadTable = source.tag;
					refused = true;
					prompt.take("input_", widget, String).value;
					cursor.take("nodeset", P.itemsetNodeset, String).value;
					cursor.take("label", P.itemsetLabel, String).value;
					cursor.take("value", P.itemsetValue, String).value;
					cursor.take("sort", P.itemsetSort, String).value;
				} else if (
					valueColumn === undefined ||
					labelColumn === undefined ||
					sortColumn === undefined
				) {
					// A ref to a column the table lacks reads blank for every choice on a device; the
					// one finding stands at the first such ref.
					const raised = refuseWith(
						valueColumn === undefined
							? "value"
							: labelColumn === undefined
								? "label"
								: "sort",
						P.itemsetColumn,
						cursor,
						// The form parser's reason for a read of a column the table lacks, so a reader of
						// the account can tell a read of the Project's data that is not there.
						{ ...named, reason: "parse:unknown-column" },
					);
					cover(cursor, ITEMSET_KEYS, raised);
					cover(prompt, ["input_"], raised);
				} else {
					prompt.take("input_", widget, String).value;
					itemsetCursor = cursor;
					if (namesSource) {
						cursor.take("instance_id", P.itemsetInstance, String).value;
						// The table the field's choices read, through Nova's typed carrier.
						ctx.accounting.claimEntry(
							{ json: cursor, key: "instance_id" },
							"expressions-and-data/item-list-tag-read-through-nova-s-typed-lookup-carriers",
							"instance-scheme:item-list",
							place,
						);
					} else readInstanceElsewhere(cursor);
					// A filter's claim on the nodeset is the expression stage's, by the registration below.
					if (source.filter === undefined)
						cursor.take("nodeset", P.itemsetNodeset, String).value;
					cursor.take(
						"label",
						typeof labelColumn === "string"
							? P.itemsetLabel
							: P.itemsetRichLabel,
						String,
					).value;
					cursor.take(
						"value",
						typeof valueColumn === "string"
							? P.itemsetValue
							: P.itemsetRichValue,
						String,
					).value;
					cursor.take(
						"sort",
						typeof sortColumn === "string" ? P.itemsetSort : P.itemsetRichSort,
						String,
					).value;
					type =
						input === "select1"
							? "select"
							: input === "checkbox"
								? "checkboxes"
								: "multi-select";
					options = {
						kind: "lookup",
						tableId: table.tableId as LookupTableId,
						valueColumnId: valueColumn,
						labelColumnId: labelColumn,
						// The label column is the order a field with no sort column of its own prints
						// (`searchInputLookupSortColumnId`), and a document holds that order as no sort
						// column (`withCanonicalSearchInputOptions`).
						...(!sameLookupRead(sortColumn, labelColumn) && {
							sortColumnId: sortColumn,
						}),
					};
					optionsFilterText = source.filter;
					if (optionsFilterText !== undefined)
						options.filter = pendingPlaceholder("condition");
				}
			}
		} else if (input === "address") {
			if (address) {
				const legacy = hasLegacyAddressInput(prompt);
				if (legacy) prompt.take("input_", P.legacyAddressPicker, String).value;
				else prompt.take("input_", P.addressDuplicateInput, String).value;
				sameState(
					ctx,
					(legacy ? P.legacyAddressPicker : P.addressDuplicateInput).entry,
					`${prompt.pointer}/input_`,
					"list-settings-respelled",
				);
			} else if (addressRefused !== undefined) {
				cover(prompt, ["input_", "itemset"], addressRefused);
			} else {
				cover(prompt, ["itemset"], refuseWith("input_", P.inputAddress));
			}
		} else if (input === undefined || input === null)
			prompt.takeDefault("input_", P.text);
		else if (input !== "")
			cover(prompt, ["itemset"], refuseWith("input_", P.inputUnnamed));
		// An appearance only dresses the widget its input type gives: beside an input type Nova
		// refuses it is no field Nova holds, so it stands under that refusal rather than claim a
		// barcode scan (Android's scanner callout) or a respelled address for a field that is not
		// there.
		const widgetRefusal = claimed.get(site(prompt, "input_"));
		if (
			widgetRefusal !== undefined &&
			typeof appearance === "string" &&
			appearance !== ""
		)
			cover(prompt, ["appearance"], widgetRefusal);
		if (!refusedHere("appearance")) {
			if (address) {
				if (!hasLegacyAddressInput(prompt)) {
					prompt.take("appearance", P.addressPicker, String).value;
					ctx.accounting.claimEntry(
						{ json: prompt, key: "appearance" },
						P.addressPicker.entry,
						"prompt-appearance:address",
						place,
					);
				}
				type = "address";
			} else if (appearance === "barcode_scan" && type === "text") {
				prompt.take("appearance", P.barcode, String).value;
				type = "barcode";
			} else if (
				appearance === "barcode_scan" &&
				typeof input === "string" &&
				BARCODE_UNREAD_INPUTS.has(input)
			) {
				// HQ's build writes the input type and the appearance beside it, and no runtime reads
				// the appearance there: Android draws its scanner only on a prompt with no `input`
				// (`QueryRequestUiController.kt::setUpBarCodeScanButton`), and Web Apps receives no
				// prompt appearance (Formplayer's `QueryResponseBean`). HQ's Case List page shows the
				// input type over it and its save writes no appearance.
				prompt.drop("appearance", P.barcodeUnderInput);
				sameState(
					ctx,
					P.barcodeUnderInput.entry,
					`${prompt.pointer}/appearance`,
					"list-settings-respelled",
				);
			} else if (appearance === "address" && inputOverAddress) {
				prompt.drop("appearance", P.addressUnderInput);
				sameState(
					ctx,
					P.addressUnderInput.entry,
					`${prompt.pointer}/appearance`,
					"list-settings-respelled",
				);
			} else if (typeof appearance === "string" && appearance !== "")
				prompt.drop("appearance", P.appearanceOther);
		}
		if (!refusedHere("name")) {
			// A prompt without `exclude` matches the case property of its own name. A bare name is
			// held as Nova's property or, outside its catalog, as the literal key HQ matches
			// (`_x`, `date-opened`, `@status`). A path HQ's search reads as no related property is
			// refused: HQ places the key before `= "<answer>"` and compiles it
			// (`case_search/utils.py::CaseSearchQueryBuilder._get_query`), which stops the search
			// for any answer unless the key itself joins conditions with `and` or `or`, or is one
			// `subcase-count` call the answer gives the count of.
			if (
				!projectService &&
				!exclude &&
				!address &&
				!literalPropertyPrompt &&
				parentBinding === undefined &&
				!ATTRIBUTE_PROMPT_NAMES.has(name) &&
				!authoredCasePropertyNameSchema.safeParse(name).success
			)
				refuseWith(
					"name",
					!name.includes("/")
						? P.nameOutside
						: searchKeyJoinsConditions(name)
							? P.relatedNameConditions
							: searchKeyCountsRelatedRecords(name)
								? P.relatedNameCount
								: P.relatedNameUnread,
				);
		}
	}

	const uuid = ctx.accounting.identity(
		ctx.identities.claim(
			externalKey.searchInput(module.uniqueId, name),
			`${module.uniqueId}/search/${name}`,
		),
		place,
		"schema:CaseSearchProperty.name",
	);
	if (uuid === undefined) return undefined;
	if (!refusedHere("name")) {
		prompt.take(
			"name",
			parentBinding !== undefined
				? parentBinding.nameClaim
				: literalRange
					? P.relatedDateRange
					: !projectService && !exclude && ATTRIBUTE_PROMPT_NAMES.has(name)
						? P.nameAttribute
						: P.name,
			String,
		).value;
		if (!projectService && name === "owner_id" && exclude)
			ctx.accounting.claimEntry(
				{ json: prompt, key: "name" },
				P.ownerKey.entry,
				"csql-key:owner_id",
				place,
			);
	}
	// A hidden field without a starting value is held as one with none: Web Apps holds it blank,
	// and Android, which shows it, seeds no answer for it
	// (`RemoteQuerySessionManager.initUserAnswers`).
	const storedDefault = prompt.peek("default_value");
	const hiddenWithValue =
		hidden && typeof storedDefault === "string" && storedDefault.trim() !== "";
	if (!hiddenRefused) {
		if (exclude && hiddenArm)
			prompt.take(
				"exclude",
				hiddenWithValue ? P.hiddenExclude : P.hiddenNoDefaultExclude,
				Boolean,
			).value;
		else if (exclude) prompt.take("exclude", P.exclude, Boolean).value;
		if (hiddenArm)
			prompt.take(
				"hidden",
				hiddenWithValue ? P.hiddenValue : P.hiddenNoDefault,
				Boolean,
			).value;
		else if (hidden)
			prompt.take(
				"hidden",
				widget ? P.hiddenWidget : P.hiddenNoExclude,
				Boolean,
			).value;
	}
	const allowBlank =
		allowsBlank &&
		!refusedHere("allow_blank_value") &&
		prompt.take(
			"allow_blank_value",
			hidden ? P.allowBlankHidden : P.allowBlank,
			Boolean,
		).value === true;

	// A text map spelled other than as the build shows it prints the same text, and the first
	// publish writes it as shown.
	const respelled = (
		at: JsonCursor,
		key: string,
		entry: string,
		read: HeldTexts | undefined,
	) => {
		if (
			read !== undefined &&
			at.used(key) &&
			(read.workersSeeAnother ||
				!spelledAsShown(at.peek(key), read.texts, codes))
		)
			recordTextRewrite(
				ctx,
				{ entry, path: `${at.pointer}/${key}` },
				"list-settings-respelled",
				read.workersSeeAnother,
			);
	};
	claimText(prompt, "label", P.label, labelRead);
	respelled(prompt, "label", P.label.entry, labelRead.held);
	// The hidden row itself does not show its hint. Keep the text when the
	// same locale key also supplies a caption elsewhere in the Search screen.
	const storedHint = prompt.peek("hint");
	if (
		hidden &&
		!keepHiddenHint &&
		hintRead.held !== undefined &&
		!(
			isJsonObject(storedHint) &&
			Object.values(storedHint).some(
				(text) => typeof text === "string" && text.includes("\r"),
			)
		)
	) {
		if (prompt.used("hint")) {
			prompt.drop("hint", P.hiddenHint);
			sameState(
				ctx,
				P.hiddenHint.entry,
				`${prompt.pointer}/hint`,
				"list-settings-respelled",
			);
		}
	} else {
		claimText(prompt, "hint", P.hint, hintRead);
		respelled(prompt, "hint", P.hint.entry, hintRead.held);
	}
	const registration = (
		slot:
			| "search_input_default"
			| "search_input_required_when"
			| "search_input_validation_rule"
			| "search_input_options"
			| "search_choice_rows"
			| "search_choice_label"
			| "search_choice_value"
			| "search_choice_sort"
			| "search_input_hidden_value",
		text: string,
		at: { json: JsonCursor; key: string },
		interpolation: "none" | "no-case" | "no-dots",
		key: string,
		deferCheck = false,
	): PendingExpression => {
		// HQ interpolates the stored condition whole, a rule's runtime guard too.
		const stored = at.json.peek(at.key);
		// HQ discovers instances in the nodeset but skips the three projections.
		// A reference absent from the known prompt declarations needs a witness
		// from the working suite, which can declare it elsewhere on that entry.
		const selection =
			isSearchChoiceSlot(slot) && slot !== "search_choice_rows"
				? parse(text, true)
				: undefined;
		const choiceScope =
			selection &&
			instanceIdsIn(selection).some(
				(id) => isSearchChoiceFixture(id) && !suiteSources.has(id),
			)
				? [suiteSearchScope(module.index)]
				: undefined;
		const choiceSources =
			choiceScope &&
			intersectObservedSuiteSources(ctx.input.suiteDetails, choiceScope);
		return {
			ref: {
				entity: "module",
				uuid: module.uuid,
				slot,
				member: { searchInputUuid: uuid },
			},
			text,
			mode: { target: "hq-json", interpolation },
			suiteSources,
			...(choiceScope && { suiteNavigation: choiceScope }),
			...(choiceSources && {
				navigationSources: choiceSources,
				lookupUsesDeclaredInstances: true as const,
			}),
			place,
			key,
			...(deferCheck && {
				deferRefusal: true as const,
				deferClaims: true as const,
			}),
			...(interpolation !== "none" &&
				typeof stored === "string" &&
				stored !== text && { slotText: stored }),
		};
	};
	const register = (...args: Parameters<typeof registration>) =>
		ctx.pending.register(registration(...args), args[2]);
	if (storedAddressDefault !== undefined)
		prompt.take("default_value", P.addressStoredDefault, String).value;
	const defaultText = prompt.peek("default_value");
	const hasDefault =
		storedAddressDefault === undefined &&
		holds("default_value") &&
		!refusedHere("default_value") &&
		typeof defaultText === "string" &&
		defaultText.trim() !== "";
	const defaultIndex = hasDefault
		? register(
				type === "hidden"
					? "search_input_hidden_value"
					: "search_input_default",
				defaultText,
				{ json: prompt, key: "default_value" },
				"none",
				"schema:CaseSearchProperty.default_value",
			)
		: undefined;
	let requiredWhen: number | undefined;
	let required: { message?: string; noMessage?: true } | undefined;
	if (readsRequired) {
		const assertion = prompt.object("required", "Assertion", P.required);
		const test = assertion.peek("test");
		const textClaim = requiredBlank ? P.requiredNoMessage : P.requiredText;
		claimText(assertion, "text", textClaim, requiredRead);
		const text = requiredMap;
		respelled(assertion, "text", textClaim.entry, requiredRead.held);
		required = {};
		if (typeof test === "string" && test.trim() === "true()")
			assertion.take("test", P.requiredAlways, String).value;
		else if (typeof test === "string") {
			const normalized = requiredCaseChildAsBlank(test);
			requiredWhen = register(
				"search_input_required_when",
				normalized ?? test,
				{ json: assertion, key: "test" },
				"no-case",
				"schema:Assertion.test",
			);
			if (normalized !== undefined)
				sameState(
					ctx,
					"case-search/required-condition-counts-restored-cases",
					`${assertion.pointer}/test`,
					"list-settings-respelled",
				);
		}
		const message = sourceText(ctx, text);
		const nova = requiredDefaultTexts(ctx);
		const novaSentence =
			nova !== undefined &&
			appCodes(ctx).every((code) => (text[code] ?? "") === nova.get(code));
		if (requiredBlank) required.noMessage = true;
		else if (!novaSentence) {
			required.message = message;
			ctx.translations.set(
				makeTranslationUnitId("search-input", uuid, "required-message"),
				"text",
				translatedTexts(ctx, text),
			);
		}
	}
	let validationRule: number | undefined;
	let validationMessage: string | undefined;
	let toldGuard: PromptReading["toldGuard"];
	const validationList = readsValidation
		? prompt.list("validations", "Assertion", P.validation)
		: [];
	const first = validationList[0];
	if (first !== undefined && validation !== undefined) {
		const textClaim = validationBlank
			? P.validationNoMessage
			: P.validationText;
		if (validationRead !== undefined)
			claimText(first, "text", textClaim, validationRead);
		const whole = validationRead?.held;
		// The record of the text Nova prints: the message as told apart from the guard's sentence
		// (where a space it lost there is one a worker meets), or the whole stored message.
		const recordText = (asTold: boolean) =>
			respelled(
				first,
				"text",
				textClaim.entry,
				whole !== undefined &&
					validation.kind === "checked" &&
					((asTold && validation.workersSeeAnother) || validationShownBlank)
					? { ...whole, workersSeeAnother: true }
					: whole,
			);
		const storedTest = first.peek("test");
		const guardKey =
			validation.kind === "guard" ? validation.key : validation.toldKey;
		if (guardKey !== undefined && typeof storedTest === "string")
			toldGuard = {
				check: first,
				whole: registration(
					"search_input_validation_rule",
					storedTest,
					{ json: first, key: "test" },
					"no-dots",
					"schema:Assertion.test",
				),
				texts: validationRead?.texts ?? NO_ENTRIES,
				key: guardKey,
				recordText,
			};
		else {
			recordText(true);
			if (validation.kind === "guard") first.derived("test", P.validationGuard);
		}
		if (validation.kind === "checked") {
			if (validation.rule !== undefined) {
				ctx.searchChecks.push({
					moduleUuid: module.uuid,
					inputUuid: uuid,
					check: first,
					place,
				});
				validationRule = register(
					"search_input_validation_rule",
					validation.rule,
					{ json: first, key: "test" },
					"no-dots",
					"schema:Assertion.test",
					// A guard sentence can split a valid check into a fragment
					// that fails on its own. Wait for the projected guard before
					// accepting or refusing that reading.
					true,
				);
			}
			if (!validationBlank) {
				validationMessage = sourceText(ctx, validation.messages);
				ctx.translations.set(
					makeTranslationUnitId("search-input", uuid, "validation-message"),
					"text",
					translatedTexts(ctx, validation.messages),
				);
			}
		}
	}
	const optionsFilter =
		optionsFilterText === undefined || itemsetCursor === undefined
			? undefined
			: register(
					"search_input_options",
					optionsFilterText,
					{ json: itemsetCursor, key: "nodeset" },
					"none",
					"schema:Itemset.nodeset",
				);

	for (const choice of queriedChoices)
		register(
			choice.slot,
			choice.text,
			{ json: choice.cursor, key: choice.key },
			choice.key === "label" && choice.cursor.peek("label") !== choice.text
				? "no-case"
				: "none",
			`schema:Itemset.${choice.key}`,
		);

	ctx.translations.set(
		makeTranslationUnitId("search-input", uuid, "label"),
		"text",
		translatedTexts(ctx, label),
	);
	const hint = hidden && !keepHiddenHint ? "" : sourceText(ctx, hintMap);
	if (hint !== "")
		ctx.translations.set(
			makeTranslationUnitId("search-input", uuid, "hint"),
			"text",
			translatedTexts(ctx, hintMap),
		);

	const inactiveStartingValue =
		ctx.input.advancedCaseSearchApplied === false &&
		(defaultIndex !== undefined || storedAddressDefault !== undefined)
			? { startingValueInactive: true as const }
			: {};
	const common = {
		...inactiveStartingValue,
		uuid,
		name:
			parentBinding === undefined
				? name
				: (savedNames.get(name) ??
					reserveParentPromptAlias(parentBinding.key, occupiedNames)),
		...(group !== undefined && { group }),
		label: sourceText(ctx, label),
		...(hint !== "" && { hint }),
		...(required !== undefined && {
			required: {
				...(requiredWhen !== undefined && {
					when: pendingPlaceholder("condition"),
				}),
				...(required.message !== undefined && { message: required.message }),
				...(required.noMessage === true && { noMessage: true as const }),
			},
		}),
		...(validationRule !== undefined && {
			validation: {
				rule: pendingPlaceholder("condition"),
				...(validationMessage !== undefined && { message: validationMessage }),
			},
		}),
	};
	let entry: SearchInputDef;
	if (type === "hidden")
		entry = {
			...inactiveStartingValue,
			uuid,
			name,
			label: common.label,
			...(group !== undefined && { group }),
			kind: "hidden",
			...(hint !== "" && { hint }),
			...(addressReceiver !== undefined && { addressReceiver }),
			...(allowBlank && { allowBlank: true as const }),
			...((projectService || settingsPrompt || literalPropertyPrompt) &&
				!exclude && { sendAnswer: true as const }),
			...(defaultIndex !== undefined && {
				value: pendingPlaceholder("value"),
			}),
		};
	else if (type === "address") {
		const knownDefault = ctx.input.held?.addressDefaults.get(uuid);
		const retained =
			storedAddressDefault === undefined
				? undefined
				: knownDefault &&
						sameJson(
							knownDefault,
							savedAddressStartingExpression(storedAddressDefault),
						)
					? { default: knownDefault }
					: { savedDefault: storedAddressDefault };
		entry = {
			...inactiveStartingValue,
			kind: "address",
			type,
			uuid,
			name,
			label: common.label,
			...(group !== undefined && { group }),
			...(hint !== "" && { hint }),
			...(allowBlank && { allowBlank: true as const }),
			...(hidden && { hidden: true as const }),
			...(exclude && { excludeFromRequest: true }),
			...(defaultIndex !== undefined && {
				default: pendingPlaceholder("value"),
			}),
			...retained,
		};
	} else {
		const widget = {
			...common,
			type,
			...(addressReceiver !== undefined && { addressReceiver }),
			...(options !== undefined && { options }),
			...(defaultIndex !== undefined && {
				default: pendingPlaceholder("value"),
			}),
			...(allowBlank && { allowBlank: true as const }),
			...(hidden && { hidden: true as const }),
		};
		// A refused field reads no property: it stands in the provisional document only so the
		// expressions that read it bind.
		entry = (
			projectService || settingsPrompt || literalPropertyPrompt
				? { ...widget, kind: "parameter", sendAnswer: !exclude }
				: exclude || refused
					? {
							...widget,
							kind: "advanced",
							predicate: pendingPlaceholder("condition"),
						}
					: {
							...widget,
							kind: "simple",
							property:
								parentBinding?.property ??
								(name === "name" ? "case_name" : name),
							...(parentBinding !== undefined && {
								via: parentBinding.via,
							}),
							...((parentBinding !== undefined ||
								ATTRIBUTE_PROMPT_NAMES.has(name) ||
								type === "date") && {
								matching: "project-space",
							}),
							...(type === "date-range" && { mode: { kind: "range" } }),
						}
		) as SearchInputDef;
	}
	return {
		cursor: prompt,
		uuid,
		name,
		type,
		exclude,
		...(defaultIndex !== undefined &&
			(type === "hidden"
				? { hiddenValue: defaultIndex }
				: { default: defaultIndex })),
		...(requiredWhen !== undefined && { requiredWhen }),
		...(validationRule !== undefined && { validationRule }),
		...(toldGuard !== undefined && { toldGuard }),
		...(optionsFilter !== undefined && { optionsFilter }),
		...(readsValidation &&
			validation?.kind === "checked" && { validationText: validation.held }),
		input: entry,
		...(canonicalReceiver !== undefined && { canonicalReceiver }),
		refused,
		...(unreadTable !== undefined && { unreadTable }),
	};
}

/**
 * A stored text of a prompt as a reading holds it (`caseList/columns.ts::heldTextsIn`), and the
 * texts the prompt is read over: the held texts, or, where Nova's gate admits no spelling of one,
 * each language's text as HQ's build shows it (none where the build prints a value the reader
 * cannot know), for a reading that has its finding already (`claimText`).
 */
interface PromptText {
	readonly held?: HeldTexts;
	readonly texts: Readonly<Record<string, string>>;
	/** Where the reading holds no spelling of the text: which text, and why, where it knows. */
	readonly unheld?: UnheldText;
}

function promptText(
	ctx: ReadContext,
	stored: unknown,
	codes: readonly string[],
	role: TranslationUnitRole,
): PromptText {
	const source = sourceCode(ctx);
	const held = heldTextsIn(stored ?? NO_ENTRIES, codes, source, role);
	if (held !== undefined) return { held, texts: held.texts };
	const unheld = unheldTextsIn(stored ?? NO_ENTRIES, codes, source, role);
	return {
		texts: shownTexts(stored ?? NO_ENTRIES, codes) ?? NO_ENTRIES,
		...(unheld !== undefined && { unheld }),
	};
}

/**
 * Claims a prompt's text at `key`: under `claim` where the reading holds it; where Nova's gate
 * admits no spelling of it, refused at the key under the entry that names why
 * (`heldText.ts::unheldRefusal`), one finding at the search; any other is left for the close to
 * name, one finding as well.
 */
function claimText(
	at: JsonCursor,
	key: string,
	claim: Claim<"take">,
	read: PromptText,
): void {
	if (read.held !== undefined) {
		at.take(key, claim, languageMap).value;
		return;
	}
	const refusal = unheldRefusal(read.unheld);
	if (refusal !== undefined)
		at.refuse(key, refusal.claim, { name: refusal.name });
}

/** A prompt's first validation as read: Nova's runtime guard alone, or the authored rule (where
 *  it holds one) with each language's message as HQ's build shows it, less the guard's sentence
 *  where the stored check joins the guard after it. */
type ValidationReading =
	| { readonly kind: "guard"; readonly key: string }
	| {
			readonly kind: "checked";
			readonly rule?: string;
			readonly messages: Readonly<Record<string, string>>;
			/** By language code, the whole text Nova prints for the validation: each message with the
			 *  guard's text joined after it where the check carries the guard. */
			readonly held: Readonly<Record<string, string>>;
			/** Whether Nova's join of a message and the guard's text shows another text than the
			 *  stored text did in some language: the message's end lost a space. */
			readonly workersSeeAnother: boolean;
			/** Where a message told a guard's sentence after the rule's, that guard's catalog key:
			 *  `rule` is the test before its last conjunct. The settle keeps that split only where
			 *  Nova's publish joins that guard to the field (`index.ts::settleToldChecks`). */
			readonly toldKey?: string;
	  };

/** `stored`, a prompt's first validation, as `ValidationReading`, over `text`, its text in each
 *  language as the prompt is read (`promptText`). */
function readValidation(
	ctx: ReadContext,
	stored: unknown,
	text: Readonly<Record<string, string>>,
): ValidationReading | undefined {
	if (!isJsonObject(stored)) return undefined;
	const test = stored.test;
	const authored = withoutRuntimeGuard(
		test,
		sourceFirst(ctx).map((code) => text[code] ?? ""),
	);
	if (authored.kind === "guard") {
		guardTexts(ctx);
		return { kind: "guard", key: authored.guard.key };
	}
	const guarded =
		authored.kind === "whole"
			? undefined
			: guardTexts(ctx).get(authored.guard.key);
	const rule = authored.kind === "split" ? authored.rule : test;
	// Each language's own message is the text before the guard's, held as every app string is
	// (`heldText.ts::holdText`): a message whose end meets the guard's text with a space of its
	// own loses it, so Nova's join, one space between, shows one space fewer there.
	let workersSeeAnother = false;
	const messages = recordFromEntries(Object.entries(text));
	const held = recordFromEntries(Object.entries(text));
	if (authored.kind === "split")
		for (const [code, one] of Object.entries(text)) {
			const suffix = ` ${guarded?.get(code) ?? authored.guard.message}`;
			if (!one.endsWith(suffix)) continue;
			const before = one.slice(0, one.length - suffix.length);
			const message = holdText(before) ?? before;
			messages[code] = message;
			held[code] = `${message}${suffix}`;
			if (held[code] !== one) workersSeeAnother = true;
		}
	return {
		kind: "checked",
		...(typeof rule === "string" && rule.trim() !== "" && { rule }),
		messages,
		held,
		workersSeeAnother,
		...(authored.kind === "split" && { toldKey: authored.guard.key }),
	};
}

/**
 * A stored validation's text, its field's message with the runtime guard's sentence joined after
 * it where the check carries one (`searchPrompts.ts::buildValidation`), as a reading holds it
 * (`caseList/columns.ts::heldTextsIn`): no space at either end, and a language blank-looking
 * beside the source's text takes the source's whole text there, guard sentence included.
 */
function validationTexts(
	ctx: ReadContext,
	stored: unknown,
	codes: readonly string[],
): HeldTexts | undefined {
	return heldTextsIn(
		stored ?? NO_ENTRIES,
		codes,
		sourceCode(ctx),
		"search-input-validation-message",
	);
}

/** The app's language codes, the reading's source first and the rest in the app's order: the
 *  order a stored text is read in, since the source language holds Nova's own sentences. */
function sourceFirst(ctx: ReadContext): readonly string[] {
	const source = sourceCode(ctx);
	const codes = appCodes(ctx);
	return source === undefined
		? codes
		: [source, ...codes.filter((code) => code !== source)];
}

/** Each runtime guard's text in each of the app's languages, by the guard's key, per reading. */
const GUARD_TEXTS = new WeakMap<
	ReadContext,
	ReadonlyMap<string, ReadonlyMap<string, string>>
>();

/** Recover all languages of a guard recognized by a catalog sentence. A prompt carrying
 * it alone supplies its exact wording. Otherwise all joins for that guard must allow the
 * same split, just as the canonical wire comparison splits them. Once the search rows
 * are placed, settleUntoldChecks also recognizes fully customized guards by their test. */
function guardTexts(
	ctx: ReadContext,
): ReadonlyMap<string, ReadonlyMap<string, string>> {
	const cached = GUARD_TEXTS.get(ctx);
	if (cached !== undefined) return cached;
	const codes = appCodes(ctx);
	const ordered = sourceFirst(ctx);
	const entries = new Map<string, SearchRuntimeValidationMessage>();
	const alone = new Map<string, Map<string, string>>();
	const joined = new Map<string, Map<string, string[]>>();
	for (const prompt of storedPrompts(ctx.app.peek("modules"))) {
		const first = Array.isArray(prompt.validations)
			? prompt.validations[0]
			: undefined;
		if (!isJsonObject(first)) continue;
		const text = validationTexts(ctx, first.text, codes)?.texts;
		if (text === undefined) continue;
		const reading = withoutRuntimeGuard(
			first.test,
			ordered.map((code) => text[code] ?? ""),
		);
		if (reading.kind === "whole") continue;
		const key = reading.guard.key;
		entries.set(key, reading.guard);
		for (const code of codes) {
			const one = text[code] ?? "";
			if (reading.kind === "guard") {
				const byCode = alone.get(key) ?? new Map<string, string>();
				alone.set(key, byCode);
				if (!byCode.has(code)) byCode.set(code, one);
			} else {
				const byCode = joined.get(key) ?? new Map<string, string[]>();
				joined.set(key, byCode);
				const messages = byCode.get(code);
				if (messages) messages.push(one);
				else byCode.set(code, [one]);
			}
		}
	}
	const out = new Map<string, ReadonlyMap<string, string>>();
	for (const [key, entry] of entries) {
		const byCode = new Map<string, string>();
		for (const code of codes) {
			const given = alone.get(key)?.get(code);
			const texts = joined.get(key)?.get(code) ?? [];
			const read = readGuardText(entry.message, given, texts);
			// A text split from a join is held as every app string is (`heldText.ts::holdText`).
			const held = read === undefined ? undefined : holdText(read);
			if (held !== undefined) byCode.set(code, held);
		}
		out.set(key, byCode);
		ctx.translations.set(
			makeTranslationUnitId("system", "search-validation", key),
			"text",
			translatedTexts(ctx, recordFromEntries(byCode), true),
		);
	}
	GUARD_TEXTS.set(ctx, out);
	return out;
}

/** The required message's text in each language, per reading (`requiredDefaultTexts`). */
const REQUIRED_TEXTS = new WeakMap<
	ReadContext,
	ReadonlyMap<string, string> | null
>();

/**
 * The text of Nova's message for a required field with none of its own, in each language, read
 * over every Search field of the app: the message is one translation unit of the app
 * (`system/search-required/default`), printed whole by each such field. In the reading's source
 * language it is the catalog sentence; in every other language it is the text there of the first
 * required field, in menu and prompt order, whose source text is that sentence. A field whose
 * text is this one in every language holds no message of its own; any other keeps its text as
 * its message, which prints the same bytes. Each text read is written as the unit's translation.
 * Undefined where no required field's source text is the sentence.
 */
function requiredDefaultTexts(
	ctx: ReadContext,
): ReadonlyMap<string, string> | undefined {
	const cached = REQUIRED_TEXTS.get(ctx);
	if (cached !== undefined) return cached ?? undefined;
	const source = sourceCode(ctx);
	const codes = appCodes(ctx);
	const messages =
		source === undefined
			? []
			: storedPrompts(ctx.app.peek("modules")).map((prompt) =>
					isJsonObject(prompt.required)
						? heldTextsIn(
								prompt.required.text ?? NO_ENTRIES,
								codes,
								source,
								"search-input-required-message",
							)?.texts
						: undefined,
				);
	const defaults = (value?: string) =>
		value === SEARCH_INPUT_REQUIRED_DEFAULT_MESSAGE;
	const carrier =
		(source && messages.find((text) => defaults(text?.[source]))) ||
		messages.find((text) => codes.some((code) => defaults(text?.[code])));
	if (carrier === undefined) {
		REQUIRED_TEXTS.set(ctx, null);
		return undefined;
	}
	const out = new Map(
		appCodes(ctx).map((code) => [code, carrier[code] ?? ""] as const),
	);
	REQUIRED_TEXTS.set(ctx, out);
	ctx.translations.set(
		makeTranslationUnitId("system", "search-required", "default"),
		"text",
		translatedTexts(ctx, recordFromEntries(out), true),
	);
	return out;
}

/** Whether `input` is a simple Search field that names, as its mode, the mode its widget takes
 *  when it names none. */
function namesItsDefaultMode(input: SearchInputDef): boolean {
	return (
		input.kind === "simple" &&
		input.type !== "date-range" &&
		input.mode !== undefined &&
		input.mode.kind === DEFAULT_SEARCH_MODE_KIND[input.type]
	);
}

/**
 * The reader's canonical choice `exact-search-mode-is-absent`: a simple Search field whose mode
 * is the one its widget takes when it names none (exact matching, for a text, date, barcode or
 * choice widget), and the same field naming no mode. Every print reads the mode through the
 * widget's default (`modules.ts::effectiveSimpleSearchModeKind`), so both print one source, and
 * the reader proposes no mode first (`rows.ts`), so it returns the field with none. A date range
 * field's mode is required and is not changed.
 */
export function exactSearchModeIsAbsent(doc: BlueprintDoc): BlueprintDoc {
	const named = doc.moduleOrder.some((uuid) =>
		doc.modules[uuid]?.caseListConfig?.searchInputs.some(namesItsDefaultMode),
	);
	if (!named) return doc;
	return withCandidate(doc, (draft) => {
		for (const module of Object.values(draft.modules))
			for (const input of module.caseListConfig?.searchInputs ?? [])
				if (namesItsDefaultMode(input))
					delete (input as { mode?: unknown }).mode;
	});
}

/**
 * The reader's canonical choice `blank-search-field-labels-are-their-names`: a Search field whose
 * label is blank, and the same field labelled with its name. A blank label's translation unit
 * takes the field's name as its source (`lib/domain/translationUnits.ts`, the
 * `search-input-label` unit), so both print the name as the prompt's label in every language,
 * and the reader reads the label a prompt holds (`readSearchPrompts`), so it returns the field
 * labelled with its name.
 */
export function blankSearchFieldLabelsAreTheirNames(
	doc: BlueprintDoc,
): BlueprintDoc {
	const blank = doc.moduleOrder.some((uuid) =>
		doc.modules[uuid]?.caseListConfig?.searchInputs.some(
			(input) => input.label === "",
		),
	);
	if (!blank) return doc;
	return withCandidate(doc, (draft) => {
		for (const module of Object.values(draft.modules))
			for (const input of module.caseListConfig?.searchInputs ?? [])
				if (input.label === "") input.label = input.name;
	});
}

/** The patterns a Name check matches that let an answer holding both quote marks through:
 *  any text, or text whose first letter is a letter of one case. */
const BOTH_QUOTE_PATTERNS: ReadonlySet<string> = new Set([
	"^.+$",
	"^[a-z].*$",
	"^[A-Z].*$",
]);

/**
 * Whether a held check on a Search field lets the worker send a Name answer holding both quote
 * marks to the quoted Name query Nova prints for a simple text field on `case_name` that the
 * project space's own matcher does not match: a pattern test of a Search answer that admits
 * both marks. A lowercase-letters test admits neither, except where it tests another answer.
 */
export function nameCheckAdmitsBothQuotes(input: SearchInputDef): boolean {
	if (
		input.kind !== "simple" ||
		input.type !== "text" ||
		input.property !== "case_name" ||
		input.matching !== undefined ||
		input.via !== undefined
	)
		return false;
	const rule = input.validation?.rule;
	if (
		rule?.kind !== "matches-pattern" ||
		typeof rule.pattern !== "string" ||
		rule.left.kind !== "term" ||
		rule.left.term.kind !== "input"
	)
		return false;
	return (
		BOTH_QUOTE_PATTERNS.has(rule.pattern) ||
		(rule.pattern === "^[a-z]+$" &&
			rule.left.term.searchInputUuid !== input.uuid)
	);
}
