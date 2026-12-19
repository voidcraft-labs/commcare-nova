/**
 * Save to Case blocks (`vellum:role="SaveToCase"`) read into case operations,
 * in the one shape Nova's emitter writes them. A block is Nova's own exactly
 * where four tests hold: 1, it stands under Nova's wrappers alone
 * (position); 2, its content gives one operation whose block shape has its
 * path's segments (shape); 3, every guard beside it belongs to an operation
 * read here (guards); and 4, the emitter, given the document, writes the same
 * block (content, `settleSaveToCase`). Every other block is one finding at its place.
 *
 * Each value is read through the wrapper the emitter writes around it, taken
 * off by syntax (`matchesTemplate` over the emitter's own builders), and what
 * is inside is registered for the expression stage once, so no text is ever
 * wrapped twice.
 */

import type { Element } from "domhandler";
import { isTag, isText } from "domhandler";
import {
	caseOperationConditionalGuardUuids,
	caseOperationsInSubmissionOrder,
	closeCommutesWithKeyedRepeat,
	fieldsOutsideRepeats,
} from "@/lib/doc/caseOperationOrder";
import {
	AUTHORED_CASE_ID_VERSION,
	type BlueprintDoc,
	CASE_DEVICE_NAME_PROPERTY,
	CASE_OPENED_DAY_PROPERTY,
	type CaseOperation,
	type CaseOperationLink,
	type CaseOperationWrite,
	caseDataTypeForFieldKind,
	caseScalarTextGuardIsChecked,
	caseSelectionCardinality,
	type Expression,
	formFieldCanKeyCreate,
	isAuthoredCaseIdPrefix,
	isCaseOperationIdentifier,
	isCaseOperationLinkIdentifier,
	isCaseOperationProperty,
	isCaseScalarTextProperty,
	isHeldOnlyCaseWriteName,
	isSavedCaseMetadataWrite,
	isSavedCasePropertySharingMetadata,
	isSavedFormReservedCaseUpdateProperty,
	isWritableStandardCaseOperationProperty,
	MAX_AUTHORED_CASE_KEY_LENGTH,
	operationWithSharedLookups,
	ownCaseOperationId,
	prepareCaseScalarTextValue,
	USERCASE_CASE_TYPE,
	type Uuid,
} from "@/lib/domain";
import { answerOverBy, documentAnswerBy } from "@/lib/domain/answers";
import { CASE_CLAIM_CASE_TYPE } from "@/lib/domain/caseClaim";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";
import { dateRetypeOverwrite, planCaseRetype } from "@/lib/domain/caseRetype";
import { normalizeCaseScalarTextValue } from "@/lib/domain/caseScalarText";
import { caseWriteCalendarDayRead } from "@/lib/domain/caseWriteViews";
import {
	actingUser,
	and,
	dateCoerce,
	term,
	unowned,
} from "@/lib/domain/expression/builders";
import type { SlotContextRef } from "@/lib/domain/expression/types";
import {
	type CaseTypeCalculation,
	fixedCaseTypeOf,
	hasUpdateOnlyCaseFacets,
	RESERVED_CASE_OPERATION_TYPES,
} from "@/lib/domain/forms";
import type { KeyedCaseScope } from "@/lib/domain/placements";
import { moduleUuidOfForm } from "@/lib/domain/postSubmit";
import {
	caseOperationLinkNameProblem,
	sourceWritePropertyProblem,
	stopsFormBuilder,
} from "@/lib/domain/questionId";
import { NO_ENTRIES, recordFromEntries } from "@/lib/domain/records";
import type { FindingDetail, HqPlace } from "@/lib/publish/hqFindings";
import { planFormCaseWire } from "../../casePlacementPlan";
import { MAX_CASE_INDEX_IDENTIFIER_LENGTH } from "../../constants";
import { expandDoc } from "../../expander";
import { sessionDataRef } from "../../formLinkProjection";
import { isMultiSelectMenu } from "../../hq/publishedCaseBlocks";
import { identityLookupWireNaming } from "../../lookup/naming";
import { planPlacements } from "../../placement";
import { type SourceTable, tableOf } from "../../sourceKeys";
import { USERCASE_ID_FUNCTION } from "../../usercaseWire";
import { caseOperationCaseTypeNameProblem } from "../../validator/rules/caseOperations";
import { DERIVED_WIRE_IDENTITY } from "../../wireIdentity";
import { chargeWork, rethrowWorkStop } from "../../workMeter";
import { captureUrlCalculate } from "../../xform/captureUrlNode";
import {
	caseScalarTextValueCalculation,
	type SaveToCaseBlockSegment,
	saveToCaseBlockShape,
} from "../../xform/caseOps";
import { caseSaveReferencesOf } from "../../xform/caseSaveReferences";
import { devicePrimaryInstance } from "../../xform/devicePrimaryInstance";
import {
	GUARD_KINDS,
	type GuardKind,
	generatedBaseName,
	operationGuardKinds,
	writesFixedTextColumn,
} from "../../xform/generatedNodes";
import {
	attributeNamespace,
	elementNamespace,
	VELLUM_NS,
} from "../../xmlNamespaces";
import {
	anyNameTest,
	type FormSyntax,
	literalInstanceId,
	visitSyntax,
} from "../../xpath/formSyntax";
import { w } from "../../xpath/wire/builders";
import {
	storedClockValue,
	storedInstantValue,
	typedInstantValue,
} from "../../xpath/wire/instant";
import { caseById } from "../../xpath/wire/rowScope";
import { serializeWire } from "../../xpath/wire/serialize";
import type { WireExpr } from "../../xpath/wire/tree";
import type { ClaimSite } from "../accounting";
import { withCandidate } from "../candidate";
import { type Claim, defineClaims, derived, refuse, take } from "../claims";
import type { DraftForm, DraftModule, ReadContext } from "../context";
import { EXPRESSION_CLAIMS } from "../expressions/findings";
import { casedbRow } from "../expressions/folds";
import { printSlot } from "../expressions/readExpression";
import { externalKey } from "../identity";
import { externalIdentityMap, reReadUuidOf } from "../identityMap";
import { isJsonObject, sameJson } from "../jsonCursor";
import { pendingPlaceholder } from "../pendingExpressions";
import { questionPlace, whereText } from "../place";
import {
	type ReadProjectionInputs,
	readProjectionInputs,
} from "../projectionInputs";
import { caseReferencesOf } from "../structure";
import {
	sameSyntax,
	sameXPathText,
	sourceFormExpression,
} from "../syntaxCompare";
import { readFormSyntax } from "../syntaxRead";
import type { ReadMenuAndFormIdentities } from "../types";
import { holdsWorkerBlockRow, holdsWorkerRecordWrite } from "../worldEntities";
import {
	type DraftField,
	expressionEnvOf,
	type ReadSaveToCaseBlock,
	type ReadXForm,
} from "../xform";
import { attachmentTargetIn } from "../xform/attachmentAddress";
import { coreControlPath } from "../xform/body";
import { X } from "../xform/claims";
import {
	HOLE,
	isAllocatedName,
	matchesTemplate,
	matchesTemplateIn,
	readQueryPlacement,
} from "../xform/generated";
import {
	CASE_TRANSACTION_NS,
	type DataNode,
	pathSteps,
	relativeContextPathSteps,
	resolveContextPath,
} from "../xform/model";
import type { StandingRefusal } from "../xform/refusals";
import { qualifiedAttribute, type XmlNode } from "../xmlCursor";
import {
	advancedCaseReading,
	nameAdvancedOperationsPast,
	sourceAdvancedLoadIds,
} from "./advancedActions";
import {
	BASIC_CLAIMS,
	basicCaseReading,
	boundDateTime,
	dropCreateNameRequired,
	hiddenClockAnswer,
	nameBasicOperationsPast,
	refusedCaseManagement,
	repeatOfField,
} from "./basicActions";
import { conditionQuestionPath } from "./conditions";
import { hasPendingOpeningAssignment } from "./openingAssignments";
import {
	blockTreesEqual,
	type EarlierSpelling,
	emittedFormSource,
	type FormSourceModel,
	type HeldSlotPrint,
	modelNodeAt,
	storedFormSource,
} from "./saveToCaseCompare";
import { sameAtGeneratedBinds } from "./selectorPaths";

const Q = "questions";
const F = "forms-and-case-writes";
const MUG = "mug:SaveToCase";
const ROLE = "vellum-markup:model/instance//*@vellum:role";

/** A Save to Case expression outside the typed vocabulary of its slot, the
 *  expression stage's entry. */
const OUTSIDE_VOCABULARY =
	EXPRESSION_CLAIMS[
		"savetocase-expressions-outside-nova-s-typed-vocabularies-case-id"
	];

export const SAVE_TO_CASE_CLAIMS = defineClaims("caseManagement.saveToCase", {
	outsideShape: refuse(
		`${Q}/savetocase-block-outside-nova-s-own-block-shape`,
		MUG,
	),
	leafRequired: refuse(
		`${Q}/savetocase-block-outside-nova-s-own-block-shape`,
		"xform:model/bind@required",
	),
	linkUnicodeName: refuse(
		`${Q}/savetocase-link-name-outside-nova-s-identifier-grammar`,
		ROLE,
	),
	linkActionOnSave: refuse(
		`${Q}/savetocase-link-name-changes-actions-on-save`,
		ROLE,
	),
	linkBindLost: refuse(`${Q}/savetocase-link-bind-lost-on-save`, ROLE),
	caseTypeXPath: refuse(`${Q}/savetocase-case-type-given-as-an-xpath`, MUG),
	calculatedCreateType: take(`${Q}/savetocase-calculated-create-type`, MUG),
	chosenTypeWithPrimaryLabel: take(
		`${Q}/a-case-type-choice-with-its-original-editor-guard-label`,
		MUG,
	),
	authoredCreateId: refuse(
		`${Q}/savetocase-create-with-an-authored-non-uuid-case-id-xpath-inside`,
		"xform:setvalue@value",
	),
	blankCreateId: refuse(
		`${Q}/savetocase-create-at-the-form-root-whose-authored-case-id-xpath`,
		"jr-action:setvalue",
	),
	/** A create outside a repeat whose id a bind calculates, which HQ's form builder writes
	 *  again as an `xforms-ready` setvalue on its next save (`saveToCase.js`). */
	liveCreateId: refuse(
		`${Q}/create-case-id-live-calculate-outside-a-repeat`,
		"xform:model/bind@calculate",
	),
	missingOwnerGuard: refuse(
		`${Q}/savetocase-owner-condition-on-an-aliased-create`,
		"xform:model/bind@relevant",
	),
	blockRelevance: refuse(
		`${Q}/relevance-bound-on-the-savetocase-node-itself`,
		"xform:model/bind@relevant",
	),
	leafConstraint: refuse(
		`${Q}/constraint-on-savetocase-case-leaves`,
		"xform:model/bind@constraint",
	),
	leafType: refuse(
		`${Q}/type-on-a-savetocase-property-leaf-a-create-update-or-index`,
		"xform:model/bind@type",
	),
	attachment: refuse(
		`${Q}/attachment-inside-a-savetocase-block`,
		"xform:model/instance//*",
	),
	childLostOnSave: refuse(
		`${Q}/savetocase-child-lost-on-editor-save`,
		"xform:model/instance//*",
	),
	workerRecordClose: refuse(
		`${Q}/close-the-worker-record-in-save-to-case`,
		"vellum-markup:model/instance//*@vellum:case_type",
	),
	reservedType: refuse(
		`${Q}/savetocase-create-close-or-link-of-commcare-user-or-type-user`,
		"vellum-markup:model/instance//*@vellum:case_type",
	),
	/** A row of a block's own `case/update` named as Nova names a case's own
	 *  facts or as one of CommCare HQ's reserved words, other than the block's
	 *  own facets (`savedReservedRows`). */
	reservedKey: take(
		`${Q}/savetocase-update-key-nova-reserves-for-a-case-s-own-facts`,
		"xform:model/instance//*",
	),
	workerKey: refuse(
		`${F}/a-write-of-the-worker-s-record-to-a-key-no-worker-property-takes`,
		"xform:model/instance//*",
	),
	/** A retype of the worker's record: HQ's next save of the mobile worker
	 *  finds no `commcare-user` record for them and makes a second one
	 *  (`sync_usercase.py::_get_sync_usercase_helper`). */
	workerRetype: refuse(
		`${Q}/a-savetocase-retype-of-the-worker-s-record`,
		"xform:model/instance//*",
	),
	/** A Save to Case update of the worker's record in a form that also
	 *  updates that record in another change: another block, Case
	 *  Management's worker update, a load of the record, the record as an
	 *  entry's own case, or the record an entry that shares the form loads in
	 *  place of a case, or the form's own Advanced load of the record in the
	 *  shape an exhibit walks (`index.ts::walkedBesideAdvancedWorkerLoad`).
	 *  Every such change is an update, run in the form's order on a device
	 *  and on HQ's server (`index.ts::settleCaseChanges`). */
	workerBeside: take(
		`${Q}/a-savetocase-update-of-commcare-user-beside-another-update-of-the-worker-s-record`,
		MUG,
	),
	/** A Save to Case update of the worker's record in an advanced form that
	 *  also loads or opens that record in an Advanced action of its own, in a
	 *  shape no exhibit walks yet: any but the one
	 *  `index.ts::walkedBesideAdvancedWorkerLoad` names
	 *  (`index.ts::settleCaseChanges`). */
	workerBesideAdvanced: refuse(
		`${Q}/a-savetocase-update-of-commcare-user-beside-an-advanced-action-of-the-form-on-the-worker-s-record`,
		MUG,
	),
	/** A block a device refuses on every submission: its case id is the case a
	 *  menu chooses on a form that chooses none, or a blank literal, or it links
	 *  its case to itself (`index.ts::settleCaseChanges`, over the gate; and
	 *  `readBlock`, where the source spells a blank literal id, a selector
	 *  with no possible ID (`unusableCaseSelector`, `selectsFreshId`), or a link whose
	 *  value is the block's own case id, which no gate document carries); and a
	 *  block whose structure Core refuses whenever it is submitted
	 *  (`deviceRefusedStructure`). */
	deviceRefuses: refuse(
		`${Q}/a-savetocase-change-a-device-refuses-a-blank-case-id-or-a-link-of-its-case-to-itself`,
		MUG,
	),
	/** A create with no `case_type` or no `case_name` element, which Core
	 *  refuses on every submission and HQ's build refuses once HQ's form
	 *  builder has saved its form (`deviceRefusedStructure`). */
	createWithoutTypeOrName: refuse(
		`${Q}/a-savetocase-create-with-no-case-type-or-no-case-name`,
		MUG,
	),
	/** A block's, a `case_type` row's or a link's case type the gate refuses by
	 *  its name: outside the case type grammar, or longer than 255 characters
	 *  (`readBlock`, over `caseOperationCaseTypeNameProblem`). */
	caseTypeName: refuse(
		`${Q}/a-savetocase-case-type-outside-the-case-type-grammar-or-longer-than-255-characters`,
		MUG,
	),
	/** A link whose name is longer than CommCare HQ's index column holds
	 *  (`readBlock`). */
	linkTooLong: refuse(
		`${Q}/a-savetocase-link-name-longer-than-commcare-hq-stores`,
		MUG,
	),
	/** A block that names the case it changes, or a link names the case it
	 *  points to, by a type other than the one that case holds there, with no
	 *  type change behind it (`index.ts::settleCaseChanges`). */
	declaredType: refuse(
		`${Q}/a-savetocase-change-whose-case-type-is-not-the-type-of-the-case-it-reaches`,
		MUG,
	),
	keyedRepeatBesideClose: take(
		`${Q}/a-repeat-keyed-create-after-a-root-close`,
		MUG,
	),
	sharedWholeNumberKey: take(
		`${Q}/a-repeat-create-with-one-whole-number-key-outside-the-repeat`,
		MUG,
	),
	sharedOuterAnswerKey: take(
		`${Q}/a-repeat-create-with-a-shared-outer-answer`,
		MUG,
	),
	retypedEditorLabel: take(
		`${Q}/a-root-update-with-a-case-type-label-from-before-retype`,
		MUG,
	),
	textOrChoiceRetype: take(`${Q}/retype-between-text-and-a-choice-code`, MUG),
	retainedNumericText: take(
		`${Q}/retype-keeps-text-on-numeric-properties`,
		MUG,
	),
	earlierCreateEditorLabel: take(
		`${Q}/a-direct-write-to-an-earlier-create-keeps-its-saved-type-label`,
		MUG,
	),
	nativeRename: take(`${Q}/a-saved-rename-keeps-its-native-text`, MUG),
	retainedDateText: take(`${Q}/retype-keeps-text-on-date-properties`, MUG),
	dateRetype: take(`${Q}/a-savetocase-retype-that-keeps-a-date-as-text`, MUG),
	requiredDateRetype: take(
		`${Q}/a-fresh-case-retype-that-overwrites-text-with-a-required-date`,
		MUG,
	),
	optionalDateRetype: take(
		`${Q}/a-fresh-case-retype-that-overwrites-text-with-an-optional-date`,
		MUG,
	),
	/** A type update retains values that the new type declares differently. */
	retypeAcrossDeclarations: take(
		`${Q}/a-savetocase-change-of-a-case-s-type-to-a-type-that-holds-one-of-its-properties-as-another-type`,
		MUG,
	),
	/** A block that links to the case a menu chooses, or whose case id, value or
	 *  condition reads that case, on a form whose menu chooses none
	 *  (`index.ts::settleCaseChanges`). */
	readsMenuCase: refuse(
		`${Q}/a-savetocase-change-that-reads-the-case-a-menu-chooses-on-a-form-whose-menu-chooses-none`,
		MUG,
	),
	/** A Save to Case block that writes a property of the worker's record or
	 *  of the form's own case the form's Case Management also writes
	 *  (`index.ts::settleCaseChanges`). */
	basicWorkerWriteOverlap: take(
		`${Q}/a-basic-worker-text-write-after-an-authored-update`,
		MUG,
	),
	basicOwnTextOverlap: take(
		`${Q}/a-basic-own-text-write-after-an-authored-update`,
		MUG,
	),
	managedOwnPropertyOverlap: take(
		`${Q}/a-managed-case-write-after-an-authored-update-or-close`,
		MUG,
	),
	beforeManagedCreate: refuse(
		`${Q}/savetocase-reaches-registration-case-before-managed-create`,
		ROLE,
	),
	/** A block of the case a follow-up or close form loads that sets what the
	 *  form's own change sets, or closes the case, beside an own change that is
	 *  a Save to Case block itself or a write the narrower entries above do
	 *  not name (`placement.ts::ownCaseChangesBesideOwn`). */
	ownCaseBeside: take(
		`${Q}/a-savetocase-change-of-the-form-s-own-case-beside-the-form-s-own-change-of-it`,
		MUG,
	),
	/** Such a block where the own change is a Save to Case block itself, or
	 *  where the block sets the case's name or owner or closes it beside the
	 *  own change, which no walk on both platforms shows yet
	 *  (`index.ts::settleCaseChanges`). */
	ownCaseBesideUnwalked: refuse(
		`${Q}/a-savetocase-change-of-the-form-s-own-case-s-name-owner-or-close-or-beside-an-own-savetocase-block`,
		MUG,
	),

	createBind: derived(
		`${Q}/savetocase-create-case-type-literal-case-name-owner-id-uuid-case`,
		"xform:model/bind@calculate",
	),
	createSetvalue: derived(
		`${Q}/savetocase-create-case-type-literal-case-name-owner-id-uuid-case`,
		"xform:setvalue",
	),
	updateBind: derived(
		`${Q}/savetocase-update-case-id-xpath`,
		"xform:model/bind@calculate",
	),
	rows: derived(
		`${Q}/savetocase-property-rows-calculation-condition-lifting-into`,
		MUG,
	),
	conditionGroup: derived(
		`${Q}/savetocase-inside-a-group-whose-display-condition-gates-it`,
		MUG,
	),

	saveEqual: take(
		`${F}/case-references-data-save-equal-to-vellum-s-computation-from-the`,
		"schema:CaseReferences.save",
	),
	saveDiffering: refuse(
		`${F}/case-references-data-save-differing-from-that-computation`,
		"schema:CaseReferences.save",
	),
});

// ── Where a region's claims are recorded ──────────────────────────────────

/** An element of an instance's content that is a child of the data root, as the lane names it. */
const TOP = "xform:model/instance/*/*";
/** An element of an instance's content one deeper or more. */
const NESTED = "xform:model/instance//*";

/** The surface keys a Save to Case region's nodes are recorded under, as the lane names each
 *  (`proof/checks/manifest_usage.py::xform_vocabulary`): a data node by its depth, its
 *  `jr:template` and its form builder role and case type; a bind and the attributes the region
 *  writes on one; a setvalue and its three; a body group and repeat and theirs; and the type HQ's
 *  question reader gives a node of the region (`xform.py::XForm.get_questions`: a group or a
 *  repeat its control names, a leaf no control names a Hidden Value). */
const REGION_KEYS = [
	TOP,
	NESTED,
	`${TOP}@jr:template`,
	`${NESTED}@jr:template`,
	"vellum-markup:model/instance//*@vellum:role",
	"vellum-markup:model/instance//*@vellum:case_type",
	"xform:model/bind",
	"xform:model/bind@nodeset",
	"xform:model/bind@calculate",
	"xform:model/bind@relevant",
	"xform:model/bind@type",
	"xform:setvalue",
	"xform:setvalue@event",
	"xform:setvalue@ref",
	"xform:setvalue@value",
	"xform:group",
	"xform:group@ref",
	"xform:repeat",
	"xform:repeat@nodeset",
	"xform:repeat@jr:count",
	"xform:repeat@jr:noAddRemove",
	"mug:Group",
	"mug:Repeat",
	"mug:DataBindOnly",
] as const;
type RegionKey = (typeof REGION_KEYS)[number];

/** One entry's claims of a use under each surface key of `keys`, registered as
 *  `<entry less its area>@<key>`. */
function regionClaims<U extends "take" | "derived">(
	use: U,
	entry: string,
	keys: readonly RegionKey[],
): ReadonlyMap<RegionKey, Claim<U>> {
	const short = entry.slice(entry.indexOf("/") + 1);
	const claims = new Map<RegionKey, Claim<U>>();
	const named = recordFromEntries<Claim>([]);
	for (const key of keys) {
		const claim = (
			use === "take" ? take(entry, key) : derived(entry, key)
		) as Claim<U>;
		claims.set(key, claim);
		named[`${short}@${key}`] = claim;
	}
	defineClaims("caseManagement.saveToCase", named);
	return claims;
}

/** A block's own keys: its data node, the form builder's role and case type on it, and the
 *  Hidden Value HQ's question reader reads each leaf of it as. */
const BLOCK_KEYS: readonly RegionKey[] = [
	TOP,
	NESTED,
	"vellum-markup:model/instance//*@vellum:role",
	"vellum-markup:model/instance//*@vellum:case_type",
	"mug:DataBindOnly",
];
/** The keys of a block's binds and setvalues: the bind and the attributes the region writes on
 *  one, and a setvalue and its three. */
const BIND_KEYS: readonly RegionKey[] = [
	"xform:model/bind",
	"xform:model/bind@nodeset",
	"xform:model/bind@calculate",
	"xform:model/bind@relevant",
	"xform:model/bind@type",
	"xform:setvalue",
	"xform:setvalue@event",
	"xform:setvalue@ref",
	"xform:setvalue@value",
];

/** The claims of a region's held nodes, by the entry each is claimed under and the key it is
 *  recorded at. */
const REGION = {
	create: regionClaims(
		"take",
		`${Q}/savetocase-create-case-type-literal-case-name-owner-id-uuid-case`,
		BLOCK_KEYS,
	),
	update: regionClaims(
		"take",
		`${Q}/savetocase-update-case-id-xpath`,
		BLOCK_KEYS,
	),
	inRepeat: regionClaims("take", `${Q}/savetocase-inside-a-repeat`, BLOCK_KEYS),
	nestedWorker: regionClaims(
		"take",
		`${Q}/a-savetocase-update-of-commcare-user-under-a-condition-or-inside-a-repeat`,
		BLOCK_KEYS,
	),
	hyphenated: regionClaims(
		"take",
		`${Q}/savetocase-property-names-with-hyphens-a-z-w-case-insensitive`,
		BLOCK_KEYS,
	),
	createBind: regionClaims(
		"derived",
		`${Q}/savetocase-create-case-type-literal-case-name-owner-id-uuid-case`,
		BIND_KEYS,
	),
	updateBind: regionClaims(
		"derived",
		`${Q}/savetocase-update-case-id-xpath`,
		BIND_KEYS,
	),
	link: regionClaims(
		"derived",
		`${Q}/savetocase-link-index-name-child-extension-and-unlink-empty`,
		[NESTED],
	),
	rows: regionClaims(
		"derived",
		`${Q}/savetocase-property-rows-calculation-condition-lifting-into`,
		REGION_KEYS,
	),
	conditionGroup: regionClaims(
		"derived",
		`${Q}/savetocase-inside-a-group-whose-display-condition-gates-it`,
		[
			TOP,
			NESTED,
			"xform:group",
			"xform:group@ref",
			"xform:model/bind@relevant",
			"mug:Group",
		],
	),
};

/** The surface key the lane names a node of a form's case region by, with the claims at hand;
 *  null for an attribute of an instance's content that Core copies as answer data, which no
 *  surface item holds; undefined where the lane names none of `REGION_KEYS` there. */
function regionKey(
	xform: ReadXForm,
	node: XmlNode,
): RegionKey | null | undefined {
	const { element, attribute } = node;
	const local = localName(element);
	const content = inInstanceContent(element);
	const top = element.parent === xform.parsed.dataRoot;
	if (attribute === undefined) {
		if (content) return top ? TOP : NESTED;
		if (local === "bind") return "xform:model/bind";
		if (local === "setvalue") return "xform:setvalue";
		if (local === "group") return "xform:group";
		if (local === "repeat") return "xform:repeat";
		return undefined;
	}
	const scope = xform.parsed.scope(element);
	const named = qualifiedAttribute(attribute, scope);
	if (content) {
		if (named === "jr:template")
			return top ? `${TOP}@jr:template` : `${NESTED}@jr:template`;
		if (named === "vellum:role")
			return "vellum-markup:model/instance//*@vellum:role";
		if (named === "vellum:case_type")
			return "vellum-markup:model/instance//*@vellum:case_type";
		return attributeNamespace(attribute, scope) === VELLUM_NS
			? undefined
			: null;
	}
	const key = `xform:${local === "bind" ? "model/bind" : local}@${named}`;
	return (REGION_KEYS as readonly string[]).includes(key)
		? (key as RegionKey)
		: undefined;
}

/** Whether an element is inside an instance, as answer data or an inline instance's rows. */
function inInstanceContent(element: Element): boolean {
	for (let at = element.parent; at !== null && isTag(at); at = at.parent)
		if (localName(at) === "instance") return true;
	return false;
}

/** The type HQ's question reader gives a data node of the region: a group or a repeat its body
 *  control names, else a leaf, which no control names, a Hidden Value; undefined for any other. */
function regionQuestion(
	node: Element,
	controls: ReadonlyMap<Element, "group" | "repeat">,
): RegionKey | undefined {
	const control = controls.get(node);
	if (control === "group") return "mug:Group";
	if (control === "repeat") return "mug:Repeat";
	return children(node).length === 0 ? "mug:DataBindOnly" : undefined;
}

/** Claims a node of the region under the claim of `claims` keyed by where it sits
 *  (`regionKey`): an attribute Core copies as answer data as part of the element's claim, and
 *  a node no key names under `fallback`. */
function claimRegionNode(
	xform: ReadXForm,
	node: XmlNode,
	claims: ReadonlyMap<RegionKey, Claim<"derived">>,
	fallback: Claim<"derived">,
): void {
	const key = regionKey(xform, node);
	if (key === null) {
		xform.cursor.partOf(node, fallback);
		return;
	}
	const claim = key === undefined ? undefined : claims.get(key);
	xform.cursor.derived(node, claim ?? fallback);
	const type = bindType(node);
	if (type !== undefined) xform.cursor.within(node, claim ?? fallback, [type]);
}

/** The `jr-type:` item a bind's `type` names, as Core reads it (`XFormParser.getDataType`: the
 *  part after the prefix); undefined for any other node. */
function bindType(node: XmlNode): string | undefined {
	if (node.attribute !== "type" || localName(node.element) !== "bind")
		return undefined;
	if (inInstanceContent(node.element)) return undefined;
	const text = node.element.attribs.type;
	if (text === undefined) return undefined;
	const colon = text.indexOf(":");
	return `jr-type:${colon < 0 ? text : text.slice(colon + 1)}`;
}

/** A block's case's attributes HQ's question reader reads as questions. */
const CASE_ATTRIBUTE_QUESTIONS: ReadonlySet<string> = new Set([
	"case_id",
	"user_id",
	"date_modified",
]);

/** Records, under the claim that covers a subtree, each element and attribute inside it at the
 *  key the lane names it by (`regionKey`), and the type HQ's question reader gives each data node
 *  of it (`regionQuestion`). */
function recordWithin(
	xform: ReadXForm,
	root: Element,
	claim: Claim,
	controls: ReadonlyMap<Element, "group" | "repeat">,
	reservedRows: ReadonlySet<Element> = new Set(),
): void {
	for (const element of [root, ...descendants(root)]) {
		if (element !== root) {
			const key = regionKey(xform, { element });
			if (key !== undefined && key !== null)
				xform.cursor.within(
					{ element },
					reservedRows.has(element) && key === NESTED
						? SAVE_TO_CASE_CLAIMS.reservedKey
						: claim,
					[key],
				);
		}
		if (inInstanceContent(element)) {
			const question = regionQuestion(element, controls);
			if (question !== undefined)
				xform.cursor.within({ element }, claim, [question]);
			if (
				localName(element) === "case" &&
				elementNamespace(element, xform.parsed.scope(element)) ===
					CASE_TRANSACTION_NS
			)
				xform.cursor.within({ element, attribute: "xmlns" }, claim, [
					"xform:model/instance//*@xmlns",
				]);
		}
		for (const attribute of Object.keys(element.attribs)) {
			if (attribute === "xmlns" || attribute.startsWith("xmlns:")) continue;
			const key = regionKey(xform, { element, attribute });
			if (key !== undefined && key !== null)
				xform.cursor.within({ element, attribute }, claim, [key]);
			// HQ's question reader reads each of a block's case's own attributes as a Hidden Value
			// (`xform.py::XForm.get_questions`, `<case>/@case_id`, `@user_id`, `@date_modified`).
			if (
				localName(element) === "case" &&
				inInstanceContent(element) &&
				CASE_ATTRIBUTE_QUESTIONS.has(attribute)
			)
				xform.cursor.within({ element, attribute }, claim, [
					"mug:DataBindOnly",
				]);
			const type = bindType({ element, attribute });
			if (type !== undefined)
				xform.cursor.within({ element, attribute }, claim, [type]);
		}
	}
}

/** The register row a date and time saved in the spelling Nova wrote before falls under. */
const DATETIME_REGISTER = "date-and-time-saved-as-hq-stores-it";

/**
 * Each stored row bind whose value is a date and time in the spelling Nova
 * wrote before (`typedInstantValue` of the whole value, with no clock node),
 * by the bind: the value inside it, the row's path and the block's name. The
 * row is the same write as Nova's current print of that value, which test 4
 * compares by the value each holds (`earlierSpelling`).
 */
const EARLIER_ROWS = new WeakMap<
	Element,
	{
		readonly value: string;
		readonly rowPath: readonly string[];
		readonly blockName: string;
	}
>();

// ── Paths ───────────────────────────────────────────────────────────────

function parse(text: string | undefined): FormSyntax | undefined {
	if (text === undefined) return undefined;
	const read = readFormSyntax(text);
	return read.ok ? read.node : undefined;
}

function ungroup(node: FormSyntax | undefined): FormSyntax | undefined {
	while (node?.kind === "group") node = node.value;
	return node;
}

/** A tree of one string literal, read as its value. */
function literalOf(text: string | undefined): string | undefined {
	const node = ungroup(parse(text));
	return node?.kind === "string" ? node.value : undefined;
}

/** A case always has several children (CaseChildElement adds the name,
 * dates, index and attachment). Core compares single values: XPathEqExpr
 * unpacks both operands and XPathCmpExpr converts both to numbers. Reading
 * all the children there throws in XPathNodeset.unpack, even if one matches.
 * A candidate skipped by a previous test supplies no ID either. Only a
 * required comparison on this case counts, never an optional branch or a
 * comparison inside another row. count(*) consumes the collection intact. */
function unusableCaseSelector(node: FormSyntax | undefined): boolean {
	if (node?.kind !== "child") return false;
	const path = casedbRow(node);
	const id = path?.rest[0];
	if (
		path?.rest.length !== 1 ||
		!id?.attribute ||
		id.name !== "case_id" ||
		id.where.length
	)
		return false;
	function childrenOfCase(value: FormSyntax): boolean {
		if (value.kind === "group") return childrenOfCase(value.value);
		if (value.kind === "axis" && value.axis === "child")
			return anyNameTest(value.value);
		if (
			value.kind === "child" &&
			!value.descendant &&
			value.left?.kind === "self"
		)
			return childrenOfCase(value.step);
		return anyNameTest(value);
	}
	function requiresComparison(test: FormSyntax): boolean {
		if (test.kind === "group") return requiresComparison(test.value);
		if (test.kind !== "binary") return false;
		if (test.op === "and")
			return requiresComparison(test.left) || requiresComparison(test.right);
		if (test.op === "or")
			return requiresComparison(test.left) && requiresComparison(test.right);
		return (
			["=", "!=", "<", "<=", ">", ">="].includes(test.op) &&
			(childrenOfCase(test.left) || childrenOfCase(test.right))
		);
	}
	return path.row.where.some(requiresComparison);
}

/**
 * The type label HQ's form builder holds for a create once it opens the form,
 * from the label the block saved and its `case/create/case_type` calculation
 * (`Vellum/src/saveToCase.js::parseBindElement`): a calculation that is one
 * quoted type replaces the saved label, and any other calculation clears it,
 * so the type is the calculation's; with no calculation, or one Core cannot
 * parse, the saved label stands. Neither runtime reads the label, so a saved
 * label a calculation overrides is the editor's alone, which its next save
 * writes as this one (`proof/editors/test_save_to_case_type_expression.py`).
 * A blank saved label beside one bare quoted type is that type too: the
 * builder routes a bare quoted calculation to its named-type dropdown
 * whatever label it was saved with, and keeps a grouped one, `('visit')`, in
 * its expression mode. So a bare quoted reserved type, or one outside the
 * case type grammar, is the type the builder then refuses
 * (`saveToCase.js::case_type.validationFunc`), whatever the saved label.
 */
function createTypeLabel(
	saved: string | undefined,
	calculate: string | undefined,
): string | undefined {
	if (saved === undefined) return saved;
	const node = parse(calculate);
	if (node === undefined) return saved;
	if (node.kind !== "string") return "";
	return node.value === "" ? saved : node.value;
}

function readFixedCaseType(
	text: string | undefined,
): CaseTypeCalculation | undefined {
	const node = parse(text);
	if (node?.kind !== "call" || node.name !== "concat") return undefined;
	const terms = node.args.flatMap((argument) =>
		argument.kind === "string"
			? [
					{
						kind: "term",
						term: { kind: "literal", value: argument.value },
					} as const,
				]
			: [],
	);
	const [first, second, ...rest] = terms;
	if (
		first === undefined ||
		second === undefined ||
		terms.length !== node.args.length
	)
		return undefined;
	const calculation: CaseTypeCalculation = {
		kind: "concat",
		parts: [first, second, ...rest],
	};
	return caseOperationCaseTypeNameProblem(fixedCaseTypeOf(calculation)) ===
		undefined
		? calculation
		: undefined;
}

/** A finite set of literal results a Save to Case calculation may choose.
 * Conditions remain dynamic. This only establishes the types of the results. */
export function finiteCaseTypeResults(
	node: FormSyntax | undefined,
): readonly string[] | undefined {
	const { names, open } = caseTypeResults(node);
	return open ? undefined : names;
}

/** Before question identities are bound, keep literal branches even where
 * another branch reads an answer. Only a closed result proves a type set. */
function caseTypeResults(node: FormSyntax | undefined): {
	readonly names: readonly string[];
	readonly open: boolean;
} {
	if (node?.kind === "group") return caseTypeResults(node.value);
	if (node?.kind === "string") return { names: [node.value], open: false };
	if (node?.kind !== "call") return { names: [], open: true };
	if (node.name === "concat") {
		const parts = node.args.map(finiteCaseTypeResults);
		return parts.every((part) => part?.length === 1)
			? { names: [parts.map((part) => part?.[0]).join("")], open: false }
			: { names: [], open: true };
	}
	const branches =
		node.name === "if" && node.args.length === 3
			? node.args.slice(1)
			: node.name === "coalesce"
				? node.args
				: node.name === "cond" &&
						node.args.length >= 3 &&
						node.args.length % 2 === 1
					? node.args.filter(
							(_, i) => i === node.args.length - 1 || i % 2 === 1,
						)
					: undefined;
	if (!branches?.length) return { names: [], open: true };
	const results = branches.map(caseTypeResults);
	return {
		names: [...new Set(results.flatMap((result) => result.names))],
		open: results.some((result) => result.open),
	};
}

function isCall(text: string | undefined, name: string): boolean {
	let node = parse(text);
	while (node?.kind === "group") node = node.value;
	return node?.kind === "call" && node.name === name && node.args.length === 0;
}

/** What `template`'s hole holds in `text`, as the source's own text. */
function inside(text: string, template: WireExpr): string | undefined {
	const hole = matchesTemplate(text, template, HOLE);
	return hole === undefined ? undefined : text.slice(hole.from, hole.to);
}

/** What `template`'s hole holds in `node`, a node of the tree read from `text`, as `text`'s own
 *  text: `inside` of the node's span, with the span read once with the whole text. */
function insideNode(
	node: FormSyntax,
	text: string,
	template: WireExpr,
): string | undefined {
	const hole = matchesTemplateIn(node, template, HOLE);
	return hole === undefined ? undefined : text.slice(hole.from, hole.to);
}

const holeWire = (): WireExpr => w.context([w.step(HOLE)]);

/** `text` with the emitter's trim taken off, or itself. */
function untrimmed(text: string): {
	readonly text: string;
	readonly trimmed: boolean;
} {
	const inner = inside(text, caseScalarTextValueCalculation(holeWire()));
	return inner === undefined
		? { text, trimmed: false }
		: { text: inner, trimmed: true };
}

// ── What pass 1 proposes ────────────────────────────────────────────────

/** A text registered for the expression stage, with the slot it fills. */
interface Registered {
	readonly index: number;
}

type ProposedOwner =
	| { readonly kind: "meta-user" }
	| { readonly kind: "unowned" }
	| { readonly kind: "text"; readonly text: string; readonly site: ClaimSite };

type ProposedTarget =
	| {
			readonly kind: "new";
			readonly idFrom?: DraftField;
			readonly shareKeyAcrossRows?: true;
			readonly authoredId?: { readonly text: string; readonly site: ClaimSite };
			/** The prefix a keyed create's id stands under in the source. */
			readonly idPrefix?: string;
	  }
	| { readonly kind: "op"; readonly path: string }
	| { readonly kind: "worker-record" }
	/** Every other id: the session's case, or the id a create of the form's
	 *  Case Management has from its entry, by its source `text`. */
	| { readonly kind: "session"; readonly text: string }
	| {
			readonly kind: "expression";
			/** The Advanced selection that supplies the ID, directly or
			 * inside the case lookup that checks its type. */
			readonly selectionTag?: string;
			/** For an Advanced selection the stored session reference is the case ID. */
			readonly selectionCaseType?: string;
			readonly keepTargetId?: true;
			readonly caseType?: string;
			readonly text: string;
			readonly site: ClaimSite;
	  };

function targetsWorkerRecord(target: ProposedTarget): boolean {
	return (
		target.kind === "worker-record" ||
		(target.kind === "expression" &&
			target.selectionCaseType === "commcare-user")
	);
}

interface ProposedRow {
	readonly property: string;
	readonly nativeScalar?: CaseOperationWrite["nativeScalar"];
	readonly requiresPresentAnswer?: true;
	readonly value:
		| {
				readonly kind: "text";
				readonly text: string;
				readonly site: ClaimSite;
				/** The question whose answer the text is, read as a path alone
				 *  (the catalog's choices follow it). */
				readonly readsField?: DraftField;
		  }
		| { readonly kind: "capture"; readonly field: DraftField }
		/** A child's direct answer or a bare read of a date and time. No
		 *  expression reading binds these, so keep the path spelling here. */
		| {
				readonly kind: "answer";
				readonly field: DraftField;
				readonly site: ClaimSite;
				readonly spelling?: "relative" | "current";
				readonly calendarDay?: true;
				readonly untypedAnswer?: true;
		  };
	readonly condition?: { readonly text: string; readonly site: ClaimSite };
	/**
	 * A row of a block of the session's case that saves an answer as it is: the
	 * emitter writes the form's own arm there with the presence conjunct
	 * `count(A) > 0` ahead of the row's condition, and any other update with
	 * the row's condition alone. `led` says whether the stored condition leads
	 * with that conjunct, and `rest` is what follows it.
	 */
	readonly answerAsIs?: {
		readonly led: boolean;
		readonly rest?: { readonly text: string; readonly site: ClaimSite };
	};
}

interface ProposedLink {
	readonly identifier: string;
	readonly targetType: string;
	readonly relationship: "child" | "extension";
	readonly keepTargetId?: true;
	readonly nativeIndex?: CaseOperationLink["nativeIndex"];
	readonly selected?: {
		readonly caseType: string;
		readonly row: string | undefined;
	};
	readonly target:
		| null
		| { readonly kind: "op"; readonly path: string }
		| { readonly kind: "session"; readonly text: string }
		| { readonly kind: "worker-record" }
		| {
				readonly kind: "expression";
				/** The case type tested by the saved selector at form opening. */
				readonly caseType?: string;
				readonly text: string;
				readonly site: ClaimSite;
		  };
}

export interface ProposedBlock {
	readonly uuid: Uuid;
	readonly id: string;
	readonly action: "own" | "create" | "update" | "close";
	readonly caseType: string;
	readonly editorCaseType?: string;
	readonly directTargetTypes?: readonly string[];
	/** The final check actually paired with this block, before binding formulas. */
	readonly lastGuard?: GuardKind;
	/** The proven selected case type for an opening-date claim, before this block. */
	readonly selectedCaseType?: string;
	readonly noImplicitUpdate?: true;
	readonly emptyIndex?: true;
	readonly rawRename?: true;
	readonly noRenameGuard?: true;
	readonly renameRequiresPresentAnswer?: true;
	readonly renameIndex?: number;
	readonly nativeOwnerUpdate?: import("@/lib/domain/placements").SaveToCasePlacement["nativeOwnerUpdate"];
	readonly noRetypeKeyGuard?: true;
	readonly keepRetypeKeyGuard?: true;
	readonly skippedRetypeGuardType?: string;
	readonly fixedRetypeGuardType?: string;
	readonly fixedGuardTypes?: import("@/lib/domain/placements").SaveToCasePlacement["fixedGuardTypes"];
	readonly skippedGuardTypes?: import("@/lib/domain/placements").SaveToCasePlacement["skippedGuardTypes"];
	readonly retypeIndex?: number;
	readonly createScalars?: import("@/lib/domain/placements").SaveToCasePlacement["createScalars"];
	readonly block: ReadSaveToCaseBlock;
	/** The segments its path's wrappers say, then `block`. */
	readonly segments: readonly SaveToCaseBlockSegment[];
	readonly target: ProposedTarget;
	readonly name?: {
		readonly text: string;
		readonly site: ClaimSite;
		/** The question whose answer the name is, where the block reads the
		 *  question's trimmed value the way a child's block written from HQ's
		 *  child case action does: its term, which no expression reading binds. */
		readonly answer?: DraftField;
		/** The question whose answer the name is, read as a path alone. */
		readonly readsField?: DraftField;
		readonly keepNameText?: true;
	};
	readonly owner?: ProposedOwner;
	readonly modifiedAt?: { readonly text: string; readonly site: ClaimSite };
	readonly modifiedBy?: { readonly text: string; readonly site: ClaimSite };
	readonly blankModifier?: true;
	readonly noCreateOwner?: true;
	readonly rename?: {
		readonly text: string;
		readonly site: ClaimSite;
		/** The question whose answer the own arm's name is, where its row
		 *  reads the question's trimmed value: its term, which no expression
		 *  reading binds. */
		readonly answer?: DraftField;
	};
	readonly retype?: string;
	readonly renameCondition?: ProposedBlock["retypeCondition"];
	readonly retypeExpression?: {
		readonly text: string;
		readonly site: ClaimSite;
	};
	readonly retypeCondition?: {
		readonly text: string;
		readonly site: ClaimSite;
	};
	readonly guardTypeExpressions?: readonly {
		readonly guard: GuardKind;
		readonly text: string;
		readonly site: ClaimSite;
	}[];
	readonly typeCalculation?: CaseTypeCalculation;
	readonly typeExpression?: { readonly text: string; readonly site: ClaimSite };
	readonly typeChoice?: {
		readonly text: string;
		readonly site: ClaimSite;
		readonly otherwise: string;
		readonly reapplyPrimaryAtEnd?: true;
		readonly keepPrimaryGuardLabel?: true;
	};
	readonly writes: readonly ProposedRow[];
	readonly links: readonly ProposedLink[];
	readonly condition?: { readonly text: string; readonly site: ClaimSite };
	/** A close in the block: an operation's own close, or the own close's condition. */
	readonly closes: boolean;
	readonly ownerCondition?: { readonly text: string; readonly site: ClaimSite };
	readonly ownerAfterCreate?: {
		readonly owner: ProposedOwner;
		readonly condition?: { readonly text: string; readonly site: ClaimSite };
		readonly keepOwnerTextAfterWrites?: true;
		readonly nativeUpdate?: {
			readonly position: number;
			readonly raw?: true;
			readonly guarded?: true;
		};
	};
	readonly closeCondition?: { readonly text: string; readonly site: ClaimSite };
	readonly place: HqPlace;
	/**
	 * The block read as a several-case form's shared update of every selected
	 * case, where it stands in that shape and prints as it: each row present
	 * only while its value is (`count(S) > 0 and string(S) != ''` for a
	 * question's answer as it is, else `string(S) != ''`), its group present
	 * while some row is, or always where the block links. By property, each
	 * row's condition after that presence and the generated sibling its value
	 * reads; the name's and the owner's rows have no condition of their own.
	 */
	readonly shared?: ReadonlyMap<string, SharedRow>;
}

/** One row of a block read as a several-case form's shared update. */
interface SharedRow {
	readonly rest?: { readonly text: string; readonly site: ClaimSite };
	readonly sibling?: GeneratedSibling;
}

interface FormBlocks {
	readonly proposals: ProposedBlock[];
	/** Every block that failed a test of pass 1, with the place its finding stands at. */
	readonly failed: {
		readonly block: ReadSaveToCaseBlock;
		readonly place: HqPlace;
		readonly claim: Claim<"refuse">;
		readonly detail?: FindingDetail;
		/** The node whose value makes the class if not the block's own node.
		 *  A guard inherits the owning block's site, including a bind outside the data tree. */
		readonly at?: XmlNode;
	}[];
	/** Generated guards are keyed by the full path of the block they protect. */
	readonly guards: Map<ReadSaveToCaseBlock, ReadSaveToCaseBlock[]>;
	/** Each registration index by the operation and member it fills. */
	readonly registrations: Map<string, Registered>;
	/** The own close read from a block of its own, which test 4 holds to the
	 *  emitter's print of it. */
	ownClose?: {
		readonly path: readonly [string, ...string[]];
		readonly condition?: { readonly text: string; readonly site: ClaimSite };
		readonly block: ReadSaveToCaseBlock;
		readonly segments: readonly SaveToCaseBlockSegment[];
		readonly place: HqPlace;
	};
}

/** The shapes of a form's own close block of its own
 *  (`caseOps.ts::saveToCaseBlockShape`): in a condition group of the root
 *  operations container, or, in a form whose menu selects several cases, in
 *  each selected case's row, in a condition group where the form closes
 *  under a condition. */
const OWN_CLOSE_SHAPES = {
	oneCase: new Set(["operations/condition/block"]),
	severalCases: new Set([
		"selected-cases/selected-case/operations/block",
		"selected-cases/selected-case/operations/condition/block",
	]),
} as const;

const READINGS = new WeakMap<DraftForm, FormBlocks>();

/** The place of the block a reading's operation `uuid` was read from. */
export function saveToCaseBlockPlace(
	form: DraftForm,
	uuid: Uuid,
): HqPlace | undefined {
	return READINGS.get(form)?.proposals.find((one) => one.uuid === uuid)?.place;
}

/** What pass 1 read of a form's Save to Case blocks. */
export function saveToCaseReading(form: DraftForm): FormBlocks | undefined {
	return READINGS.get(form);
}

const CONTAINER_SEGMENT: SourceTable<SaveToCaseBlockSegment> = tableOf({
	operations: "operations",
	// The group a published placement keeps a child's block in, which the
	// emitter writes where an operations group would stand (`caseOps.ts`,
	// `keptInSubcases`), under the placement's own path.
	subcases: "operations",
	condition: "condition",
	keyed: "keyed",
	"selected-cases": "selected-cases",
	"selected-case": "selected-case",
});

const SEGMENT_ORDER: readonly SaveToCaseBlockSegment[] = [
	"selected-cases",
	"selected-case",
	"operations",
	"keyed",
	"condition",
	"block",
];

function children(element: Element): Element[] {
	return element.children.filter(isTag);
}

/** Every element under `element`, in document order. */
function descendants(element: Element): Element[] {
	return children(element).flatMap((child) => [child, ...descendants(child)]);
}

function localName(element: Element): string {
	const colon = element.name.indexOf(":");
	return colon < 0 ? element.name : element.name.slice(colon + 1);
}

/** How many repeats a block stands inside: the repeat it stands in and each
 *  repeat above that one. A model iteration is one repeat. */
function repeatsAround(block: ReadSaveToCaseBlock): number {
	let count = 0;
	for (let field = block.repeat; field !== null; field = field.parent)
		if (field.kind === "repeat") count += 1;
	return count;
}

/** The scope a block stands in, including a group within the form or a row. */
function scopeOk(xform: ReadXForm, block: ReadSaveToCaseBlock): boolean {
	const first = block.wrappers[0];
	if (first === undefined) {
		const parent = xform.nodes.get(block.path.join("/"))?.parent;
		const role =
			parent === null || parent === undefined
				? undefined
				: xform.roles.get(parent);
		return (
			parent === null ||
			role?.kind === "query-row" ||
			(role?.kind === "field" &&
				(role.field.kind === "group" ||
					role.field.kind === "section" ||
					role.field.kind === "repeat"))
		);
	}
	const parent = first.parent;
	if (parent === null) return block.repeat === null;
	const role = xform.roles.get(parent);
	if (role?.kind === "query-row") return role.repeat === block.repeat;
	return (
		role?.kind === "field" &&
		((role.field.kind === "repeat" && role.field === block.repeat) ||
			role.field.kind === "group" ||
			role.field.kind === "section")
	);
}

function authoredCaseGroup(xform: ReadXForm, block: ReadSaveToCaseBlock) {
	const parent = block.wrappers[0]?.parent;
	if (parent == null) return;
	const role = xform.roles.get(parent);
	if (
		role?.kind === "field" &&
		(role.field.kind === "group" || role.field.kind === "section")
	)
		return role.field;
}

/** Each bind of a form with the steps of its path, read once per form, since every block of the
 *  form looks among the same binds. */
const BIND_STEPS = new WeakMap<
	readonly Element[],
	ReadonlyMap<Element, readonly string[] | undefined>
>();

function bindSteps(xform: ReadXForm) {
	const binds = xform.parsed.binds;
	const read = BIND_STEPS.get(binds);
	if (read !== undefined) return read;
	const paths = new Map<Element, readonly string[] | undefined>();
	for (const element of binds)
		paths.set(element, pathSteps(element.attribs.nodeset ?? ""));
	BIND_STEPS.set(binds, paths);
	return paths;
}

/** The binds of `form` on paths under `prefix`, by path relative to it. */
function bindsUnder(
	xform: ReadXForm,
	prefix: readonly string[],
): Map<string, Element> {
	const root = xform.parsed.dataRoot.name;
	const out = new Map<string, Element>();
	for (const [element, steps] of bindSteps(xform)) {
		if (steps === undefined || steps[0] !== "/" || steps[1] !== root) continue;
		const path = steps.slice(2);
		if (
			path.length < prefix.length ||
			!prefix.every((step, i) => path[i] === step)
		)
			continue;
		const key = path.slice(prefix.length).join("/");
		if (!out.has(key)) out.set(key, element);
	}
	return out;
}

/** Binds of an exact XML index leaf, even when its name cannot be parsed as
 * a portable XPath. A refusal never uses this path as a new expression. */
function sourceIndexBinds(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	identifier: string,
): readonly Element[] {
	const root = xform.parsed.dataRoot.name;
	const path = `/${[root, ...block.path, "case", "index", identifier].join("/")}`;
	return xform.parsed.binds.filter(
		({ attribs }) => attribs.nodeset?.trim() === path,
	);
}

/** Each bind under `prefix` after the first on its node (`bindsUnder` holds
 *  the first), which the xform stage reads as no bind of its node
 *  (`xform/model.ts::readBinds`): a block that holds one is no block Nova
 *  writes, and it stands under the block's finding. */
function laterBindsUnder(
	xform: ReadXForm,
	prefix: readonly string[],
): Element[] {
	const first = new Set(bindsUnder(xform, prefix).values());
	const root = xform.parsed.dataRoot.name;
	const paths = bindSteps(xform);
	return xform.parsed.binds.filter((element) => {
		if (first.has(element)) return false;
		const steps = paths.get(element);
		if (steps === undefined || steps[0] !== "/" || steps[1] !== root)
			return false;
		const path = steps.slice(2);
		return (
			path.length >= prefix.length &&
			prefix.every((step, i) => path[i] === step)
		);
	});
}

function setvaluesUnder(
	xform: ReadXForm,
	prefix: readonly string[],
): Element[] {
	return xform.setvalues
		.filter(
			(one) =>
				one.target !== undefined &&
				one.target.length >= prefix.length &&
				prefix.every((step, i) => one.target?.[i] === step),
		)
		.map((one) => one.element);
}

// ── Pass 1 ─────────────────────────────────────────────────────────────

interface BlockRead {
	readonly ok: boolean;
	/** The entry a failing block is, where the manifest names its class; else the block-shape entry. */
	readonly claim?: Claim<"refuse">;
	readonly detail?: FindingDetail;
	/** The node whose value makes a failing block's class, where that is not the block's own. */
	readonly at?: XmlNode;
	readonly proposal?: Omit<ProposedBlock, "uuid" | "id" | "action"> & {
		readonly kind: "create" | "update" | "close";
	};
}

/** The settings Vellum drops from its Save to Case bind list. A type
 *  belongs to a property only on a direct child of an action. Required
 *  includes the block itself, while constraints start inside it. Look up
 *  the actual target for each use, including a second bind on one node. */
function droppedBindSetting(
	xform: ReadXForm,
	{ element, attribute }: XmlNode,
): Claim<"refuse"> | undefined {
	if (
		attribute !== "type" &&
		attribute !== "constraint" &&
		attribute !== "required"
	)
		return;
	const path = bindSteps(xform).get(element);
	if (path?.[0] !== "/" || path[1] !== xform.parsed.dataRoot.name) return;
	const last = path.at(-1) ?? "";
	const onAttribute = last.startsWith("@");
	const target = xform.nodes.get(
		path.slice(2, onAttribute ? -1 : undefined).join("/"),
	);
	if (target === undefined) return;
	if (target.role !== "SaveToCase" && !isInsideBlock(target)) return;
	if (attribute === "constraint") {
		if (
			onAttribute
				? !Object.hasOwn(target.element.attribs, last.slice(1))
				: target.role === "SaveToCase"
		)
			return;
		return SAVE_TO_CASE_CLAIMS.leafConstraint;
	}
	if (onAttribute) return;
	if (attribute === "required") return SAVE_TO_CASE_CLAIMS.leafRequired;
	const action = target.parent;
	const transaction = action?.parent;
	return action !== null &&
		["create", "update", "index"].includes(localName(action.element)) &&
		transaction?.parent?.role === "SaveToCase" &&
		localName(transaction.element) === "case" &&
		elementNamespace(
			transaction.element,
			xform.parsed.scope(transaction.element),
		) === CASE_TRANSACTION_NS
		? SAVE_TO_CASE_CLAIMS.leafType
		: undefined;
}

/** The questions a block's form reads, by data path, for capture links and keys. */
function fieldAt(
	xform: ReadXForm,
	path: readonly string[],
): DraftField | undefined {
	const node = xform.nodes.get(path.join("/"));
	const role = node === undefined ? undefined : xform.roles.get(node);
	return role?.kind === "field" ? role.field : undefined;
}

/** Only a whole answer path can supply the presence check. A bare path at
 * the top of a calculate starts at the update leaf, just like current(). */
function rowAnswer(
	xform: ReadXForm,
	node: FormSyntax | undefined,
	rowPath: readonly string[],
): DraftField | undefined {
	if (node === undefined) return;
	const path = resolveContextPath(node, rowPath, xform.parsed.dataRoot.name, {
		leadingParentsOnly: true,
		allowRelative: true,
	});
	return path === undefined ? undefined : fieldAt(xform, path);
}

/** A direct answer bypasses the expression reader. As in bindFieldPaths,
 * only a question in this row or an enclosing row already uses current().
 * The final block comparison still checks the full climb from the bind. */
function directAnswerSpelling(
	node: FormSyntax | undefined,
	rowPath: readonly string[],
	root: string,
	field: DraftField,
): "relative" | "current" | undefined {
	if (!node || relativeContextPathSteps(node) === undefined) return;
	if (resolveContextPath(node, rowPath, root) === undefined) return "relative";
	const repeat = repeatOfField(field);
	if (repeat?.node.path.every((step, index) => rowPath[index] === step)) return;
	return "current";
}

/**
 * The question whose trimmed value `text` reads, where it is a path alone to
 * the node the emitter writes beside a question for a case name
 * (`nova_trimmed_<question>`), the node then settled as generated; else
 * nothing, and the node left to the first pass.
 */
function trimmedValueOf(
	ctx: ReadContext,
	xform: ReadXForm,
	text: string,
	context: readonly string[],
): DraftField | undefined {
	const sibling = generatedSiblingOf(xform, text, context);
	if (sibling?.purpose !== "trimmed") return undefined;
	settleSibling(ctx, xform, sibling);
	return sibling.field;
}

/** A node the emitter writes beside a question for a case write: its link
 *  to a capture, its date and time as text, or its trimmed value. */
interface GeneratedSibling {
	readonly node: DataNode;
	readonly purpose: "url" | "datetime" | "trimmed";
	/** The question it belongs to. */
	readonly field: DraftField;
}

/** The sibling `text` reads, where it is a path alone to one; else nothing. */
function generatedSiblingOf(
	xform: ReadXForm,
	text: string,
	context: readonly string[],
): GeneratedSibling | undefined {
	const node = parse(text);
	const path =
		node === undefined
			? undefined
			: resolveContextPath(node, context, xform.parsed.dataRoot.name);
	const target =
		path === undefined ? undefined : xform.nodes.get(path.join("/"));
	const role = target === undefined ? undefined : xform.roles.get(target);
	if (
		target === undefined ||
		(role?.kind !== "generated" && role?.kind !== "generated-candidate") ||
		(role.purpose !== "url" &&
			role.purpose !== "datetime" &&
			role.purpose !== "trimmed") ||
		role.owner === null
	)
		return undefined;
	const ownerRole = xform.roles.get(role.owner);
	if (ownerRole?.kind !== "field") return undefined;
	return { node: target, purpose: role.purpose, field: ownerRole.field };
}

/** Settles a sibling a block reads as generated, where it is a candidate. */
function settleSibling(
	ctx: ReadContext,
	xform: ReadXForm,
	sibling: GeneratedSibling,
): void {
	const role = xform.roles.get(sibling.node);
	if (
		role?.kind === "generated-candidate" &&
		xform.candidates.includes(sibling.node)
	)
		ctx.writeDraft(() => xform.settle(sibling.node, "generated"));
}

/** The capture `text` builds HQ's form-attachment address over, as Nova's
 *  emitter writes it (`xform/captureUrlNode.ts::captureUrlCalculate`), where it
 *  builds one. */
function captureAddressOf(text: string, root: string): string | undefined {
	const syntax = parse(text);
	const target = syntax === undefined ? undefined : attachmentTargetIn(syntax);
	return target === undefined
		? undefined
		: inside(text, captureUrlCalculate(holeWire(), target, root));
}

/**
 * The value of a row, its wrappers taken off: a capture's link over the
 * capture it reads; else the text inside the date-and-time spelling of each
 * leaf (a clock read put back from its `nova_instant_` node), inside the
 * trim. `earlier` where the whole value is the spelling Nova wrote before.
 */
function rowValue(
	xform: ReadXForm,
	text: string,
	rowPath: readonly string[],
	blockName: string,
): {
	readonly value: ProposedRow["value"] | undefined;
	readonly text: string;
	readonly earlier: boolean;
} {
	const root = xform.parsed.dataRoot.name;
	const capture = captureAddressOf(text, root);
	if (capture !== undefined) {
		const node = parse(capture);
		const path =
			node === undefined ? undefined : resolveContextPath(node, rowPath, root);
		const field = path === undefined ? undefined : fieldAt(xform, path);
		if (field !== undefined)
			return { value: { kind: "capture", field }, text, earlier: false };
	}
	const earlier = inside(text, typedInstantValue(holeWire()));
	if (earlier !== undefined)
		return { value: undefined, text: earlier, earlier: true };
	return {
		value: undefined,
		text: leafValues(text, rowPath, storedClockNodes(xform, blockName)),
		earlier: false,
	};
}

/**
 * Where a row's value may read a clock node: the form's root name, and the
 * calculate of the node at a path where that node is one the allocator names
 * for the block's operation (`generatedBaseName("instant", <the block's
 * name>, n)`), else undefined. The stored form's and the emitted form's are
 * read alike, so a row in the spelling Nova wrote before can be compared with
 * the emitter's by the value both hold.
 */
interface ClockNodes {
	readonly root: string;
	readonly calculateAt: (path: readonly string[]) => string | undefined;
}

/** Whether `name` is one of the first `bound` clock node names of the block named `blockName`. */
function isClockNodeName(
	name: string,
	blockName: string,
	bound: number,
): boolean {
	for (let n = 1; n <= bound; n += 1)
		if (
			isAllocatedName(name, generatedBaseName("instant", blockName, String(n)))
		)
			return true;
	return false;
}

function storedClockNodes(xform: ReadXForm, blockName: string): ClockNodes {
	return {
		root: xform.parsed.dataRoot.name,
		calculateAt: (path) => {
			const target = xform.nodes.get(path.join("/"));
			if (
				target === undefined ||
				!isClockNodeName(target.name, blockName, xform.caseRegion.length)
			)
				return undefined;
			return xform.binds.get(target)?.logic.calculate;
		},
	};
}

function emittedClockNodes(
	emitted: FormSourceModel,
	blockName: string,
): ClockNodes {
	return {
		root: emitted.dataRoot.name,
		calculateAt: (path) => {
			const node = modelNodeAt(emitted, path);
			if (
				node === undefined ||
				!isClockNodeName(node.name, blockName, emitted.binds.length)
			)
				return undefined;
			return node.calculate;
		},
	};
}

/** `text` with each leaf's stored date-and-time spelling taken off and each
 *  clock node's read replaced by the leaf its calculate holds; test 4 holds
 *  a clock node to the emitter's. */
function leafValues(
	text: string,
	rowPath: readonly string[],
	clocks: ClockNodes,
): string {
	const tree = parse(text);
	if (tree === undefined) return text;
	const replacements: { from: number; to: number; text: string }[] = [];
	/** The leaf a `nova_instant_` node's calculate holds, where `read` is a read of one. */
	const clockLeaf = (read: FormSyntax | undefined): string | undefined => {
		if (read === undefined) return undefined;
		const path = resolveContextPath(read, rowPath, clocks.root);
		const calculate = path === undefined ? undefined : clocks.calculateAt(path);
		return calculate === undefined
			? undefined
			: inside(calculate, typedInstantValue(holeWire()));
	};
	// Each node is matched against the templates as a node of the one tree read from `text`,
	// so a walk of the tree reads the text once, never once a node.
	const storedTemplate = storedInstantValue(holeWire());
	const clockTemplate = storedClockValue(holeWire());
	const visit = (node: FormSyntax): void => {
		const own = text.slice(node.from, node.to);
		const stored = insideNode(node, text, storedTemplate);
		if (stored !== undefined && own !== stored) {
			// The typed leaf inside may itself be a clock node's read.
			replacements.push({
				from: node.from,
				to: node.to,
				text: `(${leafValues(stored, rowPath, clocks)})`,
			});
			return;
		}
		// A clock read: the stored text of a `nova_instant_` node, or the node read alone.
		const clockRead = insideNode(node, text, clockTemplate);
		const leaf = clockLeaf(clockRead === undefined ? node : parse(clockRead));
		if (leaf !== undefined) {
			replacements.push({ from: node.from, to: node.to, text: `(${leaf})` });
			return;
		}
		for (const child of syntaxChildren(node)) visit(child);
	};
	visit(tree);
	if (replacements.length === 0) return text;
	let out = "";
	let at = 0;
	for (const one of replacements.sort((a, b) => a.from - b.from)) {
		out += text.slice(at, one.from) + one.text;
		at = one.to;
	}
	return out + text.slice(at);
}

function syntaxChildren(node: FormSyntax): FormSyntax[] {
	switch (node.kind) {
		case "group":
		case "negative":
		case "axis":
			return [node.value];
		case "child":
			return node.left === undefined ? [node.step] : [node.left, node.step];
		case "filter":
			return [node.base, node.where];
		case "binary":
			return [node.left, node.right];
		case "call":
			return [...node.args];
		default:
			return [];
	}
}

/** The conjuncts of an `and` chain, left to right, each with the brackets
 *  around it, so its span is a whole expression. */
function conjuncts(node: FormSyntax): FormSyntax[] {
	let at = node;
	while (at.kind === "group") at = at.value;
	return at.kind === "binary" && at.op === "and"
		? [...conjuncts(at.left), ...conjuncts(at.right)]
		: [node];
}

/** The conjuncts `parts` of `text` joined again by `and`: each is a whole
 *  expression with its own brackets, and an operand of `and`, so the join
 *  states their conjunction. */
function conjunction(text: string, parts: readonly FormSyntax[]): string {
	return parts.map((part) => text.slice(part.from, part.to)).join(" and ");
}

/** The operands of an `or` chain, left to right, as `conjuncts` gives an
 *  `and` chain's. */
function disjuncts(node: FormSyntax): FormSyntax[] {
	let at = node;
	while (at.kind === "group") at = at.value;
	return at.kind === "binary" && at.op === "or"
		? [...disjuncts(at.left), ...disjuncts(at.right)]
		: [node];
}

/** The segments of a several-case form's shared update of every selected
 *  case (`basicCaseSlots.ts::ownOrCreateBlockShape` for the own arm). */
const SHARED_UPDATE_SEGMENTS: readonly SaveToCaseBlockSegment[] = [
	"selected-cases",
	"selected-case",
	"operations",
	"condition",
	"block",
];

/** Compare a shared row's presence from its enclosing condition group.
 * A form answer and the selected ID take the same route from there on.
 * Remove only the extra climb from the property. A bare path inside a
 * predicate starts at its candidate, while current() still starts at the
 * bind. Never equate leaving a repeat and re-entering it with staying. */
function presenceAtGroup(
	text: string,
	row: readonly string[],
	group: readonly string[],
): string {
	const syntax = parse(text);
	if (!syntax || !group.every((name, i) => row[i] === name)) return text;
	const climb = row.length - group.length + 1;
	const replacements: { node: FormSyntax; path: string }[] = [];
	const predicates = new Set<FormSyntax>();
	let predicateEnd = -1;
	visitSyntax(syntax, (node) => {
		if (node.kind === "filter") predicates.add(node.where);
		if (predicates.has(node)) predicateEnd = Math.max(predicateEnd, node.to);
		if (node.kind !== "child") return;
		const steps = relativeContextPathSteps(node);
		if (steps?.length !== climb || !steps.every((step) => step === ".."))
			return;
		const current = resolveContextPath(node, row, "data") !== undefined;
		if (!current && node.from < predicateEnd) return;
		replacements.push({ node, path: current ? "current()/.." : ".." });
	});
	for (const { node, path } of replacements.reverse())
		text = text.slice(0, node.from) + path + text.slice(node.to);
	return text;
}

/**
 * A shared update row's relevance split at the presence the emitter leads
 * it with (`caseOps.ts`, the several-case form's own case): `count(S) > 0
 * and string(S) != ''` where the row saves a question's answer as it is,
 * else `string(S) != ''`, `S` the row's value; then the row's own condition.
 * Nothing where it does not lead so.
 */
function presenceSplit(
	relevant: string | undefined,
	value: string,
): { readonly presence: string; readonly rest?: string } | undefined {
	const tree = parse(relevant);
	if (relevant === undefined || tree === undefined) return undefined;
	const parts = conjuncts(tree);
	const holds = (part: FormSyntax | undefined, template: WireExpr): boolean => {
		if (part === undefined) return false;
		const hole = inside(relevant.slice(part.from, part.to), template);
		return (
			hole !== undefined && sameXPathText(hole, value, { ruleSet: "form" })
		);
	};
	const present = w.gt(w.call("count", [holeWire()]), w.num(0));
	const filled = w.ne(w.call("string", [holeWire()]), w.str(""));
	const lead =
		holds(parts[0], present) && holds(parts[1], filled)
			? 2
			: holds(parts[0], filled)
				? 1
				: 0;
	if (lead === 0) return undefined;
	const rest = parts.slice(lead);
	return {
		presence: conjunction(relevant, parts.slice(0, lead)),
		...(rest.length > 0 && { rest: conjunction(relevant, rest) }),
	};
}

/** A row's condition, its presence conjunct `count(A) > 0` taken off where
 *  the row saves the answer `A` as it is. */
function rowCondition(
	relevant: string | undefined,
	value: string,
	presenceApplies: boolean,
): string | undefined {
	if (relevant === undefined) return undefined;
	if (!presenceApplies) return relevant;
	const tree = parse(relevant);
	if (tree === undefined) return relevant;
	const parts = conjuncts(tree);
	const first = parts[0];
	if (first === undefined) return relevant;
	const presence = inside(
		relevant.slice(first.from, first.to),
		w.gt(w.call("count", [holeWire()]), w.num(0)),
	);
	if (
		presence === undefined ||
		!sameXPathText(presence, value, { ruleSet: "form" })
	)
		return relevant;
	const rest = parts.slice(1);
	if (rest.length === 0) return undefined;
	return conjunction(relevant, rest);
}

/**
 * Why a block's `update/<property>` row is a write Nova holds nowhere, read
 * where the row is read so a reading holds no write the commit gate refuses
 * (`validator/rules/caseOperations.ts`). HQ's form builder takes any
 * name its grammar admits (`saveToCase.js::validatePropertyNameChars`), HQ's
 * build checks no block's keys (`IndexedFormBaseValidator.check_case_properties`
 * reads only the actions'), and HQ's server applies the block's `<update>` as
 * any other (`update_strategy.py::SqlCaseUpdateStrategy._apply_update_action`):
 *
 * - `location_id` and `hq_user_id` are rows as any other: HQ's server keeps
 *   the first as the case's location column and copies the second into its
 *   external id, as the case store does;
 * - on the worker's record, whose writes the gate holds to a worker property
 *   the reading declares (`validateWorkerRecordProperty`), every other name
 *   but one (`worldEntities.ts::holdsWorkerRecordWrite`): a key HQ's user-case
 *   sync writes over (`USERCASE_BUILT_IN_KEYS`). A `case_type` row is read
 *   before this (`workerRetype`).
 *   A direct worker-record block can update `case_name` and `owner_id` as
 *   case facets. A profile sync can later write the profile name and owner
 *   again (`callcenter/sync_usercase.py::_get_user_case_fields`). A
 *   name no worker property takes (`validator/userPropertySlug.ts`):
 *   `workerKey`;
 * - on any other case, the block's own facets are none: `case_type` (a
 *   retype) is read before this, and `case_name` (a rename) and `owner_id`
 *   (the owner) after it. The block can also save the opening day and the
 *   `name` leaf that HQ applies after its ordinary rename;
 * - every other name the gate reserves for an operation's write is a leaf the
 *   block saves as written (`isSavedFormCustomCaseProperty`,
 *   `isDeviceOnlySavedCaseUpdateProperty`): CommCare HQ keeps it as a
 *   property of that name or takes the value from the block's header, and
 *   Core keeps the leaf (`proof/editors/test_save_to_case_type_expression.py::
 *   test_saved_case_keys_can_hold_properties_beside_case_metadata`), each
 *   row claimed under `reservedKey` (`savedReservedRows`);
 * - a name outside the operation's property grammar,
 *   which HQ's form builder marks as an error and Nova's emitter never
 *   writes, is a block outside Nova's own shape (`"outside"`).
 */
function refusedRowKey(
	property: string,
	target: ProposedTarget,
): Claim<"refuse"> | "outside" | undefined {
	if (target.kind === "worker-record") {
		if (sourceWritePropertyProblem(property) !== undefined) return "outside";
		return holdsWorkerBlockRow(property)
			? undefined
			: SAVE_TO_CASE_CLAIMS.workerKey;
	}
	if (targetsWorkerRecord(target)) {
		if (sourceWritePropertyProblem(property) !== undefined) return "outside";
		return holdsWorkerRecordWrite(property) ||
			isSavedCasePropertySharingMetadata(property)
			? undefined
			: SAVE_TO_CASE_CLAIMS.workerKey;
	}
	if (property === "case_name" || property === "owner_id") return undefined;
	// A row HQ's form builder reads as the block's close
	// (`questionId.ts::sourceWritePropertyProblem`), which no block Nova
	// writes holds: the gate refuses the property
	// (`CASE_PROPERTY_NAME_FORM_BUILDER_CANNOT_KEEP`).
	if (sourceWritePropertyProblem(property) !== undefined) return "outside";
	if (isSavedFormReservedCaseUpdateProperty(property)) return undefined;
	if (!isCaseOperationProperty(property)) return "outside";
	return undefined;
}

/** The rows of a block's own `case/update` that
 *  `isSavedFormReservedCaseUpdateProperty` names,
 *  in a block of any case but the worker's record (whose rows the gate holds
 *  to its own names, `workerKey`). Which case that is follows the case the
 *  block reaches, as `refusedRowKey` decides, never the type label the block
 *  was saved with, which neither runtime reads; a block no proposal reads
 *  has only its label to go by. */
function savedReservedRows(
	xform: ReadXForm,
	block: Element,
	target: ProposedTarget | undefined,
): ReadonlySet<Element> {
	if (
		target === undefined
			? block.attribs["vellum:case_type"] === USERCASE_CASE_TYPE
			: targetsWorkerRecord(target)
	)
		return new Set();
	const inCase = (element: Element) =>
		elementNamespace(element, xform.parsed.scope(element)) ===
		CASE_TRANSACTION_NS;
	const step = (from: Element | undefined, name: string) =>
		from === undefined
			? undefined
			: children(from).find(
					(child) => localName(child) === name && inCase(child),
				);
	const update = step(step(block, "case"), "update");
	return new Set(
		update === undefined
			? []
			: children(update).filter((row) =>
					isSavedFormReservedCaseUpdateProperty(localName(row)),
				),
	);
}

/** The repeat `field` stands in, nearest first; null at the form's root. */
function enclosingRepeat(
	xform: ReadXForm,
	field: DraftField,
): DraftField | null | undefined {
	const walk = (
		parent: DraftField | null,
		repeat: DraftField | null,
	): DraftField | null | undefined => {
		for (const child of xform.childrenOf(parent)) {
			if (child === field) return repeat;
			const found = walk(child, child.kind === "repeat" ? child : repeat);
			if (found !== undefined) return found;
		}
		return undefined;
	};
	return walk(null, null);
}

/** A later owner needs its own scalar check in the generated guard. */
function laterOwnerGuardIsHeld(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	condition: string | undefined,
): boolean {
	const name = block.path.at(-1);
	if (name === undefined) return false;
	const guard = xform.saveToCaseBlocks.find(
		(candidate) =>
			candidate.element.parent === block.element.parent &&
			isAllocatedName(
				candidate.path.at(-1) ?? "",
				generatedBaseName("guard", name, "text"),
			),
	);
	if (guard === undefined) return false;
	const calculation = bindsUnder(xform, guard.path).get("case/@case_id")
		?.attribs.calculate;
	const root = parse(calculation);
	if (
		calculation === undefined ||
		root?.kind !== "call" ||
		root.name !== "if" ||
		root.args.length !== 3 ||
		root.args[0] === undefined
	)
		return false;
	const predicates = conjuncts(root.args[0]);
	const ownerPath = `current()/../../../${name}/case/update/owner_id`;
	if (condition === undefined) {
		return [
			`string-length(${ownerPath}) > 0`,
			`string-length(${ownerPath}) <= 255`,
		].every((expected) =>
			predicates.some((predicate) =>
				sameXPathText(
					calculation.slice(predicate.from, predicate.to),
					expected,
					{ ruleSet: "form" },
				),
			),
		);
	}
	const length = w.call("string-length", [
		w.current([
			w.parent(),
			w.parent(),
			w.parent(),
			w.step(name),
			w.step("case"),
			w.step("update"),
			w.step("owner_id"),
		]),
	]);
	const check = w.or(
		w.not(holeWire()),
		w.and(w.gt(length, w.num(0)), w.lte(length, w.num(255))),
	);
	// The emitter prints the row's condition again at this guard's ID.
	// Match the scalar check here and let the final emitted-block comparison
	// verify the relocated condition along with the other checks.
	return predicates.some(
		(predicate) => insideNode(predicate, calculation, check) !== undefined,
	);
}

/** An existing Nova text guard marks the legacy two-type representation. An
 * ordinary Vellum calculation with two choices keeps its full expression. */
function caseTypeChoiceGuard(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	primary: string,
): "restore" | "chosen" | "computed" | undefined {
	const name = block.path.at(-1);
	const parent = block.element.parent;
	if (name === undefined || parent === null || !isTag(parent)) return undefined;
	const siblings = children(parent);
	const next = siblings[siblings.indexOf(block.element) + 1];
	const guard = xform.saveToCaseBlocks.find(
		(candidate) => candidate.element === next,
	);
	if (
		guard === undefined ||
		!isAllocatedName(
			guard.path.at(-1) ?? "",
			generatedBaseName("guard", name, "text"),
		)
	)
		return undefined;
	const label = guard.element.attribs["vellum:case_type"];
	if (label !== "" && (label !== primary || block.repeat !== null))
		return undefined;
	const calculate = bindsUnder(xform, guard.path).get("case/update/case_type")
		?.attribs.calculate;
	if (label === primary && literalOf(calculate) === primary) return "restore";
	return calculate !== undefined &&
		sameXPathText(
			calculate,
			`current()/../../../../${name}/case/create/case_type`,
			{ ruleSet: "form" },
		)
		? label === primary
			? "chosen"
			: "computed"
		: undefined;
}

/** The generated guard keeps the type the create calculated when it writes
 * back to that same case. This distinguishes older ungrouped type formulas
 * from the earlier fixed-type shapes that wrote the fixed label again. */
function hasCalculatedCreateTypeGuard(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
): boolean {
	const name = block.path.at(-1);
	if (name === undefined) return false;
	return GUARD_KINDS.some((kind) =>
		guardsBeside(xform, block, xform.saveToCaseBlocks, kind).some(
			(guard) =>
				guard.element.attribs["vellum:case_type"] === "" &&
				bindReadsCalculatedCaseType(
					bindsUnder(xform, guard.path).get("case/update/case_type")?.attribs
						.calculate,
					[...guard.path, "case", "update", "case_type"],
					[...block.path, "case", "create", "case_type"],
					xform.parsed.dataRoot.name,
				),
		),
	);
}

function bindReadsCalculatedCaseType(
	calculate: string | undefined,
	from: readonly string[],
	to: readonly string[],
	root: string,
): boolean {
	const expression = parse(calculate);
	const path =
		expression === undefined
			? undefined
			: resolveContextPath(expression, from, root);
	return path !== undefined && path.join("/") === to.join("/");
}

/** A legacy type choice cannot supply the ID to another effect. A growable
 * type formula can. Recognize the existing wire consumers before picking
 * the narrower interpretation of an ungrouped two-type expression. */
function createIdHasConsumers(
	xform: ReadXForm,
	producer: ReadSaveToCaseBlock,
	idPath: readonly string[],
): boolean {
	const expected = idPath.join("/");
	const root = xform.parsed.dataRoot.name;
	const usesId = (paths: readonly string[], text: string | undefined) => {
		const expression = parse(text);
		if (expression === undefined) return false;
		let uses = false;
		visitSyntax(expression, (node) => {
			if (
				!uses &&
				resolveContextPath(node, paths, root, {
					leadingParentsOnly: true,
					allowRelative: true,
				})?.join("/") === expected
			)
				uses = true;
		});
		return uses;
	};
	const ownGuards = new Set(
		GUARD_KINDS.flatMap((kind) =>
			guardsBeside(xform, producer, xform.saveToCaseBlocks, kind),
		),
	);
	const ignoredPaths = [producer, ...ownGuards].map(
		({ path }) => `${path.join("/")}/`,
	);
	for (const [node, read] of xform.binds) {
		if (ignoredPaths.some((path) => `${node.path.join("/")}/`.startsWith(path)))
			continue;
		if (Object.values(read.logic).some((value) => usesId(node.path, value)))
			return true;
	}
	for (const block of xform.saveToCaseBlocks) {
		if (block === producer || ownGuards.has(block)) continue;
		for (const [path, bind] of bindsUnder(xform, block.path)) {
			const from = [...block.path, ...path.split("/")];
			if (
				usesId(from, bind.attribs.calculate) ||
				usesId(from, bind.attribs.relevant)
			)
				return true;
		}
	}
	return xform.setvalues.some(
		({ target, value }) => target && usesId(target, value),
	);
}

/** Legacy type choices cannot read the ID of another case change. */
function typeConditionReadsCreateId(
	xform: ReadXForm,
	typePath: readonly string[],
	condition: FormSyntax,
): boolean {
	const root = xform.parsed.dataRoot.name;
	const caseIds = new Set(
		xform.saveToCaseBlocks.map(({ path }) =>
			[...path, "case", "@case_id"].join("/"),
		),
	);
	let readsCaseId = false;
	visitSyntax(condition, (node) => {
		if (readsCaseId) return;
		const path = resolveContextPath(node, typePath, root, {
			leadingParentsOnly: true,
			allowRelative: true,
		});
		if (path !== undefined && caseIds.has(path.join("/"))) readsCaseId = true;
	});
	return readsCaseId;
}

/** Whether a case block's value at `path` (from the form's data root) is
 *  empty on every submission: no bind calculates it, no setvalue sets it,
 *  and the source holds `stored`, which is empty once Core trims it where
 *  it trims (`trim`) and empty as it stands where it does not. */
function alwaysEmpty(
	xform: ReadXForm,
	path: readonly string[],
	calculate: string | undefined,
	stored: string | undefined,
	trim: boolean,
): boolean {
	if (calculate !== undefined) return false;
	const at = path.join("/");
	if (xform.setvalues.some((one) => one.target?.join("/") === at)) return false;
	if (stored === undefined) return true;
	// Java's `String.trim`, as `CaseXmlParser.createCase` reads a create's child.
	return trim
		? [...stored].every((character) => character.charCodeAt(0) <= 0x20)
		: stored === "";
}

/** The text an element holds, its children's text joined. */
function elementText(element: Element): string {
	return element.children
		.map((child) =>
			isTag(child) ? elementText(child) : isText(child) ? child.data : "",
		)
		.join("");
}

/**
 * The part of a block that makes a device refuse the block whenever the
 * form submits it, by the block's structure alone, as HQ's form builder
 * saves a Save to Case question whose required field is left empty: Core
 * reads every case block of a submission on Android and in Web Apps
 * (`FormplayerCaseXmlParser`) through `CaseXmlParser.parse`, which refuses
 * the whole submission where
 *
 * - the block's `case_id` or `date_modified` is empty
 *   (`CaseXmlParserUtil.validateMandatoryProperty`): the Case ID of an
 *   update, a close, a link or a block with no action, or the Date Modified,
 *   left empty, which leaves its bind without a calculation; and
 * - a create holds no `case_type` or no `case_name`, or holds anything else
 *   than those and `owner_id` (`createCase`, "One of [case_type, case_name]
 *   is missing" and "Expected one of [case_type, owner_id, case_name]"), or
 *   its owner is empty: an `owner_id` that is empty, or none and an empty
 *   `user_id` ("One of [user_id, owner_id] is missing").
 *
 * Once HQ's form builder saves a create with no Case Name or Case Type, HQ's
 * build refuses it as well, over the properties the save records
 * (`helpers/validators.py::IndexedFormBaseValidator.check_save_to_case_references`),
 * so that create has an entry of its own (`createWithoutTypeOrName`), whose
 * fix is the same, and whose finding says CommCare HQ may not build it.
 * A create's own id is read with its create (`readBlock`). Undefined where
 * the structure is one Core reads.
 */
function deviceRefusedStructure(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	caseElement: Element,
	parts: ReadonlyMap<string, Element>,
	calc: (key: string) => string | undefined,
): { readonly at: Element; readonly claim: Claim<"refuse"> } | undefined {
	const refused = deviceRefusedPart(xform, block, caseElement, parts, calc);
	if (refused === undefined) return undefined;
	return {
		at: refused.at,
		claim: refused.missingTypeOrName
			? SAVE_TO_CASE_CLAIMS.createWithoutTypeOrName
			: SAVE_TO_CASE_CLAIMS.deviceRefuses,
	};
}

function deviceRefusedPart(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	caseElement: Element,
	parts: ReadonlyMap<string, Element>,
	calc: (key: string) => string | undefined,
): { readonly at: Element; readonly missingTypeOrName?: true } | undefined {
	const casePath = [...block.path, "case"];
	const header = (name: "case_id" | "date_modified" | "user_id") =>
		alwaysEmpty(
			xform,
			[...casePath, `@${name}`],
			calc(`case/@${name}`),
			caseElement.attribs[name],
			false,
		);
	const create = parts.get("create");
	if (create === undefined && header("case_id")) return { at: caseElement };
	if (header("date_modified")) return { at: caseElement };
	if (create === undefined) return undefined;
	const fields = children(create);
	const named = (name: string) =>
		fields.find((field) => localName(field) === name);
	const other = fields.find(
		(field) =>
			!["case_type", "case_name", "owner_id"].includes(localName(field)),
	);
	if (other !== undefined) return { at: other };
	if (named("case_type") === undefined || named("case_name") === undefined)
		return { at: create, missingTypeOrName: true };
	const owner = named("owner_id");
	if (owner === undefined)
		return header("user_id") ? { at: create } : undefined;
	return alwaysEmpty(
		xform,
		[...casePath, "create", "owner_id"],
		calc("case/create/owner_id"),
		elementText(owner),
		true,
	)
		? { at: owner }
		: undefined;
}

/** Reads one block's content into its proposal, or the finding it is. */
function readBlock(
	ctx: ReadContext,
	form: DraftForm,
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	place: HqPlace,
	earlierCreates: ReadonlyMap<string, SelectedReach>,
): BlockRead {
	const root = xform.parsed.dataRoot.name;
	const advanced = advancedCaseReading(form);
	const selectionForId = (text: string) => {
		if (!advanced) return undefined;
		const ids = sourceAdvancedLoadIds(ctx, form);
		const selections = advanced.worker
			? [...advanced.chosen, advanced.worker]
			: advanced.chosen;
		return selections.find(({ tag }) => {
			const datum = ids.get(tag);
			return (
				datum !== undefined &&
				sameXPathText(text, serializeForm(sessionDataRef(datum)), {
					ruleSet: "form",
				})
			);
		});
	};
	const fail = (
		claim: Claim<"refuse">,
		detail?: FindingDetail,
		at?: Element,
	): BlockRead => ({
		ok: false,
		claim,
		...(detail !== undefined && { detail }),
		...(at !== undefined && { at: { element: at } }),
	});
	// An element HQ's form builder cannot open a form holding, at any depth
	// (`questionId.ts::stopsFormBuilder`): the block's own name, which is the
	// question's id there, a row's or a link's. The gate refuses each, as the
	// operation's id (`CASE_OPERATION_INVALID_ID`), as a property a block writes
	// (`CASE_PROPERTY_NAME_FORM_BUILDER_CANNOT_KEEP`) or as a link's name
	// (`CASE_OPERATION_LINK_INVALID`).
	const unopenable = [block.element, ...descendants(block.element)].find(
		(element) => stopsFormBuilder(localName(element)),
	);
	if (unopenable !== undefined)
		return fail(
			X.questionIdGrammar,
			{ name: localName(unopenable) },
			unopenable,
		);
	const caseElement = children(block.element).find(
		(child) => localName(child) === "case",
	);
	if (caseElement === undefined) return { ok: false };
	const parts = new Map(
		children(caseElement).map((child) => [localName(child), child]),
	);
	const binds = bindsUnder(xform, block.path);
	const bindAt = (key: string) => binds.get(key);
	const calc = (key: string) => bindAt(key)?.attribs.calculate;
	const failBind = (
		claim: Claim<"refuse">,
		element: Element,
		attribute: "relevant" | "constraint" | "required" | "type" | "calculate",
	): BlockRead => ({ ok: false, claim, at: { element, attribute } });
	const refusedPart = deviceRefusedStructure(
		xform,
		block,
		caseElement,
		parts,
		calc,
	);
	if (refusedPart !== undefined)
		return fail(refusedPart.claim, undefined, refusedPart.at);
	const casePath = [...block.path, "case"];
	const idPath = [...casePath, "@case_id"];
	const idBind = bindAt("case/@case_id");
	const idCalculate = idBind?.attribs.calculate;
	const rootSetvalue = xform.setvalues.find(
		(one) =>
			one.event === "xforms-ready" &&
			one.target?.join("/") === idPath.join("/"),
	);
	const creates = parts.has("create");
	const basic = basicCaseReading(form);
	const targetText = idCalculate;
	if (
		!creates &&
		(parts.has("update") || parts.has("close")) &&
		basic?.type === "registration" &&
		targetText !== undefined &&
		sameXPathText(
			targetText,
			serializeForm(sessionDataRef(`case_id_new_${basic.caseType}_0`)),
			{ ruleSet: "form" },
		) &&
		!isCall(bindAt("case")?.attribs.relevant, "false") &&
		!block.wrappers.some((wrapper) =>
			isCall(xform.binds.get(wrapper)?.logic.relevant, "false"),
		) &&
		!xform.saveToCaseBlocks
			.slice(0, xform.saveToCaseBlocks.indexOf(block))
			.some((earlier) =>
				children(earlier.element).some(
					(child) =>
						localName(child) === "case" &&
						children(child).some((part) => localName(part) === "create"),
				),
			)
	) {
		// HQ appends the Basic create after the authored case changes. This
		// entry supplies a new UUID, and Core cannot apply the earlier block.
		return fail(SAVE_TO_CASE_CLAIMS.beforeManagedCreate);
	}
	const createTypeText = creates ? calc("case/create/case_type") : undefined;
	const literalType = literalOf(createTypeText);
	const savedLabel = block.element.attribs["vellum:case_type"];
	// A create's saved label its own calculation overrides is the editor's
	// alone: read the type the calculation gives, and keep the label to write
	// back as it was saved.
	const syntax = parse(createTypeText);
	// A bare quoted type saved with a blank label is a fixed type HQ's form
	// builder first saved in its expression mode: the worker creates the
	// named type, and the blank label is written back as it was saved.
	const declaredType = creates
		? createTypeLabel(savedLabel, createTypeText)
		: savedLabel;
	const editorLabel = declaredType !== savedLabel ? savedLabel : undefined;
	const branches =
		syntax?.kind === "call" && syntax.name === "if" && syntax.args.length === 3
			? syntax.args
			: [];
	const [caseCondition, primaryType, alternateType] = branches;
	const isDeclared = (type: string) =>
		ctx.input.held?.caseTypes.hasType?.(type) === true ||
		ctx.draft.modules.some((module) => module.module.caseType === type);
	let choiceType:
		| (NonNullable<ProposedBlock["typeChoice"]> & { type: string })
		| undefined;
	const typeBind = bindAt("case/create/case_type");
	if (
		declaredType === "" &&
		isCall(rootSetvalue?.value ?? idCalculate, "uuid") &&
		!parts.has("close") &&
		!parts.has("index") &&
		typeBind !== undefined &&
		createTypeText !== undefined &&
		caseCondition !== undefined &&
		primaryType?.kind === "string" &&
		alternateType?.kind === "string" &&
		primaryType.value !== alternateType.value
	) {
		const names = [primaryType.value, alternateType.value];
		const choiceGuard = caseTypeChoiceGuard(xform, block, primaryType.value);
		// A guarded ordinary create can use a system type as its alternate
		// label. The gate still excludes creates with managed identity or links.
		// A raw calculation remains a calculation, including dead branches.
		if (
			!RESERVED_CASE_OPERATION_TYPES.has(primaryType.value) &&
			names.every(
				(type) => caseOperationCaseTypeNameProblem(type) === undefined,
			) &&
			choiceGuard !== undefined &&
			(choiceGuard !== "computed" ||
				(names.every(isDeclared) &&
					!typeConditionReadsCreateId(
						xform,
						[...casePath, "create", "case_type"],
						caseCondition,
					) &&
					!createIdHasConsumers(xform, block, idPath)))
		) {
			choiceType = {
				type: primaryType.value,
				otherwise: alternateType.value,
				...(choiceGuard === "restore" && {
					reapplyPrimaryAtEnd: true as const,
				}),
				...(choiceGuard === "chosen" && {
					keepPrimaryGuardLabel: true as const,
				}),
				text: createTypeText.slice(caseCondition.from, caseCondition.to),
				site: { element: typeBind, attribute: "calculate" },
			};
		}
	}

	// Vellum removes the declared type when the create's type is an XPath.
	// Keep the literal-only calculation itself, and resolve the fixed type
	// before asking for that static metadata.
	const fixedCandidate =
		declaredType === "" ? readFixedCaseType(createTypeText) : undefined;
	const typeCalculation =
		fixedCandidate === undefined || hasCalculatedCreateTypeGuard(xform, block)
			? undefined
			: fixedCandidate;
	const typeExpression =
		declaredType === "" &&
		typeBind !== undefined &&
		createTypeText !== undefined &&
		typeCalculation === undefined &&
		choiceType === undefined &&
		syntax !== undefined
			? {
					text: createTypeText,
					site: { element: typeBind, attribute: "calculate" } as const,
				}
			: undefined;
	const fixedType =
		typeCalculation === undefined
			? undefined
			: fixedCaseTypeOf(typeCalculation);
	const caseType = choiceType?.type ?? fixedType ?? declaredType;
	if (
		caseType === undefined ||
		(creates && caseType === "" && typeExpression === undefined)
	)
		return { ok: false };
	// The case processor uses the claim type on both search claims and
	// claims a form creates. Worker-profile types have separate lifecycles.
	if (
		creates &&
		caseType !== CASE_CLAIM_CASE_TYPE &&
		RESERVED_CASE_OPERATION_TYPES.has(caseType)
	)
		return fail(SAVE_TO_CASE_CLAIMS.reservedType, { name: caseType });
	// A case type the gate refuses by its name (`CASE_OPERATION_INVALID_CASE_TYPE`,
	// `caseOperationCaseTypeNameProblem`): the block's, and below a `case_type`
	// row's and a link's.
	if (
		(typeExpression === undefined &&
			caseType !== "" &&
			caseOperationCaseTypeNameProblem(caseType) !== undefined) ||
		(editorLabel !== undefined &&
			editorLabel !== "" &&
			caseOperationCaseTypeNameProblem(editorLabel) !== undefined)
	)
		return fail(SAVE_TO_CASE_CLAIMS.caseTypeName);
	// A container type or a constraint on the block itself is a structural
	// stop. Prefer the exact setting if the same block also has one.
	const blockBind = bindAt("");
	if (blockBind?.attribs.relevant !== undefined)
		return failBind(SAVE_TO_CASE_CLAIMS.blockRelevance, blockBind, "relevant");
	let outsideShape = false;
	for (const [key, bind] of binds) {
		if (key.includes("@")) continue;
		for (const attribute of ["constraint", "required", "type"] as const) {
			if (bind.attribs[attribute] === undefined) continue;
			if (attribute === "type" && (key === "" || key === "case")) continue;
			const claim = droppedBindSetting(xform, { element: bind, attribute });
			if (claim !== undefined) return failBind(claim, bind, attribute);
			outsideShape = true;
		}
	}
	if (outsideShape) return { ok: false };
	const attachment = parts.get("attachment");
	if (attachment !== undefined)
		return fail(SAVE_TO_CASE_CLAIMS.attachment, undefined, attachment);
	// Vellum rebuilds this list from the four recognized actions. It
	// discards any other child even when Core skips it on submission.
	for (const [name, child] of parts)
		if (!["create", "update", "close", "index"].includes(name))
			return fail(SAVE_TO_CASE_CLAIMS.childLostOnSave, undefined, child);
	const site = (key: string, attribute: string): ClaimSite => {
		const element = bindAt(key) as Element;
		return { element, attribute };
	};
	const submittedAt = calc("case/@date_modified");
	const submittedBy = calc("case/@user_id");
	const modifiedAt =
		submittedAt !== undefined &&
		!sameXPathText(submittedAt, `/${root}/meta/timeEnd`, { ruleSet: "form" })
			? { text: submittedAt, site: site("case/@date_modified", "calculate") }
			: undefined;
	const modifiedBy =
		submittedBy !== undefined &&
		!sameXPathText(submittedBy, `/${root}/meta/userID`, { ruleSet: "form" })
			? { text: submittedBy, site: site("case/@user_id", "calculate") }
			: undefined;
	const segments: SaveToCaseBlockSegment[] = [];
	for (const wrapper of block.wrappers) {
		const role = xform.roles.get(wrapper);
		const container = role?.kind === "case-region" ? role.container : undefined;
		const segment =
			container === undefined ? undefined : CONTAINER_SEGMENT.get(container);
		if (segment === undefined) return { ok: false };
		segments.push(segment);
	}
	segments.push("block");
	let last = -1;
	for (const segment of segments) {
		const at = SEGMENT_ORDER.indexOf(segment);
		if (at <= last) return { ok: false };
		last = at;
	}
	const keyed = segments.includes("keyed");
	if (keyed && !creates) return { ok: false };
	const conditionWrapper = block.wrappers.find((wrapper) => {
		const role = xform.roles.get(wrapper);
		return role?.kind === "case-region" && role.container === "condition";
	});

	// The target.
	let target: ProposedTarget;
	if (creates) {
		const createType =
			typeExpression !== undefined
				? caseType
				: (choiceType?.type ?? fixedType ?? literalType);
		if (createType === undefined)
			return fail(SAVE_TO_CASE_CLAIMS.caseTypeXPath);
		if (createType !== caseType) return { ok: false };

		// A keyed create holds its id as a bind: in a one-row repeat of its
		// own at the form root, directly in a repeat's row.
		const keyedId =
			rootSetvalue === undefined ? keyedKey(idCalculate) : undefined;
		if (keyed || keyedId !== undefined) {
			const node = keyedId === undefined ? undefined : parse(keyedId.key);
			const path =
				node === undefined ? undefined : resolveContextPath(node, idPath, root);
			const field = path === undefined ? undefined : fieldAt(xform, path);
			const keyRepeat =
				field === undefined ? undefined : enclosingRepeat(xform, field);
			// A key outside this repeat is shared by its rows: either a single
			// form answer or the answer on this particular outer row.
			const repeat = block.repeat;
			const shareKeyAcrossRows =
				repeat !== null &&
				(keyRepeat === null ||
					(keyRepeat !== undefined &&
						keyRepeat !== repeat &&
						keyRepeat.node.path.every(
							(step, index) => repeat.node.path[index] === step,
						)));
			if (
				field === undefined ||
				keyedId === undefined ||
				!formFieldCanKeyCreate({
					kind: field.kind,
					dataType: caseDataTypeForFieldKind(field.kind),
				}) ||
				(keyRepeat !== block.repeat && !shareKeyAcrossRows)
			)
				return fail(SAVE_TO_CASE_CLAIMS.authoredCreateId);
			target = {
				kind: "new",
				idFrom: field,
				idPrefix: keyedId.prefix,
				...(shareKeyAcrossRows && { shareKeyAcrossRows: true as const }),
			};
		} else if (
			rootSetvalue === undefined &&
			idBind !== undefined &&
			idCalculate !== undefined &&
			repeatedBlockScope(xform, block) === undefined
		)
			return failBind(SAVE_TO_CASE_CLAIMS.liveCreateId, idBind, "calculate");
		else if (rootSetvalue !== undefined && rootSetvalue.value !== undefined) {
			if (
				blankOnOpening(xform, rootSetvalue, idPath) &&
				!openingBlockCanBeOmitted(xform, casePath)
			)
				return fail(SAVE_TO_CASE_CLAIMS.blankCreateId);
			target = isCall(rootSetvalue.value, "uuid")
				? { kind: "new" }
				: {
						kind: "new",
						authoredId: {
							text: rootSetvalue.value,
							site: { element: rootSetvalue.element, attribute: "value" },
						},
					};
		} else if (idCalculate !== undefined)
			target = isCall(idCalculate, "uuid")
				? { kind: "new" }
				: {
						kind: "new",
						authoredId: {
							text: idCalculate,
							site: site("case/@case_id", "calculate"),
						},
					};
		else return fail(SAVE_TO_CASE_CLAIMS.authoredCreateId);
	} else {
		const idText = calc("case/@case_id");
		if (idText === undefined) return { ok: false };
		// A case id that is a blank literal names no case: Core refuses the block
		// (`CaseXmlParser.loadCase`, and `CaseXmlParserUtil.validateMandatoryProperty`
		// for an empty id) and HQ's server refuses the submission
		// (`casedb_base.py::get`, `IllegalCaseId`). Blank as the gate reads a
		// literal case id (`prepareCaseScalarTextValue`, `CASE_OPERATION_TARGET_INVALID`).
		const idNode = ungroup(parse(idText));
		if (unusableCaseSelector(idNode))
			return fail(SAVE_TO_CASE_CLAIMS.deviceRefuses);
		const idLiteral = idNode?.kind === "string" ? idNode.value : undefined;
		if (idLiteral !== undefined) {
			const prepared = prepareCaseScalarTextValue(idLiteral, "reject");
			if (!prepared.ok && prepared.reason === "blank")
				return fail(SAVE_TO_CASE_CLAIMS.deviceRefuses);
		}
		target = readTarget(
			xform,
			idText,
			idPath,
			caseType,
			earlierCreates,
			site("case/@case_id", "calculate"),
		);
		const selection =
			target.kind === "session" || target.kind === "expression"
				? selectionForId(target.text)
				: undefined;
		if (target.kind === "session") {
			if (
				selection !== undefined &&
				(selection !== advanced?.ownSelection ||
					selection.caseType !== caseType)
			)
				target = {
					kind: "expression",
					text: idText,
					site: site("case/@case_id", "calculate"),
					selectionCaseType: selection.caseType,
				};
			else {
				const node = parse(idText);
				const path =
					node === undefined
						? undefined
						: resolveContextPath(node, idPath, root, {
								leadingParentsOnly: true,
								allowRelative: true,
							});
				if (
					node !== undefined &&
					!isSessionDatumPath(node) &&
					!isSelectedCaseRowId(xform, block, path)
				)
					target = {
						kind: "expression",
						text: idText,
						site: site("case/@case_id", "calculate"),
						keepTargetId: true,
					};
			}
		}
		if (target.kind === "expression" && selection !== undefined)
			target = { ...target, selectionTag: selection.tag };
		const usesRawCaseId = target.kind === "expression" && target.keepTargetId;
		if (parts.has("close")) {
			if (targetsWorkerRecord(target))
				return fail(SAVE_TO_CASE_CLAIMS.workerRecordClose);
		}
		if (
			!usesRawCaseId &&
			(caseType === "user-owner-mapping-case" ||
				(caseType === USERCASE_CASE_TYPE &&
					(parts.has("close") || parts.has("index"))))
		)
			return fail(SAVE_TO_CASE_CLAIMS.reservedType, { name: caseType });
		// A stored selection or the canonical worker XPath supplies the
		// record independently of Vellum's case type label.
		const typedSelection =
			target.kind === "expression" && target.selectionCaseType !== undefined;
		if (
			RESERVED_CASE_OPERATION_TYPES.has(caseType) &&
			!usesRawCaseId &&
			!typedSelection &&
			!targetsWorkerRecord(target) &&
			target.kind !== "op" &&
			!targetsSelectedCase(target)
		)
			return fail(SAVE_TO_CASE_CLAIMS.reservedType, { name: caseType });
	}

	// The name and the owner of a create.
	let ownerCondition: ProposedBlock["ownerCondition"];
	let ownerAfterCreate: ProposedBlock["ownerAfterCreate"];
	let nativeOwnerUpdate: ProposedBlock["nativeOwnerUpdate"];
	let name: ProposedBlock["name"];
	let owner: ProposedOwner | undefined;
	if (creates) {
		const nameText = calc("case/create/case_name");
		if (nameText === undefined) return { ok: false };
		const unwrapped = untrimmed(nameText);
		// A case's name is its own value, and Nova holds a link to a captured
		// file only in a property of its own (the gate's
		// `CAPTURE_CASE_WRITE_STANDARD_PROPERTY`).
		if (captureAddressOf(unwrapped.text, root) !== undefined)
			return fail(OUTSIDE_VOCABULARY);
		const trimmed = unwrapped.trimmed
			? undefined
			: trimmedValueOf(ctx, xform, nameText, [
					...casePath,
					"create",
					"case_name",
				]);
		const nameNode = parse(unwrapped.text);
		const namePath =
			nameNode === undefined
				? undefined
				: resolveContextPath(
						nameNode,
						[...casePath, "create", "case_name"],
						root,
					);
		const nameField =
			namePath === undefined ? undefined : fieldAt(xform, namePath);
		// A raw case name can join a root Text answer with fixed wording on either side.
		// Keeping the calculation preserves HQ's submitted text byte for byte.
		const nameParts =
			nameNode?.kind === "call" &&
			nameNode.name === "concat" &&
			nameNode.args.length === 2
				? nameNode.args.filter((part) => part.kind !== "string")
				: undefined;
		const bareNameAnswer = nameParts?.length === 1 ? nameParts[0] : nameNode;
		const bareNamePath =
			bareNameAnswer === undefined
				? undefined
				: resolveContextPath(
						bareNameAnswer,
						[...casePath, "create", "case_name"],
						root,
					);
		const bareNameIsRootText =
			bareNamePath?.length === 1 &&
			fieldAt(xform, bareNamePath)?.field.kind === "text" &&
			bareNameAnswer !== undefined &&
			unwrapped.text.slice(bareNameAnswer.from, bareNameAnswer.to) ===
				`/${root}/${bareNamePath[0]}`;
		name = {
			text: unwrapped.text,
			site: site("case/create/case_name", "calculate"),
			...(trimmed !== undefined && { answer: trimmed }),
			...(nameField !== undefined && { readsField: nameField }),
			...(!unwrapped.trimmed &&
				trimmed === undefined &&
				block.repeat === null &&
				bareNameIsRootText &&
				form.form.type === "survey" &&
				ctx.draft.modules[form.menu]?.docType === "Module" &&
				!ctx.draft.modules[form.menu]?.module.caseType &&
				typeof declaredType === "string" &&
				declaredType !== "" &&
				target.kind === "new" &&
				target.idFrom === undefined &&
				target.authoredId === undefined && { keepNameText: true as const }),
		};
		const ownerBind = bindAt("case/create/owner_id");
		if (ownerBind?.attribs.relevant !== undefined) {
			ownerCondition = {
				text: ownerBind.attribs.relevant,
				site: site("case/create/owner_id", "relevant"),
			};
		}
		const ownerText = ownerBind?.attribs.calculate;
		if (ownerText !== undefined) {
			owner = readOwner(
				untrimmed(ownerText).text,
				root,
				site("case/create/owner_id", "calculate"),
			);
		} else {
			const createNode = parts.get("create");
			if (
				ownerBind !== undefined ||
				(createNode !== undefined &&
					children(createNode).some((child) => localName(child) === "owner_id"))
			)
				return { ok: false };
		}
	}

	// The update rows.
	let rename: ProposedBlock["rename"];
	let renameIndex: number | undefined;
	let renameCondition: ProposedBlock["renameCondition"];
	let renameRequiresPresentAnswer = false;
	let retype: string | undefined;
	let retypeIndex: number | undefined;
	let retypeExpression: ProposedBlock["retypeExpression"];
	let retypeCondition: ProposedBlock["retypeCondition"];
	const writes: ProposedRow[] = [];
	const update = parts.get("update");
	// The worker's record always takes the presence conjunct; the session's
	// case takes it only as the form's own arm, which is decided once every
	// block is read, so its rows keep both readings.
	const presenceApplies = !creates && target.kind === "worker-record";
	const presenceMayApply = !creates && target.kind === "session";
	// The shape a several-case form's shared update of every selected case
	// stands in; whether the block is that update is decided once every
	// block is read, so its rows keep both readings.
	const sharedShape =
		!creates &&
		target.kind === "session" &&
		segments.join("/") === SHARED_UPDATE_SEGMENTS.join("/");
	let sharedHolds = sharedShape;
	const sharedRows = new Map<string, SharedRow>();
	const presences: { text: string; path: readonly string[] }[] = [];
	if (update !== undefined) {
		const rows = children(update);
		for (const [index, row] of rows.entries()) {
			const property = row.name;
			const key = `case/update/${property}`;
			const bind = bindAt(key);
			const text = bind?.attribs.calculate;
			if (bind === undefined || text === undefined) return { ok: false };
			if (property === "case_type" && targetsWorkerRecord(target))
				return fail(SAVE_TO_CASE_CLAIMS.workerRetype, { name: property }, row);
			if (property === "case_type") {
				retypeIndex = index;
				const relevant = bind.attribs.relevant;
				if (relevant !== undefined)
					retypeCondition = {
						text: relevant,
						site: { element: bind, attribute: "relevant" },
					};
				const literal = literalOf(text);
				if (literal === undefined) {
					retypeExpression = {
						text,
						site: { element: bind, attribute: "calculate" },
					};
					continue;
				}
				if (caseOperationCaseTypeNameProblem(literal) !== undefined)
					return fail(SAVE_TO_CASE_CLAIMS.caseTypeName);
				if (
					literal !== caseType ||
					creates ||
					target.kind === "op" ||
					(target.kind === "expression" &&
						(target.selectionCaseType !== undefined || target.keepTargetId)) ||
					targetsSelectedCase(target) ||
					rows.length > 1 ||
					retypeCondition !== undefined
				)
					retype = literal;
				continue;
			}
			const keyClaim = refusedRowKey(property, target);
			if (keyClaim === "outside") return { ok: false };
			if (keyClaim !== undefined)
				return fail(keyClaim, { name: property }, row);
			const rowPath = [...casePath, "update", property];
			if (sharedShape) {
				const split = presenceSplit(bind.attribs.relevant, text);
				// The name's and the owner's rows carry their presence alone.
				if (
					split === undefined ||
					(split.rest !== undefined &&
						(property === "case_name" || property === "owner_id"))
				)
					sharedHolds = false;
				else {
					presences.push({ text: split.presence, path: rowPath });
					const sibling = generatedSiblingOf(xform, text, rowPath);
					sharedRows.set(property, {
						...(split.rest !== undefined && {
							rest: {
								text: split.rest,
								site: { element: bind, attribute: "relevant" },
							},
						}),
						...(sibling !== undefined && { sibling }),
					});
				}
			}
			if (property === "case_name") {
				if (index > 0) renameIndex = index;
				if (captureAddressOf(untrimmed(text).text, root) !== undefined)
					return fail(OUTSIDE_VOCABULARY);
				rename = {
					text: untrimmed(text).text,
					site: { element: bind, attribute: "calculate" },
				};
				const renameRelevant = rowCondition(
					bind.attribs.relevant,
					rename.text,
					presenceApplies &&
						rowAnswer(xform, parse(rename.text), rowPath) !== undefined,
				);
				renameRequiresPresentAnswer = renameRelevant !== bind.attribs.relevant;
				if (renameRelevant !== undefined)
					renameCondition = {
						text: renameRelevant,
						site: { element: bind, attribute: "relevant" },
					};
				continue;
			}
			if (property === "owner_id") {
				const relevant = bind.attribs.relevant;
				// A saved owner update can clear the device owner and assign
				// the submitter at HQ. A text guard explicitly requiring a
				// nonblank owner still forbids a literal blank here.
				const value = untrimmed(text);
				const guarded = laterOwnerGuardIsHeld(xform, block, relevant);
				const fixed = literalOf(value.text);
				if (
					guarded &&
					fixed !== undefined &&
					normalizeCaseScalarTextValue(fixed) === ""
				)
					return fail(OUTSIDE_VOCABULARY, undefined, row);
				if (creates) {
					const sharedName = name?.readsField;
					// The existing create-name guard checks the same answer after the
					// device's trim. Keep the text submitted by HQ and the row order.
					const keepOwnerTextAfterWrites =
						relevant !== undefined &&
						rows.length > 1 &&
						rows.at(-1) === row &&
						writes.length > 0 &&
						sharedName?.field.kind === "text" &&
						name !== undefined &&
						name.keepNameText !== true &&
						fieldIdsOf(sharedName).length === 1 &&
						text === `/${root}/${fieldIdsOf(sharedName)[0]}` &&
						calc("case/create/case_name") !== undefined &&
						untrimmed(calc("case/create/case_name") as string).trimmed &&
						!guarded;
					const nativeUpdate = {
						position: index,
						...(!value.trimmed && { raw: true as const }),
						...(guarded && { guarded: true as const }),
					};
					ownerAfterCreate = {
						nativeUpdate,
						...(keepOwnerTextAfterWrites && {
							keepOwnerTextAfterWrites: true as const,
						}),
						owner: readOwner(value.text, root, {
							element: bind,
							attribute: "calculate",
						}),
						...(relevant !== undefined && {
							condition: {
								text: relevant,
								site: { element: bind, attribute: "relevant" },
							},
						}),
					};
					continue;
				}
				const ownerRelevant = rowCondition(
					relevant,
					value.text,
					presenceApplies &&
						rowAnswer(xform, parse(value.text), rowPath) !== undefined,
				);
				if (ownerRelevant !== undefined) {
					ownerCondition = {
						text: ownerRelevant,
						site: { element: bind, attribute: "relevant" },
					};
				}
				nativeOwnerUpdate = {
					position: index,
					...(!value.trimmed && { raw: true as const }),
					...(guarded && { guarded: true as const }),
					...(ownerRelevant !== relevant && {
						requiresPresentAnswer: true as const,
					}),
				};
				owner = readOwner(value.text, root, {
					element: bind,
					attribute: "calculate",
				});
				continue;
			}
			// An external id, a location or `hq_user_id` (HQ's copy into the
			// external id) is a fixed text column, never a link to a captured file
			// (the gate's `CAPTURE_CASE_WRITE_STANDARD_PROPERTY`), so its text is
			// read as the text it builds, as a case's name is.
			const fixedText = writesFixedTextColumn({ property });
			const value = rowValue(
				xform,
				fixedText ? untrimmed(text).text : text,
				rowPath,
				block.path[block.path.length - 1] as string,
			);
			// An external id is the case's own value, and Nova holds a link to a
			// captured file only in a property of its own (the gate's
			// `CAPTURE_CASE_WRITE_STANDARD_PROPERTY`): outside the vocabulary of
			// an external id's value, as a name's capture address is (above).
			if (
				(fixedText ||
					property === CASE_OPENED_DAY_PROPERTY ||
					property === CASE_DEVICE_NAME_PROPERTY) &&
				value.value?.kind === "capture"
			)
				return fail(OUTSIDE_VOCABULARY);
			if (value.earlier) {
				EARLIER_ROWS.set(bind, {
					value: value.text,
					rowPath,
					blockName: block.path[block.path.length - 1] as string,
				});
				const readId =
					ctx.input.source.modules[form.menu]?.forms[form.index]?.readUniqueId;
				ctx.facts.sameStateRewrites.push({
					entry: SAVE_TO_CASE_CLAIMS.rows.entry,
					path: `/_attachments/${readId ?? form.xmlns}.xml`,
					register: DATETIME_REGISTER,
					removedInputs: [
						[
							JSON.stringify([caseType, ...rowPath]),
							sourceFormExpression(value.text),
						],
					],
				});
			}
			const valueNode = parse(value.text);
			const earlierId = earlierCaseIdFromContext(
				valueNode,
				rowPath,
				root,
				earlierCreates,
			);
			const readsField = rowAnswer(xform, valueNode, rowPath);
			const hasEntryTarget =
				target.kind === "expression" && target.selectionCaseType !== undefined;
			const condition = rowCondition(
				bind.attribs.relevant,
				value.text,
				value.value === undefined &&
					readsField !== undefined &&
					(presenceApplies || hasEntryTarget),
			);
			const requiresPresentAnswer =
				hasEntryTarget && condition !== bind.attribs.relevant;
			// At a bare update leaf Core wraps a Date as DateData but keeps
			// a calculated string intact, even under an xsd:dateTime bind.
			// An explicit format or a fixed column has its own conversion.
			const bare =
				!fixedText &&
				readsField !== undefined &&
				sameXPathText(text, value.text, { ruleSet: "form" });
			const clockAnswer =
				bare && boundDateTime(form, readsField)
					? hiddenClockAnswer(form, readsField, hasPendingOpeningAssignment)
					: undefined;
			const ordinaryClock =
				bare &&
				clockAnswer !== undefined &&
				!isWritableStandardCaseOperationProperty(property) &&
				!isSavedCaseMetadataWrite({ property, reservedName: true }) &&
				xform.binds.get(readsField.node)?.logic.calculate !== undefined;
			if (ordinaryClock && clockAnswer.result === "invalid")
				return fail(BASIC_CLAIMS.invalidClockConversion);
			if (ordinaryClock && clockAnswer.result === "unknown")
				return fail(BASIC_CLAIMS.datetimeStraight);
			const rawUntyped = ordinaryClock && !clockAnswer.calendar;
			const rawDay =
				bare &&
				(readsField.kind === "datetime" ||
					(clockAnswer?.result === "day" && !rawUntyped));
			if ((rawDay || rawUntyped) && clockAnswer !== undefined) {
				const clock = readsField;
				ctx.writeDraft(() => {
					clock.field.answerType = "datetime";
				});
			}
			const directAnswer = (field: DraftField): ProposedRow["value"] => ({
				kind: "answer",
				field,
				site: { element: bind, attribute: "calculate" },
				spelling: directAnswerSpelling(valueNode, rowPath, root, field),
				...(rawDay && { calendarDay: true as const }),
				...(rawUntyped && { untypedAnswer: true as const }),
			});
			let answerAsIs: ProposedRow["answerAsIs"];
			if (
				presenceMayApply &&
				value.value === undefined &&
				readsField !== undefined
			) {
				const rest = rowCondition(bind.attribs.relevant, value.text, true);
				const led =
					bind.attribs.relevant !== undefined && rest !== bind.attribs.relevant;
				answerAsIs = {
					led,
					...(led &&
						rest !== undefined && {
							rest: {
								text: rest,
								site: { element: bind, attribute: "relevant" },
							},
						}),
				};
			}
			// A child's block written from HQ's child case action: each row a
			// question's answer, saved while the question is answered.
			if (name?.answer !== undefined && value.value === undefined) {
				const presence =
					readsField === undefined
						? undefined
						: rowCondition(bind.attribs.relevant, value.text, true);
				if (
					readsField !== undefined &&
					bind.attribs.relevant !== undefined &&
					presence === undefined
				) {
					writes.push({
						property,
						value: directAnswer(readsField),
					});
					continue;
				}
			}
			writes.push({
				property,
				...(requiresPresentAnswer && { requiresPresentAnswer: true as const }),
				value: value.value ??
					(rawDay || rawUntyped ? directAnswer(readsField) : undefined) ?? {
						kind: "text",
						text: earlierId ?? value.text,
						site: { element: bind, attribute: "calculate" },
						...(readsField !== undefined && { readsField }),
					},
				...(condition !== undefined && {
					condition: {
						text: condition,
						site: { element: bind, attribute: "relevant" },
					},
				}),
				...(answerAsIs !== undefined && { answerAsIs }),
			});
		}
	}

	// The links.
	const links: ProposedLink[] = [];
	const index = parts.get("index");
	if (index !== undefined)
		for (const link of children(index)) {
			const identifier = link.name;
			const linkPath = [...casePath, "index", identifier];
			const nameProblem = caseOperationLinkNameProblem(identifier, (action) =>
				parts.has(action),
			);
			if (nameProblem === "reads_as_case_action")
				return fail(SAVE_TO_CASE_CLAIMS.linkActionOnSave, { name: identifier });
			if (identifier.includes("."))
				return fail(SAVE_TO_CASE_CLAIMS.linkBindLost, { name: identifier });
			// Vellum only recognizes ASCII case index bind names. The Unicode
			// XML element is valid on the wire and is already a key of case data.
			if (
				!identifier.includes(":") &&
				/[^ -~]/u.test(identifier) &&
				elementNamespace(link, xform.parsed.scope(link)) ===
					CASE_TRANSACTION_NS &&
				sourceIndexBinds(xform, block, identifier).some(({ attribs }) =>
					attribs.calculate?.trim(),
				)
			)
				return fail(SAVE_TO_CASE_CLAIMS.linkUnicodeName, { name: identifier });
			if (
				!isCaseOperationLinkIdentifier(identifier) ||
				nameProblem !== undefined
			)
				return { ok: false };
			// A name longer than CommCare HQ's index column holds
			// (`CommCareCaseIndex.identifier`, 255 characters), which the gate refuses
			// (`CASE_OPERATION_LINK_INVALID`, reason `too-long`).
			if (identifier.length > MAX_CASE_INDEX_IDENTIFIER_LENGTH)
				return fail(SAVE_TO_CASE_CLAIMS.linkTooLong);
			const targetType = link.attribs.case_type;
			const relationship = link.attribs.relationship;
			if (
				targetType === undefined ||
				(relationship !== "child" && relationship !== "extension")
			)
				return { ok: false };
			const key = `case/index/${identifier}`;
			const text = calc(key);
			const empty = text !== undefined && literalOf(text) === "";
			// Vellum writes an empty label when its optional Parent / Host
			// Case Type is unset. The ID still controls the connection.
			if (
				targetType !== "" &&
				caseOperationCaseTypeNameProblem(targetType) !== undefined
			)
				return fail(SAVE_TO_CASE_CLAIMS.caseTypeName);
			let linkTarget: ProposedLink["target"] = null;
			let keepTargetId: true | undefined;
			let selected: ProposedLink["selected"];
			// A link whose value is the block's own case id links the case to itself,
			// which Core refuses on every submission (`CaseXmlParser.indexCase`, "cannot
			// index itself"), a create's as an update's.
			const linkNode = text === undefined ? undefined : parse(text);
			const linkValuePath =
				linkNode === undefined
					? undefined
					: resolveContextPath(linkNode, linkPath, root, {
							leadingParentsOnly: true,
							allowRelative: true,
						});
			if (
				linkValuePath !== undefined &&
				linkValuePath.join("/") === idPath.join("/")
			)
				return fail(SAVE_TO_CASE_CLAIMS.deviceRefuses);
			if (text !== undefined && !empty) {
				const read = readTarget(
					xform,
					text,
					linkPath,
					targetType,
					earlierCreates,
					site(key, "calculate"),
				);
				if (read.kind === "new") return { ok: false };
				if (
					read.kind === "expression" &&
					read.caseType !== undefined &&
					caseOperationCaseTypeNameProblem(read.caseType) !== undefined
				)
					return fail(SAVE_TO_CASE_CLAIMS.caseTypeName);
				if (
					read.kind === "worker-record" ||
					(targetType === "" && read.kind !== "expression")
				)
					keepTargetId = true;
				const selection =
					read.kind === "session" ? selectionForId(text) : undefined;
				// HQ uses the form's own Advanced load, even when it aligns
				// the datum to its parent menu or asks for more selections later.
				// Inside a selected-case row, session targets use that row instead.
				const rowSelection = isSelectedCaseRowId(xform, block, linkValuePath);
				const refersToDifferentSelection =
					selection !== undefined &&
					(selection !== advanced?.ownSelection ||
						block.wrappers.some((wrapper) =>
							isSelectedCaseWrapper(xform, wrapper),
						));
				if (
					read.kind === "session" &&
					(!isSessionDatumPath(linkNode) || refersToDifferentSelection) &&
					!rowSelection
				) {
					linkTarget = {
						kind: "expression",
						text,
						site: site(key, "calculate"),
					};
					keepTargetId = true;
				} else {
					linkTarget = read;
					const selectedType =
						selection?.caseType ??
						ctx.draft.modules[form.menu]?.module.caseType;
					if (
						read.kind === "session" &&
						selectedType !== undefined &&
						(selection !== undefined ||
							rowSelection ||
							(advanced === undefined &&
								(form.form.type === "followup" || form.form.type === "close") &&
								targetsSelectedCase(read)))
					)
						selected = {
							caseType: selectedType,
							row: rowSelection ? linkValuePath?.join("/") : undefined,
						};
				}
			}
			links.push({
				identifier,
				targetType,
				relationship,
				target: linkTarget,
				...(empty && { nativeIndex: "empty" as const }),
				...(keepTargetId && { keepTargetId }),
				...(selected !== undefined && { selected }),
			});
		}

	// The condition: a create's on its `case`, an update's or a close's on its group.
	let condition: ProposedBlock["condition"];
	if (creates) {
		const relevant = bindAt("case")?.attribs.relevant;
		if (relevant !== undefined)
			condition = { text: relevant, site: site("case", "relevant") };
	} else if (conditionWrapper !== undefined) {
		const bind = xform.binds.get(conditionWrapper);
		const relevant = bind?.logic.relevant;
		if (relevant !== undefined && bind !== undefined)
			condition = {
				text: relevant,
				site: { element: bind.element, attribute: "relevant" },
			};
	}

	// The close.
	const closes = parts.has("close");
	let closeCondition: ProposedBlock["closeCondition"];
	const closeRelevant = bindAt("case/close")?.attribs.relevant;
	if (closes && closeRelevant !== undefined)
		closeCondition = {
			text: closeRelevant,
			site: site("case/close", "relevant"),
		};

	// The shared update's group is present while some row is, or always
	// where the block links.
	if (sharedHolds && !closes) {
		const relevant = condition?.text;
		const tree = parse(relevant);
		const parts = tree === undefined ? [] : disjuncts(tree);
		const group = block.path.slice(0, -1);
		sharedHolds =
			links.length > 0
				? relevant === undefined
				: relevant !== undefined &&
					parts.length === presences.length &&
					parts.every((part, at) => {
						const presence = presences[at];
						return sameXPathText(
							relevant.slice(part.from, part.to),
							presenceAtGroup(presence.text, presence.path, group),
							{ ruleSet: "form" },
						);
					});
	} else sharedHolds = false;

	const defaultOwnerPosition = [
		...(rename === undefined ? [] : [renameIndex ?? 0]),
		...(retype === undefined && retypeExpression === undefined
			? []
			: [retypeIndex ?? (rename === undefined ? 0 : 1)]),
	]
		.sort((left, right) => left - right)
		.reduce(
			(ownerPosition, index) =>
				index <= ownerPosition ? ownerPosition + 1 : ownerPosition,
			0,
		);
	const keepsNativeOwner =
		nativeOwnerUpdate !== undefined &&
		(nativeOwnerUpdate.raw ||
			nativeOwnerUpdate.requiresPresentAnswer ||
			!nativeOwnerUpdate.guarded ||
			nativeOwnerUpdate.position !== defaultOwnerPosition);
	return {
		ok: true,
		proposal: {
			kind: creates
				? "create"
				: closes &&
						!hasUpdateOnlyCaseFacets({
							rename,
							retype,
							retypeExpression,
							owner,
							links,
						})
					? "close"
					: "update",
			...(target.kind === "expression" &&
			target.keepTargetId &&
			RESERVED_CASE_OPERATION_TYPES.has(caseType)
				? { caseType: "", editorCaseType: caseType }
				: { caseType }),
			...(editorLabel !== undefined && { editorCaseType: editorLabel }),
			block,
			segments,
			target,
			...(name !== undefined && { name }),
			...(owner !== undefined && { owner }),
			...(modifiedAt !== undefined && { modifiedAt }),
			...(modifiedBy !== undefined && { modifiedBy }),
			...(submittedBy === undefined && { blankModifier: true as const }),
			...(creates && owner === undefined && { noCreateOwner: true as const }),
			...(rename !== undefined && { rename }),
			...(renameIndex !== undefined && { renameIndex }),
			...(renameCondition !== undefined && { renameCondition }),
			...(renameRequiresPresentAnswer && { renameRequiresPresentAnswer: true }),
			...(retype !== undefined && { retype }),
			...(retypeExpression !== undefined && { retypeExpression }),
			...(retypeCondition !== undefined && { retypeCondition }),
			...(retypeIndex !== undefined &&
				retypeIndex !== (rename === undefined ? 0 : 1) && { retypeIndex }),
			...(typeCalculation !== undefined && { typeCalculation }),
			...(typeExpression !== undefined && { typeExpression }),
			...(choiceType !== undefined && { typeChoice: choiceType }),
			...(!creates &&
				update === undefined &&
				(closes || index !== undefined) && {
					noImplicitUpdate: true as const,
				}),
			...(index !== undefined &&
				links.length === 0 && { emptyIndex: true as const }),
			writes,
			links,
			...(condition !== undefined && { condition }),
			closes,
			...(ownerCondition !== undefined && { ownerCondition }),
			...(keepsNativeOwner && { nativeOwnerUpdate }),
			...(ownerAfterCreate !== undefined && { ownerAfterCreate }),
			...(closeCondition !== undefined && { closeCondition }),
			place,
			...(sharedHolds && { shared: sharedRows }),
		},
	};
}

/** Relevance on any submitted ancestor can omit the block. The case ID
 * must be valid when the block runs, even if it was blank on opening. */
function openingBlockCanBeOmitted(
	xform: ReadXForm,
	casePath: readonly string[],
): boolean {
	for (let length = 1; length <= casePath.length; length++) {
		const bind = bindsUnder(xform, casePath.slice(0, length)).get("");
		const relevant = bind?.attribs.relevant;
		if (relevant !== undefined && !isCall(relevant, "true")) return true;
	}
	return false;
}

/**
 * A root ID can read a calculate triggered by an earlier ready action.
 * Only diagnose a blank when a direct read has no possible initialized
 * source. Native submits the value as held at this exact ready action.
 */
function blankOnOpening(
	xform: ReadXForm,
	setvalue: ReadXForm["setvalues"][number],
	idPath: readonly string[],
): boolean {
	if (literalOf(setvalue.value) === "") return true;
	const node = parse(setvalue.value);
	const root = xform.parsed.dataRoot.name;
	const path =
		node === undefined
			? undefined
			: resolveContextPath(node, idPath, root, {
					leadingParentsOnly: true,
					allowRelative: true,
				});
	const answer = path === undefined ? undefined : fieldAt(xform, path);
	if (answer === undefined) return false;
	const earlier = xform.setvalues
		.slice(0, xform.setvalues.indexOf(setvalue))
		.filter((one) => one.event === "xforms-ready" && one.target !== undefined);
	const assigned = new Set(earlier.map((one) => one.target?.join("/")));
	const visited = new Set<DraftField>();
	const canFire = (field: DraftField): boolean => {
		if (visited.has(field)) return false;
		visited.add(field);
		const calculated = field.expressions.find(
			({ slot }) => slot === "calculate",
		);
		const syntax = parse(calculated?.text);
		if (syntax === undefined) return false;
		let triggered = false;
		visitSyntax(syntax, (part) => {
			if (triggered) return;
			const dependency = resolveContextPath(part, field.node.path, root, {
				leadingParentsOnly: true,
				allowRelative: true,
			});
			if (dependency === undefined) return;
			const source = fieldAt(xform, dependency);
			triggered =
				assigned.has(dependency.join("/")) ||
				(source !== undefined && canFire(source));
		});
		return triggered;
	};
	return (
		answer.node.text === "" &&
		!earlier.some(
			(one) =>
				one.target?.join("/") === path?.join("/") &&
				literalOf(one.value) !== "",
		) &&
		!canFire(answer)
	);
}

/** The key a keyed create's id reads and the prefix it stands under:
 *  `authoredCaseIdCalculation`'s shape, under a prefix in the shape
 *  `authoredCaseIdPrefix` writes. The prefix derives from the app, form and
 *  operation that wrote it, which the reading's own identities are not, so
 *  the comparison prints it back as read. A prefix in any other shape is an
 *  authored id: the deployment ledger stores only the derived shape, and the
 *  key's bound keeps the id within HQ's 255 only under that shape's length. */
export function keyedKey(
	text: string | undefined,
): { readonly key: string; readonly prefix: string } | undefined {
	if (text === undefined) return undefined;
	let node = parse(text);
	while (node?.kind === "group") node = node.value;
	if (node?.kind !== "call" || node.name !== "if" || node.args.length !== 3)
		return undefined;
	const concat = node.args[1];
	if (
		concat?.kind !== "call" ||
		concat.name !== "concat" ||
		concat.args.length !== 2
	)
		return undefined;
	const prefix = concat.args[0];
	const key = concat.args[1] as FormSyntax;
	if (prefix?.kind !== "string" || !isAuthoredCaseIdPrefix(prefix.value))
		return undefined;
	const keyText = text.slice(key.from, key.to);
	const length = w.call("string-length", [holeWire()]);
	const template = w.call("if", [
		w.and(
			w.gt(length, w.num(0)),
			w.lte(length, w.num(MAX_AUTHORED_CASE_KEY_LENGTH)),
		),
		w.call("concat", [w.str(prefix.value), holeWire()]),
		w.str(""),
	]);
	const matched = inside(text, template);
	return matched !== undefined &&
		sameXPathText(matched, keyText, { ruleSet: "form" })
		? { key: keyText, prefix: prefix.value }
		: undefined;
}

/** An owner inside its trim: the acting user's id, no owner, or an authored value. */
function readOwner(text: string, root: string, site: ClaimSite): ProposedOwner {
	if (sameXPathText(text, `/${root}/meta/userID`, { ruleSet: "form" }))
		return { kind: "meta-user" };
	if (literalOf(text) === "-") return { kind: "unowned" };
	return { kind: "text", text, site };
}

/** A direct calculate and current() have the same context. Compare the
 * complete relative path with the emitter before accepting the block, so
 * resolving a repeat's template path alone cannot legitimize a cross-row read. */
function earlierCaseIdFromContext(
	node: FormSyntax | undefined,
	context: readonly string[],
	root: string,
	earlier: ReadonlyMap<string, SelectedReach>,
): string | undefined {
	if (node === undefined) return undefined;
	const steps = relativeContextPathSteps(node);
	if (steps === undefined) return undefined;
	const path = resolveContextPath(node, context, root, {
		leadingParentsOnly: true,
		allowRelative: true,
	});
	return path !== undefined && earlier.has(`/${root}/${path.join("/")}`)
		? `current()/${steps.join("/")}`
		: undefined;
}

/** A case id a block reads: an earlier create's, the worker's record, a
 *  runtime expression inside its typed selector, or the session's case. */
function readTarget(
	xform: ReadXForm,
	text: string,
	context: readonly string[],
	caseType: string,
	earlierCreates: ReadonlyMap<string, SelectedReach>,
	site: ClaimSite,
): ProposedTarget {
	const root = xform.parsed.dataRoot.name;
	const node = parse(text);
	const path =
		node === undefined
			? undefined
			: resolveContextPath(node, context, root, {
					leadingParentsOnly: true,
					allowRelative: true,
				});
	if (path !== undefined) {
		const absolute = `/${root}/${path.join("/")}`;
		if (earlierCreates.has(absolute)) return { kind: "op", path: absolute };
	}
	if (
		sameXPathText(text, serializeForm(USERCASE_ID_FUNCTION), {
			ruleSet: "form",
		})
	)
		return { kind: "worker-record" };
	// Match the selector using its own case type. The editor's metadata
	// can describe a different case catalog and still save to this record.
	const selectorTypes = new Set<string>();
	if (node !== undefined)
		visitSyntax(node, (current) => {
			if (current.kind !== "binary" || current.op !== "=") return;
			for (const [attribute, value] of [
				[current.left, current.right],
				[current.right, current.left],
			]) {
				if (
					attribute.kind === "axis" &&
					attribute.axis === "attribute" &&
					attribute.value.kind === "name" &&
					attribute.value.name === "case_type" &&
					value.kind === "string"
				)
					selectorTypes.add(value.value);
			}
		});
	const candidates = new Set([
		...selectorTypes,
		caseType,
		...xform.saveToCaseBlocks.flatMap((block) => {
			const named = block.element.attribs["vellum:case_type"];
			return named === undefined ? [] : [named];
		}),
	]);
	for (const type of candidates) {
		const selected =
			node === undefined
				? undefined
				: insideNode(
						node,
						text,
						w.append(caseById(holeWire(), "casedb", type), [w.attr("case_id")]),
					);
		if (selected !== undefined)
			return { kind: "expression", text: selected, site, caseType: type };
	}
	return { kind: "session", text };
}

/**
 * The case lookup sees only the restore, even when the form has already
 * allocated an ID for a new case. A fresh UUID, including one kept whole
 * inside a longer string, cannot identify a restored case. An authored ID
 * can. A direct read of the earlier ID has no lookup and still works.
 */
function selectsFreshId(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	text: string,
	fresh: ReadonlyMap<string, ReadSaveToCaseBlock>,
): boolean {
	const idPath = [...block.path, "case", "@case_id"];
	const root = xform.parsed.dataRoot.name;
	function freshValue(node: FormSyntax): boolean {
		if (node.kind === "group") return freshValue(node.value);
		if (node.kind === "call") {
			if (node.name === "uuid" && !node.args.length) return true;
			if (node.name === "concat") return node.args.some(freshValue);
			if (node.name === "string" && node.args.length === 1)
				return node.args.every(freshValue);
			if (node.name === "if" && node.args.length === 3)
				return node.args.slice(1).every(freshValue);
			return false;
		}
		// Inside the predicate only current() and absolute paths refer
		// to the form. A plain relative path starts at the restored case.
		const path = resolveContextPath(node, idPath, root, {
			leadingParentsOnly: true,
		});
		const producer = path && fresh.get(path.join("/"));
		if (!producer) return false;
		const row = repeatedBlockScope(xform, producer);
		return !row || row.every((part, i) => block.path[i] === part);
	}
	const node = parse(text);
	return node !== undefined && freshValue(node);
}

/** A several-case form's generated row carries the current selected case
 * in @id. A link that reads it still targets the ordinary case for this row. */
function isSelectedCaseRowId(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	path: readonly string[] | undefined,
): boolean {
	if (path === undefined) return false;
	const at = path.join("/");
	return block.wrappers.some((wrapper) => {
		if (!isSelectedCaseWrapper(xform, wrapper)) return false;
		if ([...wrapper.path, "@id"].join("/") === at) return true;
		if (wrapper.parent === null) return false;
		// Inside a repeat the generated selection uses ordinary child
		// elements rather than attributes so every row owns its own key.
		const selection = readQueryPlacement(
			wrapper.parent,
			wrapper,
			xform.binds,
			xform.setvalues,
		);
		return selection?.id.path.join("/") === at;
	});
}

function isSelectedCaseWrapper(
	xform: ReadXForm,
	wrapper: ReadSaveToCaseBlock["wrappers"][number],
): boolean {
	const role = xform.roles.get(wrapper);
	return role?.kind === "case-region" && role.container === "selected-case";
}

/** A selected case or prior entry-created case is supplied as a session datum. */
function isSessionDatumPath(node: FormSyntax | undefined): boolean {
	while (node?.kind === "group") node = node.value;
	const steps: string[] = [];
	while (
		node?.kind === "child" &&
		!node.descendant &&
		node.step.kind === "name"
	) {
		steps.push(node.step.name);
		node = node.left;
	}
	return (
		node !== undefined &&
		literalInstanceId(node)?.value === "commcaresession" &&
		steps.length === 3 &&
		steps[1] === "data" &&
		steps[2] === "session"
	);
}

/** The emitter's print of a fixed tree, for a comparison of trees. */
function serializeForm(expr: WireExpr): string {
	return serializeWire(expr, { target: "xform", constraint: false }).text;
}

/** Whether `name` is the allocator's name for a guard of an operation whose
 *  id is one of `ids`: its base name (`generatedBaseName`), or that base with
 *  the suffix the allocator takes past a sibling of that name. Test 4 then
 *  holds the guard to the one the emitter writes for its operation. */
function isGeneratedCaseGuardName(name: string, operationId: string): boolean {
	return GUARD_KINDS.some((kind) =>
		isAllocatedName(name, generatedBaseName("guard", operationId, kind)),
	);
}

function guardOf(name: string, ids: ReadonlySet<string>): boolean {
	for (const id of ids) if (isGeneratedCaseGuardName(name, id)) return true;
	return false;
}

/** Whether `block` stands in the group a published placement keeps a
 *  child's block in. */
function keptInSubcases(xform: ReadXForm, block: ReadSaveToCaseBlock): boolean {
	const parent = block.wrappers[block.wrappers.length - 1];
	const role = parent === undefined ? undefined : xform.roles.get(parent);
	return role?.kind === "case-region" && role.container === "subcases";
}

/** The operation id the guard right after `block` is named after
 *  (`generatedBaseName("guard", id, kind)`), for a block in the group a
 *  published placement keeps a child's block in, whose own name is the
 *  placement's and names no operation. */
function keptName(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	guards: readonly ReadSaveToCaseBlock[],
): string | undefined {
	if (!keptInSubcases(xform, block)) return undefined;
	const siblings = (block.element.parent as Element | null)?.children.filter(
		isTag,
	);
	const next = siblings?.[siblings.indexOf(block.element) + 1];
	const guard = guards.find((one) => one.element === next);
	if (guard === undefined || !guardTargetsBlock(xform, guard, block))
		return undefined;
	const name = guard.path[guard.path.length - 1] as string;
	const HOLE_ID = "\u0000";
	for (const kind of GUARD_KINDS) {
		const [prefix, suffix] = generatedBaseName("guard", HOLE_ID, kind).split(
			HOLE_ID,
		) as [string, string];
		// The allocator may have suffixed the base past a sibling of its name.
		for (const base of [name, name.slice(0, name.lastIndexOf("_"))]) {
			if (
				!base.startsWith(prefix) ||
				!base.endsWith(suffix) ||
				base.length <= prefix.length + suffix.length
			)
				continue;
			const id = base.slice(prefix.length, base.length - suffix.length);
			if (isAllocatedName(name, generatedBaseName("guard", id, kind)))
				return id;
		}
	}
	return undefined;
}

/** The innermost repeat around a block, including a keyed or selected-case row. */
function repeatedBlockScope(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
): readonly string[] | undefined {
	for (
		let at = xform.nodes.get(block.path.join("/"))?.parent ?? null;
		at !== null;
		at = at.parent
	)
		if (at.template || at.role === "Repeat") return at.path;
	return undefined;
}

/** The refusal of a sibling node the form stage refused whole that a guard named `name` guards,
 *  where one stands beside the guard. */
function refusedGuardOwner(
	xform: ReadXForm,
	guard: ReadSaveToCaseBlock,
): StandingRefusal | undefined {
	const path = guardTargetPath(xform, guard);
	if (path === undefined) return undefined;
	const node = xform.nodes.get(path.slice(0, -2).join("/"));
	if (node === undefined) return undefined;
	const name = guard.path.at(-1) as string;
	return guardOf(name, new Set([node.name]))
		? xform.refusals.over({ element: node.element })
		: undefined;
}

function guardsBeside(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	guards: readonly ReadSaveToCaseBlock[],
	kind: GuardKind,
): ReadSaveToCaseBlock[] {
	const path = block.path;
	// A published subcase keeps HQ's slot name, while its guard names
	// the operation. Keep the same pairing used to recover its identity.
	const name = keptName(xform, block, guards) ?? (path.at(-1) as string);
	const parent = path.slice(0, -1).join("/");
	const keyedParent =
		path.length > 1 &&
		isAllocatedName(path.at(-2) as string, generatedBaseName("keyed", name))
			? path.slice(0, -2).join("/")
			: undefined;
	return guards.filter((guard) => {
		if (
			!isAllocatedName(
				guard.path.at(-1) as string,
				generatedBaseName("guard", name, kind),
			)
		)
			return false;
		if (!guardTargetsBlock(xform, guard, block)) return false;
		const heldParent = guard.path.slice(0, -1).join("/");
		if (heldParent === parent || heldParent === keyedParent) return true;
		const wrapper = guard.path.at(-2);
		const outer = guard.path.slice(0, -2).join("/");
		return (
			wrapper !== undefined &&
			isAllocatedName(wrapper, generatedBaseName("condition", name)) &&
			(outer === parent || outer === keyedParent)
		);
	});
}

function guardBeside(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	guards: readonly ReadSaveToCaseBlock[],
	kind: GuardKind,
): ReadSaveToCaseBlock | undefined {
	return guardsBeside(xform, block, guards, kind)[0];
}

/** A generated guard updates only the case type and returns the case ID
 * of its owner, or a blank ID when it fails. Names alone are ordinary form
 * authoring text and can also occur on independently authored blocks. */
function guardTargetsBlock(
	xform: ReadXForm,
	guard: ReadSaveToCaseBlock,
	block: ReadSaveToCaseBlock,
): boolean {
	return sameJson(guardTargetPath(xform, guard), [
		...block.path,
		"case",
		"@case_id",
	]);
}

const guardTargets = new WeakMap<
	ReadSaveToCaseBlock,
	readonly string[] | undefined
>();

function guardTargetPath(xform: ReadXForm, guard: ReadSaveToCaseBlock) {
	if (!guardTargets.has(guard))
		guardTargets.set(guard, readGuardTargetPath(xform, guard));
	return guardTargets.get(guard);
}

function readGuardTargetPath(
	xform: ReadXForm,
	guard: ReadSaveToCaseBlock,
): readonly string[] | undefined {
	const [caseNode, ...otherBlocks] = children(guard.element);
	if (caseNode === undefined || otherBlocks.length > 0) return undefined;
	const [update, ...otherActions] = children(caseNode);
	if (
		update === undefined ||
		localName(update) !== "update" ||
		otherActions.length > 0
	)
		return undefined;
	const [caseType, ...otherProperties] = children(update);
	if (
		caseType === undefined ||
		localName(caseType) !== "case_type" ||
		otherProperties.length > 0
	)
		return undefined;
	const bind = bindsUnder(xform, guard.path).get("case/@case_id");
	const calculate = ungroup(parse(bind?.attribs.calculate));
	if (
		calculate?.kind !== "call" ||
		calculate.name !== "if" ||
		calculate.args.length !== 3
	)
		return undefined;
	const [, id, fallback] = calculate.args;
	const onFailure = ungroup(fallback);
	if (
		id === undefined ||
		onFailure?.kind !== "string" ||
		onFailure.value !== ""
	)
		return undefined;
	const path = resolveContextPath(
		id,
		[...guard.path, "case", "@case_id"],
		xform.parsed.dataRoot.name,
		{ leadingParentsOnly: true, allowRelative: true },
	);
	return path?.at(-2) === "case" && path.at(-1) === "@case_id"
		? path
		: undefined;
}

function textGuardReadsRename(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	guards: readonly ReadSaveToCaseBlock[],
): boolean {
	const guard = guardBeside(xform, block, guards, "text");
	if (!guard) return false;
	const condition = parse(
		bindsUnder(xform, guard.path).get("case/@case_id")?.attribs.calculate,
	);
	if (!condition) return false;
	const path = [...block.path, "case", "update", "case_name"].join("/");
	let readsRename = false;
	visitSyntax(condition, (part) => {
		if (!readsRename)
			readsRename =
				resolveContextPath(
					part,
					[...guard.path, "case", "@case_id"],
					xform.parsed.dataRoot.name,
				)?.join("/") === path;
	});
	return readsRename;
}

/** Whether another Save to Case block's case ID is blank unless the create
 * `block`'s owner holds text: `if(<checks>, <case id>, '')` with
 * `string-length(<the owner>) > 0` (or `>= 1`, `!= 0`) among the checks
 * joined by `and`, as HQ's form builder keeps a text guard Nova wrote before
 * the owner had its condition, or as any author writes one. */
function blockRequiresCreatedOwner(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	other: ReadSaveToCaseBlock,
): boolean {
	const calculation = ungroup(
		parse(
			bindsUnder(xform, other.path).get("case/@case_id")?.attribs.calculate,
		),
	);
	if (
		calculation?.kind !== "call" ||
		calculation.name !== "if" ||
		calculation.args.length !== 3
	)
		return false;
	const [condition, , fallback] = calculation.args;
	const onFailure = ungroup(fallback);
	if (!condition || onFailure?.kind !== "string" || onFailure.value !== "")
		return false;
	const owner = [...block.path, "case", "create", "owner_id"];
	return conjuncts(condition).some((part) => {
		const check = ungroup(part);
		if (check?.kind !== "binary") return false;
		const length = ungroup(check.left);
		const limit = ungroup(check.right);
		return (
			length?.kind === "call" &&
			length.name === "string-length" &&
			length.args.length === 1 &&
			limit?.kind === "number" &&
			((check.op === ">" && limit.value === 0) ||
				(check.op === ">=" && limit.value === 1) ||
				(check.op === "!=" && limit.value === 0)) &&
			sameJson(
				resolveContextPath(
					length.args[0],
					[...other.path, "case", "@case_id"],
					xform.parsed.dataRoot.name,
				),
				owner,
			)
		);
	});
}

/** The nodes at and above `node` whose bind carries a `relevant`, each with
 * that condition's conjuncts: where any is false, Core leaves `node` out of
 * the submission. */
function relevanceHolders(
	xform: ReadXForm,
	node: DataNode | undefined,
): Map<DataNode, FormSyntax[]> {
	const found = new Map<DataNode, FormSyntax[]>();
	for (let at = node ?? null; at !== null; at = at.parent) {
		const relevant = parse(xform.binds.get(at)?.logic.relevant);
		if (relevant !== undefined) found.set(at, conjuncts(relevant));
	}
	return found;
}

/** Whether the create `block`'s owner, under its condition `condition`, can
 * be left out while another Save to Case block that requires it is sent:
 * that block's case ID is then blank, and Core refuses the submission
 * (`CaseXmlParserUtil.validateMandatoryProperty`). The other block is sent
 * where the owner is left out when every condition that can leave it out
 * also stands above the owner (the same node, so the create is never sent
 * without it), and the owner's condition and the conditions above it are not
 * all among the other block's (compared as written). Otherwise the block goes
 * with the owner, or the form leaves the question open, and the owner's
 * condition is no runtime refusal. The proof lane's classifier
 * (`manifest_value_classes.py::conditioned_aliased_create_owner`) applies
 * the same test. */
function ownerLeftOutBesideRequiringBlock(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	condition: string,
): boolean {
	const ownerCondition = parse(condition);
	if (ownerCondition === undefined) return false;
	const aboveOwner = relevanceHolders(
		xform,
		xform.nodes.get([...block.path, "case", "create"].join("/")),
	);
	const ownerNeeds = [
		...conjuncts(ownerCondition),
		...[...aboveOwner.values()].flat(),
	];
	return xform.saveToCaseBlocks.some((other) => {
		if (other === block || !blockRequiresCreatedOwner(xform, block, other))
			return false;
		const aboveOther = relevanceHolders(
			xform,
			xform.nodes.get([...other.path, "case"].join("/")) ??
				xform.nodes.get(other.path.join("/")),
		);
		if ([...aboveOther.keys()].some((node) => !aboveOwner.has(node)))
			return false;
		const otherNeeds = [...aboveOther.values()].flat();
		return !ownerNeeds.every((need) =>
			otherNeeds.some((has) => sameSyntax(need, has, { ruleSet: "form" })),
		);
	});
}

function guardKindsBeside(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	guards: readonly ReadSaveToCaseBlock[],
): GuardKind[] {
	return GUARD_KINDS.filter(
		(kind) => guardBeside(xform, block, guards, kind) !== undefined,
	);
}

function heldRetypeGuardType(
	xform: ReadXForm,
	guard: ReadSaveToCaseBlock,
): { kind: "fixed" | "skipped"; caseType: string } | undefined {
	const bind = bindsUnder(xform, guard.path).get("case/update/case_type");
	const tree = ungroup(parse(bind?.attribs.calculate));
	const type =
		tree?.kind === "call" && tree.name === "if" && tree.args.length === 3
			? ungroup(tree.args[2])
			: tree;
	if (
		type?.kind !== "string" ||
		caseOperationCaseTypeNameProblem(type.value) !== undefined ||
		RESERVED_CASE_OPERATION_TYPES.has(type.value)
	)
		return undefined;
	return { kind: tree === type ? "fixed" : "skipped", caseType: type.value };
}

/** The case_type leaf a generated guard reads instead of a literal
 * (xform/caseOps.ts::computedGuardTypePath). */
function guardTypeSource(
	operation: NonNullable<BlockRead["proposal"]>,
): "update" | "create" | undefined {
	if (operation.retypeExpression !== undefined) return "update";
	if (
		operation.retype === undefined &&
		(operation.typeExpression !== undefined ||
			(operation.typeChoice !== undefined &&
				!operation.typeChoice.reapplyPrimaryAtEnd))
	)
		return "create";
}

/** A guard can keep a calculation of its own, including a choice unrelated
 * to the condition on the preceding type write. Generated copies and the
 * older literal fallback stay in their existing representation. */
function independentGuardType(
	xform: ReadXForm,
	guard: ReadSaveToCaseBlock,
	operation: NonNullable<BlockRead["proposal"]>,
) {
	const bind = bindsUnder(xform, guard.path).get("case/update/case_type");
	const text = bind?.attribs.calculate;
	if (bind === undefined || text === undefined) return undefined;
	const tree = ungroup(parse(text));
	if (tree === undefined) return undefined;
	const formula = { text, site: { element: bind, attribute: "calculate" } };
	if (tree.kind === "string" && heldRetypeGuardType(xform, guard) !== undefined)
		return undefined;
	const from = [...guard.path, "case", "update", "case_type"];
	const root = xform.parsed.dataRoot.name;
	const readsType = (
		node: FormSyntax | undefined,
		action: "create" | "update",
	) =>
		node !== undefined &&
		sameJson(
			resolveContextPath(node, from, root, {
				leadingParentsOnly: true,
				allowRelative: true,
			}),
			[...operation.block.path, "case", action, "case_type"],
		);
	const generatedValue = (node: FormSyntax | undefined) => {
		const value = ungroup(node);
		const source = guardTypeSource(operation);
		if (source !== undefined) return readsType(value, source);
		return (
			value?.kind === "string" &&
			value.value === (operation.retype ?? operation.caseType)
		);
	};
	const condition = operation.retypeCondition?.text;
	if (condition === undefined && generatedValue(tree)) return undefined;
	if (tree.kind === "call" && tree.name === "if" && tree.args.length === 3) {
		const [test, active, skipped] = tree.args;
		if (
			condition !== undefined &&
			test !== undefined &&
			sameAtGeneratedBinds(test, from, parse(condition), [
				...operation.block.path,
				"case",
				"update",
				"case_type",
			]) &&
			generatedValue(active) &&
			(heldRetypeGuardType(xform, guard)?.kind === "skipped" ||
				(operation.kind === "create" && readsType(skipped, "create")))
		)
			return undefined;
	}
	return formula;
}

function sameKinds(a: readonly GuardKind[], b: readonly GuardKind[]): boolean {
	return a.length === b.length && a.every((kind) => b.includes(kind));
}

/**
 * A shared update of every selected case read as the own arm: its group's
 * presence is derived, so it has no condition of its own; each row's
 * condition is what follows its presence; and a row or a name that reads a
 * question's generated sibling is the question's own value (its link, for a
 * capture's), the sibling settled as generated.
 */
function sharedOwn(
	ctx: ReadContext,
	xform: ReadXForm,
	read: NonNullable<BlockRead["proposal"]>,
	rows: ReadonlyMap<string, SharedRow>,
): NonNullable<BlockRead["proposal"]> {
	const {
		condition: _group,
		renameCondition: _namePresence,
		ownerCondition: _ownerPresence,
		nativeOwnerUpdate: _ownerPlacement,
		...block
	} = read;
	const writes = read.writes.map((row): ProposedRow => {
		const one = rows.get(row.property);
		const sibling = one?.sibling;
		const value: ProposedRow["value"] =
			sibling === undefined || row.value.kind !== "text"
				? row.value
				: sibling.purpose === "url"
					? { kind: "capture", field: sibling.field }
					: { kind: "answer", field: sibling.field, site: row.value.site };
		if (value !== row.value && sibling !== undefined)
			settleSibling(ctx, xform, sibling);
		return {
			property: row.property,
			value,
			...(one?.rest !== undefined && { condition: one.rest }),
		};
	});
	const name = rows.get("case_name")?.sibling;
	if (read.rename !== undefined && name?.purpose === "trimmed")
		settleSibling(ctx, xform, name);
	return {
		...block,
		writes,
		...(read.rename !== undefined &&
			name?.purpose === "trimmed" && {
				rename: { ...read.rename, answer: name.field },
			}),
	};
}

/**
 * Whether the form holds what the emitter writes for a registration's own arm
 * beside its block: each question whose answer the arm saves as it is as the
 * case's name or external id carries the scalar check where its kind takes
 * one, because the own arm checks those questions wherever it is kept
 * (`placement.ts::placedBasic`, `caseScalarTextGuard.ts::caseScalarTextGuards`),
 * while a create in a block checks none. A Hidden Value takes no check, so a
 * question of that kind tells nothing.
 */
function ownGuardsPrinted(read: NonNullable<BlockRead["proposal"]>): boolean {
	const guarded = [
		read.name?.readsField,
		...read.writes.map((row) =>
			isCaseScalarTextProperty(row.property) && row.value.kind === "text"
				? row.value.readsField
				: undefined,
		),
	].filter((field): field is DraftField => field !== undefined);
	return guarded.every(
		(field) =>
			!caseScalarTextGuardIsChecked(field.kind) ||
			field.scalarCheck !== undefined,
	);
}

/** A form's own action cannot write a separate type from a saved check.
 * A literal on the placement matters as much as a calculation on the block. */
function hasIndependentGuardType(
	block: Pick<
		ProposedBlock,
		"guardTypeExpressions" | "fixedRetypeGuardType" | "fixedGuardTypes"
	>,
): boolean {
	return (
		block.guardTypeExpressions !== undefined ||
		block.fixedRetypeGuardType !== undefined ||
		block.fixedGuardTypes !== undefined
	);
}

/** A block of the session's case as the form's own arm, as far as the
 *  guards the emitter gives an operation read it (`operationGuardKinds`):
 *  its name, owner, rows and links, and no rename, which the own arm states
 *  as its name. */
function ownShape(read: NonNullable<BlockRead["proposal"]>): CaseOperation {
	return {
		action: "own",
		...(read.owner !== undefined && { owner: placeholder("value") }),
		writes: read.writes.map((row) => ({
			property: row.property,
			value: placeholder("value"),
		})),
		links: read.links.map((link) => ({
			identifier: link.identifier,
			targetType: link.targetType,
			relationship: link.relationship,
			keepTargetId: link.keepTargetId,
			nativeIndex: link.nativeIndex,
			target:
				link.target === null
					? null
					: link.target.kind === "expression"
						? { kind: "expression", expr: placeholder("value") }
						: { kind: "session" },
		})),
	} as unknown as CaseOperation;
}

/** The same block as an update of the session's case, for the guards it
 *  takes (`operationGuardKinds`). */
function updateShape(read: NonNullable<BlockRead["proposal"]>): CaseOperation {
	return {
		...(ownShape(read) as object),
		action: "update",
		caseType: read.caseType,
		target: { kind: "session" },
		...(read.rename !== undefined && { rename: placeholder("value") }),
		...(read.owner !== undefined && { owner: placeholder("value") }),
	} as unknown as CaseOperation;
}

/** A guard beside a direct retype of a keyed create produces no case ID
 * on any submission. A nonempty key always has Nova's prefix and an empty
 * key leaves the retype target empty already. Keep the case block present
 * in this proof, since Core treats an omitted block differently. */
function keyedRetypeWithoutGuardTarget(
	xform: ReadXForm,
	read: NonNullable<BlockRead["proposal"]>,
	guards: readonly ReadSaveToCaseBlock[],
	proposals: readonly { read: NonNullable<BlockRead["proposal"]> }[],
): boolean {
	const [scope, blockName] = read.block.path;
	if (
		scope === undefined ||
		blockName === undefined ||
		read.retype === undefined ||
		read.retype === read.caseType ||
		read.target.kind !== "op" ||
		read.condition !== undefined ||
		read.block.path.length !== 2 ||
		read.segments.join("/") !== "operations/block" ||
		bindsUnder(xform, [scope]).get("")?.attribs.relevant !== undefined
	)
		return false;
	const targetPath = read.target.path;
	const root = xform.parsed.dataRoot.name;
	const producer = proposals.find(
		({ read: earlier }) =>
			earlier.kind === "create" &&
			earlier.target.kind === "new" &&
			earlier.target.idFrom !== undefined &&
			earlier.target.idPrefix?.startsWith(`${AUTHORED_CASE_ID_VERSION}:`) &&
			`/${root}/${[...earlier.block.path, "case", "@case_id"].join("/")}` ===
				targetPath,
	);
	if (producer === undefined) return false;
	const target = `current()/../../../${blockName}/case/@case_id`;
	const blankId = `if(not(starts-with(${target}, '${AUTHORED_CASE_ID_VERSION}:')), ${target}, '')`;
	return guards.some((guard) => {
		if (
			guard.path.length !== 2 ||
			guard.path[0] !== scope ||
			guard.path[1] === undefined ||
			setvaluesUnder(xform, guard.path).length > 0 ||
			!isAllocatedName(
				guard.path[1],
				generatedBaseName("guard", blockName, "retype"),
			)
		)
			return false;
		const binds = bindsUnder(xform, guard.path);
		const id = binds.get("case/@case_id")?.attribs.calculate;
		return (
			id !== undefined &&
			binds.get("")?.attribs.relevant === undefined &&
			binds.get("case")?.attribs.relevant === undefined &&
			sameXPathText(id, blankId, { ruleSet: "form" })
		);
	});
}

/** A draft block can see creates and type effects from its enclosing row. */
function enclosingCaseEffect(
	producer: ReadSaveToCaseBlock,
	consumer: ReadSaveToCaseBlock,
): boolean {
	if (producer.repeat === null) return true;
	for (let scope = consumer.repeat; scope !== null; scope = scope.dataParent)
		if (scope === producer.repeat) return true;
	return false;
}

/** Follow a create's physical ID through the operations that write its type.
 * A root create is visible inside a repeat. A fixed unconditional later
 * write establishes the type even when an earlier calculation was open. */
function createdTargetTypes(
	xform: ReadXForm,
	path: string,
	block: ReadSaveToCaseBlock,
	earlier: readonly { read: NonNullable<BlockRead["proposal"]> }[],
): readonly string[] {
	const root = xform.parsed.dataRoot.name;
	const made = earlier.find(
		({ read: one }) =>
			one.kind === "create" &&
			`/${root}/${[...one.block.path, "case", "@case_id"].join("/")}` === path,
	)?.read;
	if (made === undefined || !enclosingCaseEffect(made.block, block)) return [];

	const changes = earlier
		.map(({ read }) => read)
		.filter(
			(change) => change.target.kind === "op" && change.target.path === path,
		);
	return caseTypesAfterChanges(xform, undefined, block, [made, ...changes]);
}

function createdTypes(made: NonNullable<BlockRead["proposal"]>) {
	if (made.typeExpression !== undefined)
		return namedCaseTypesOf(made.typeExpression.text);
	if (made.typeChoice !== undefined && !made.typeChoice.reapplyPrimaryAtEnd)
		return [made.caseType, made.typeChoice.otherwise];
	return made.caseType === "" ? [] : [made.caseType];
}

export function namedCaseTypesOf(text: string): readonly string[] {
	const result = finiteCaseTypeResults(parse(text));
	return result?.every(isCatalogTypeName) ? result : [];
}

export function isCatalogTypeName(name: string): boolean {
	return (
		caseOperationCaseTypeNameProblem(name) === undefined &&
		!RESERVED_CASE_OPERATION_TYPES.has(name)
	);
}

/** A known branch is evidence of a possible link, even if the whole
 * calculation does not constrain the type on every submission. */
export function linkFormulaTypes(
	text: string,
	initial: readonly string[],
): readonly string[] {
	const { names, open } = caseTypeResults(parse(text));
	return open ? [...new Set([...initial, ...names])] : names;
}

/** Data ancestors shared by two placed blocks are evaluated together. */
function sourceGroupConditions(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
): { path: string; never: boolean }[] {
	const result: { path: string; never: boolean }[] = [];
	for (let length = 1; length < block.path.length; length++) {
		const steps = block.path.slice(0, length);
		const path = steps.join("/");
		const node = xform.nodes.get(path);
		const role = node === undefined ? undefined : xform.roles.get(node);
		if (
			role?.kind !== "field" ||
			(role.field.kind !== "group" && role.field.kind !== "section")
		)
			continue;
		const relevant = bindsUnder(xform, steps).get("")?.attribs.relevant;
		if (relevant === undefined || isCall(relevant, "true")) continue;
		result.push({ path, never: isCall(relevant, "false") });
	}
	return result;
}

function joinCaseTypes(left: readonly string[], right: readonly string[]) {
	return left.length > 0 && right.length > 0
		? [...new Set([...left, ...right])]
		: [];
}

/** Only the last sibling can supply the type seen by a later read. Earlier
 * checks can have their own independent assignments to this same record. */
function lastGuardAssignment(
	change: ProposedBlock | NonNullable<BlockRead["proposal"]>,
) {
	const kind = change.lastGuard;
	if (kind === undefined) return undefined;
	const action = "action" in change ? change.action : change.kind;
	const formula = change.guardTypeExpressions?.find(
		({ guard }) => guard === kind,
	);
	// The ordinary text or link check itself assigns the declared type.
	// Only a different result needs an explicit override in the document.
	const defaultType =
		action === "update" &&
		formula === undefined &&
		change.retype === undefined &&
		change.retypeExpression === undefined
			? change.caseType
			: undefined;
	return {
		formula,
		fixed:
			change.fixedGuardTypes?.[kind] ??
			change.fixedRetypeGuardType ??
			defaultType,
		skipped: change.skippedGuardTypes?.[kind] ?? change.skippedRetypeGuardType,
	};
}

/** The link belongs to the record after its block and guard, as in
 * caseOperationLinkTypes. At this stage formula slots still hold placeholders. */
export function proposedLinkTypes(
	change: ProposedBlock,
	caseType: string,
): readonly string[] {
	const starting = change.directTargetTypes ?? [caseType];
	const guard = lastGuardAssignment(change);
	if (guard?.formula) return linkFormulaTypes(guard.formula.text, starting);
	if (guard?.fixed) return [guard.fixed];
	const initial =
		change.typeExpression !== undefined
			? linkFormulaTypes(change.typeExpression.text, starting)
			: change.typeChoice && !change.typeChoice.reapplyPrimaryAtEnd
				? [caseType, change.typeChoice.otherwise]
				: starting;
	const changed =
		change.retypeExpression !== undefined
			? linkFormulaTypes(change.retypeExpression.text, starting)
			: change.retype === undefined
				? undefined
				: [change.retype];
	if (changed === undefined) return initial;
	const condition = change.retypeCondition?.text;
	if (condition === undefined || isCall(condition, "true")) return changed;
	const skipped =
		guard?.skipped ??
		(guard && change.action === "update" ? caseType : undefined);
	const retained = skipped === undefined ? initial : [skipped];
	return isCall(condition, "false")
		? retained
		: [...new Set([...retained, ...changed])];
}

type TypeEffect = NonNullable<BlockRead["proposal"]> & {
	/** Only opening-date accounting follows possible aliases of the selected ID. */
	readonly selectedReach?: "direct" | "possible";
};

/** Keep every type a direct ID can hold when a prior block or its type
 * leaf may be absent. An empty set means the possible types are open.
 * Undefined means the ID does not exist on that branch. As in
 * walkCaseTypeFlow, only an ID available before a group can keep its
 * earlier type when the group is skipped. */
function caseTypesAfterChanges(
	xform: ReadXForm,
	initial: readonly string[] | undefined,
	block: ReadSaveToCaseBlock,
	changes: readonly TypeEffect[],
): readonly string[] {
	let actual = initial;
	const entered: {
		path: string;
		never: boolean;
		before: readonly string[] | undefined;
	}[] = [];
	const moveTo = (groups: ReturnType<typeof sourceGroupConditions>) => {
		let shared = 0;
		while (
			shared < entered.length &&
			entered[shared].path === groups[shared]?.path
		)
			shared++;
		while (entered.length > shared) {
			const exited = entered.pop();
			if (exited === undefined) break;
			if (exited.never || actual === undefined) actual = exited.before;
			else if (exited.before !== undefined)
				actual = joinCaseTypes(exited.before, actual);
		}
		for (const group of groups.slice(shared))
			entered.push({ ...group, before: actual });
	};
	const afterTypeWrite = (change: TypeEffect, before: readonly string[]) => {
		const active =
			change.retypeExpression !== undefined
				? namedCaseTypesOf(change.retypeExpression.text)
				: change.retype === undefined
					? undefined
					: [change.retype];
		const typeCondition = change.retypeCondition?.text;
		const alwaysChanges =
			typeCondition === undefined || isCall(typeCondition, "true");
		const guard = lastGuardAssignment(change);
		const independent = guard?.formula;
		const fixed = guard?.fixed;
		const fallback = fixed ?? (alwaysChanges ? undefined : guard?.skipped);
		if (
			active === undefined &&
			fixed === undefined &&
			independent === undefined
		)
			return before;
		const mainSkipped = isCall(typeCondition, "false");
		if (mainSkipped && fallback === undefined && independent === undefined)
			return before;
		const result =
			independent !== undefined
				? namedCaseTypesOf(independent.text)
				: fixed !== undefined
					? [fixed]
					: fallback === undefined
						? (active ?? [])
						: mainSkipped
							? [fallback]
							: active && active.length > 0
								? [...new Set([...active, fallback])]
								: [];
		return alwaysChanges || fallback !== undefined || independent !== undefined
			? result
			: joinCaseTypes(before, result);
	};
	for (const change of changes) {
		moveTo(sourceGroupConditions(xform, change.block));
		if (isCall(change.condition?.text, "false")) continue;
		// A later reference to a create's own ID can only run on a branch
		// where the create ran. A skipped group leaves no earlier case.
		if (change.kind === "create" && change.selectedReach === undefined) {
			actual = afterTypeWrite(change, createdTypes(change));
			continue;
		}
		if (actual === undefined) continue;
		// A create on an existing ID assigns its type before its own update
		// and guards. Only the final type survives on the matching branch.
		const result = afterTypeWrite(
			change,
			change.kind === "create" ? createdTypes(change) : actual,
		);
		if (result === actual) continue;
		// This pass precedes field identity minting. The draft repeat node
		// already identifies the same iteration without conflating it with root.
		const alwaysApplies =
			change.selectedReach !== "possible" &&
			enclosingCaseEffect(change.block, block) &&
			(change.condition === undefined || isCall(change.condition.text, "true"));
		actual = alwaysApplies ? result : joinCaseTypes(actual, result);
	}
	moveTo(sourceGroupConditions(xform, block));
	return actual ?? [];
}

function selectedRowTarget(
	xform: ReadXForm,
	block: ReadSaveToCaseBlock,
	target: ProposedTarget,
): string | undefined {
	if (target.kind !== "session") return undefined;
	const node = parse(target.text);
	if (node === undefined) return undefined;
	const path = resolveContextPath(
		node,
		[...block.path, "case", "@case_id"],
		xform.parsed.dataRoot.name,
		{ leadingParentsOnly: true, allowRelative: true },
	);
	return isSelectedCaseRowId(xform, block, path) ? path?.join("/") : undefined;
}

function isIndexLookup(link: ProposedLink): boolean {
	return link.target?.kind === "expression" && !link.keepTargetId;
}

function markIndexLookups(
	proposal: NonNullable<BlockRead["proposal"]>,
	guarded: ReadonlySet<string>,
): NonNullable<BlockRead["proposal"]> {
	return {
		...proposal,
		links: proposal.links.map((link): ProposedLink => {
			if (!isIndexLookup(link) || guarded.has(link.identifier)) return link;
			const { target } = link;
			// An unguarded lookup can select a household and label the
			// resulting ID as a clinic, or leave its label blank. The
			// lookup still tests the same type at form opening.
			if (
				target?.kind === "expression" &&
				target.caseType !== undefined &&
				target.caseType !== link.targetType
			)
				return { ...link, nativeIndex: { lookupType: target.caseType } };
			return { ...link, nativeIndex: "lookup" };
		}),
	};
}

interface IndexGuardCandidate {
	readonly identifier: string;
	readonly held: boolean;
	matches(check: FormSyntax): boolean;
}

/** Split the ordered checks at the middle link of a best assignment.
 * score[j] is the most held names we can keep for checks from j onwards,
 * or -1 if a check would go unmatched. Walk links
 * backwards and checks forwards so the next link's scores are still
 * available. At a tie take the earlier link. Carry only the position at
 * the midpoint, so reconstructing the match never needs a quadratic table. */
function splitIndexChecks(
	links: readonly IndexGuardCandidate[],
	checks: readonly FormSyntax[],
	middle: number,
): number | undefined {
	const count = checks.length;
	const score = new Int32Array(count + 1).fill(-1);
	const split = new Int32Array(count + 1);
	score[count] = 0;
	for (let i = links.length - 1; i >= 0; i--) {
		const link = links[i];
		// Both sides need at least as many links as checks.
		const first = Math.max(0, count - (links.length - i));
		const last = Math.min(i, count);
		chargeWork("visit", last - first + 1);
		for (let j = first; j <= last; j++) {
			const skip = score[j];
			const rest = j === count ? -1 : score[j + 1];
			const take = rest + (link.held ? 1 : 0);
			if (rest >= 0 && take >= skip && link.matches(checks[j])) {
				score[j] = take;
				if (i < middle) split[j] = split[j + 1];
			} else score[j] = skip;
			if (i === middle) split[j] = j;
		}
	}
	return score[0] < 0 ? undefined : split[0];
}

/** First imports and unchanged checks each need only one pass.
 * On edits, match all checks to eligible links while
 * keeping as many of the previously checked names as the order permits. */
function matchIndexChecks(
	links: readonly IndexGuardCandidate[],
	checks: readonly FormSyntax[],
	guarded: Set<string>,
): boolean {
	if (checks.length === 0) return true;
	if (checks.length > links.length) return false;
	chargeWork("visit", links.length);
	const preferred = links.filter((link) => link.held);
	if (preferred.length === 0) {
		let next = 0;
		for (const link of links) {
			if (!link.matches(checks[next])) continue;
			guarded.add(link.identifier);
			next++;
			if (next === checks.length) return true;
		}
		return false;
	}
	if (
		preferred.length === checks.length &&
		preferred.every((link, i) => link.matches(checks[i]))
	) {
		for (const link of preferred) guarded.add(link.identifier);
		return true;
	}
	if (links.length === 1) return false;
	const middle = Math.floor(links.length / 2);
	const split = splitIndexChecks(links, checks, middle);
	return (
		split !== undefined &&
		matchIndexChecks(links.slice(0, middle), checks.slice(0, split), guarded) &&
		matchIndexChecks(links.slice(middle), checks.slice(split), guarded)
	);
}

/** A guard counts only the selectors it protects, in index order. Match
 * the complete saved selector, including the case type at form opening
 * (which may differ from the label written after a retype). */
function retainMixedIndexLookups(
	xform: ReadXForm,
	proposal: NonNullable<BlockRead["proposal"]>,
	guards: readonly ReadSaveToCaseBlock[],
	held: ReadonlySet<string> | undefined,
	earlierChanges: ReadonlyMap<string, readonly TypeEffect[]>,
): NonNullable<BlockRead["proposal"]> {
	const lookups = proposal.links.filter(isIndexLookup);
	if (lookups.length < 2) return proposal;
	const guard = guardBeside(xform, proposal.block, guards, "type");
	if (!guard) return proposal;
	const bind = bindsUnder(xform, guard.path).get("case/@case_id");
	const calculation = ungroup(parse(bind?.attribs.calculate));
	if (calculation?.kind !== "call" || !calculation.args[0]) return proposal;
	const guardBind = [...guard.path, "case", "@case_id"];
	const checks: FormSyntax[] = [];
	const test = w.gt(w.call("count", [holeWire()]), w.num(0));
	for (const part of conjuncts(calculation.args[0])) {
		const selector = matchesTemplateIn(part, test, HOLE);
		if (selector) checks.push(selector);
	}
	if (checks.length === 0 || checks.length >= lookups.length) return proposal;
	const binds = bindsUnder(xform, proposal.block.path);
	// A check asserts the destination type. A link may submit another
	// label for exactly the same lookup, including an empty label. That
	// label is only eligible if the same ID changed type before this block.
	const eligible = lookups.flatMap(({ identifier, target, targetType }) => {
		if (target?.kind !== "expression" || !target.caseType || !targetType)
			return [];
		const selector = parse(
			binds.get(`case/index/${identifier}`)?.attribs.calculate,
		);
		const path = [...proposal.block.path, "case", "index", identifier];
		const preceding = earlierChanges.get(target.caseType) ?? [];
		chargeWork("visit", preceding.length);
		const changes = preceding.filter((change) => {
			if (!enclosingCaseEffect(change.block, proposal.block)) return false;
			const idBind = bindsUnder(xform, change.block.path).get("case/@case_id");
			const id = parse(idBind?.attribs.calculate);
			if (!id) return false;
			const at = [...change.block.path, "case", "@case_id"];
			return (
				sameAtGeneratedBinds(id, at, selector, path) ||
				sameAtGeneratedBinds(id, at, selector, path, true)
			);
		});
		const types = changes.length
			? caseTypesAfterChanges(xform, [target.caseType], proposal.block, changes)
			: [target.caseType];
		if (!types.includes(targetType)) return [];
		return [{ identifier, selector, path }];
	});
	// Preserve an exact route match first, even when a second connection
	// reaches the same answer by returning through a repeat.
	for (const contextualize of [false, true]) {
		const candidates = eligible.map(
			({ identifier, selector, path }): IndexGuardCandidate => ({
				identifier,
				held: held?.has(identifier) ?? false,
				matches: (check) =>
					sameAtGeneratedBinds(check, guardBind, selector, path) ||
					(contextualize &&
						sameAtGeneratedBinds(check, guardBind, selector, path, true)),
			}),
		);
		const guarded = new Set<string>();
		if (matchIndexChecks(candidates, checks, guarded))
			return markIndexLookups(proposal, guarded);
	}
	return proposal;
}

function retainUntypedSelectedLinks(
	xform: ReadXForm,
	proposal: NonNullable<BlockRead["proposal"]>,
	earlier: readonly { read: NonNullable<BlockRead["proposal"]> }[],
	basicMenuTypes: readonly string[],
): NonNullable<BlockRead["proposal"]> {
	let changed = false;
	const links = proposal.links.map((link): ProposedLink => {
		if (link.target?.kind !== "session" || link.selected === undefined)
			return link;
		const { row, caseType } = link.selected;
		const text = link.target.text;
		const types = caseTypesAfterChanges(
			xform,
			basicMenuTypes.includes(caseType) &&
				(row !== undefined || targetsSelectedCase(link.target))
				? basicMenuTypes
				: [caseType],
			proposal.block,
			earlier.flatMap(({ read }) => {
				const target = read.target;
				// A text or link check can change the selected case's type
				// even when the main update has no type calculation.
				if (
					read.retype === undefined &&
					read.retypeExpression === undefined &&
					read.lastGuard === undefined
				)
					return [];
				const same =
					row !== undefined
						? selectedRowTarget(xform, read.block, target) === row
						: (target.kind === "session" ||
								(target.kind === "expression" &&
									target.selectionCaseType !== undefined)) &&
							sameXPathText(target.text, text, { ruleSet: "form" });
				return same ? [read] : [];
			}),
		);
		// The selected ID and the saved index type are independent when the
		// index names a different type or an earlier transaction retypes it.
		if (types.length === 1 && types[0] === link.targetType) return link;
		changed = true;
		return { ...link, keepTargetId: true };
	});
	return changed ? { ...proposal, links } : proposal;
}

function selectedId(text: string): boolean {
	return sameXPathText(text, serializeForm(sessionDataRef("case_id")), {
		ruleSet: "form",
	});
}

function targetsSelectedCase(target: ProposedTarget): boolean {
	return target.kind === "session" && selectedId(target.text);
}

type SelectedReach = "direct" | "possible" | "distinct";

/** As in caseOperationTargetsProvablyDistinct, an answer-keyed create
 * can overwrite an existing case. A fresh UUID and the worker cannot. */
function selectedReach(
	target: ProposedTarget,
	creates: ReadonlyMap<string, SelectedReach>,
): SelectedReach {
	if (targetsWorkerRecord(target)) return "distinct";
	if (target.kind === "op") return creates.get(target.path) ?? "possible";
	if (target.kind === "new") {
		if (target.authoredId !== undefined)
			return selectedId(target.authoredId.text) ? "direct" : "possible";
		return target.idFrom === undefined ? "distinct" : "possible";
	}
	return targetsSelectedCase(target) ? "direct" : "possible";
}

/** A subsequent operation's editor label is separate from the actual
 * types reachable through the case ID the operation names. */
function withTargetTypes(
	proposal: NonNullable<BlockRead["proposal"]>,
	types: readonly string[],
	openingTypes: readonly string[],
): NonNullable<BlockRead["proposal"]> {
	const actual = types.includes(proposal.caseType)
		? proposal.caseType
		: types[0];
	return {
		...proposal,
		...(types.length > 1 && { directTargetTypes: types }),
		...(openingTypes.length === 1 && { selectedCaseType: openingTypes[0] }),
		...(actual !== undefined &&
			actual !== proposal.caseType && {
				caseType: actual,
				editorCaseType: proposal.caseType,
			}),
	};
}

/** The emitter writes a same-type leaf to give an otherwise empty update
 * its ordering in Core and HQ. Require the proven actual type and the
 * whole leaf shape so an intentional retype, even to the editor's own
 * label, remains a write when a previous block can have changed the type. */
function withoutOrderingTypeWrite(
	xform: ReadXForm,
	proposal: NonNullable<BlockRead["proposal"]>,
	guards: readonly ReadSaveToCaseBlock[],
): NonNullable<BlockRead["proposal"]> {
	if (
		proposal.retype === undefined ||
		proposal.retype !== proposal.caseType ||
		proposal.editorCaseType !== undefined ||
		proposal.retypeCondition !== undefined ||
		proposal.kind === "create" ||
		guardKindsBeside(xform, proposal.block, guards).includes("retype")
	)
		return proposal;
	const update = xform.nodes.get(
		[...proposal.block.path, "case", "update"].join("/"),
	);
	if (update === undefined || children(update.element).length !== 1)
		return proposal;
	const { retype: _ordering, ...rest } = proposal;
	return {
		...rest,
		kind: rest.closes && !hasUpdateOnlyCaseFacets(rest) ? "close" : "update",
	};
}

/**
 * Pass 1: reads every Save to Case block of `form` by the four tests, the
 * last of which waits for the bound document. Each block that passes the
 * first three is proposed as one operation, its texts registered for the
 * expression stage; each that fails is one finding at its place. Claims
 * every block, its binds and setvalues, and the wrappers it stands under.
 */
export function readSaveToCaseBlocks(
	ctx: ReadContext,
	module: DraftModule,
	form: DraftForm,
): void {
	const xform = form.xform;
	if (xform === null || xform.saveToCaseBlocks.length === 0) return;
	const root = xform.parsed.dataRoot.name;
	const reading: FormBlocks = {
		proposals: [],
		failed: [],
		guards: new Map(),
		registrations: new Map(),
	};
	const placeOf = (block: ReadSaveToCaseBlock): HqPlace =>
		questionPlace(form.place as Extract<HqPlace, { kind: "form" }>, block.path);
	const earlierCreates = new Map<string, SelectedReach>();
	const openingEffects: TypeEffect[] = [];
	let proposed: { read: NonNullable<BlockRead["proposal"]> }[] = [];
	const namedGuards = xform.saveToCaseBlocks.filter((block) => {
		const role = xform.roles.get(
			xform.nodes.get(block.path.join("/")) as DataNode,
		);
		return (
			block.refusal === undefined &&
			role?.kind === "case-region" &&
			role.container === "guard"
		);
	});
	const guardOwners = new Map<ReadSaveToCaseBlock, ReadSaveToCaseBlock>();
	for (const block of xform.saveToCaseBlocks) {
		for (const kind of GUARD_KINDS) {
			for (const guard of guardsBeside(xform, block, namedGuards, kind)) {
				guardOwners.set(guard, block);
				const claimed = reading.guards.get(block) ?? [];
				claimed.push(guard);
				reading.guards.set(block, claimed);
			}
		}
	}
	const guards = namedGuards.filter((block) => guardOwners.has(block));
	// Blocks keep their scoped data paths as their source identities. The
	// operation's editor id is allocated separately after reading all paths.
	for (const block of xform.saveToCaseBlocks) {
		// A block the data tree refused (two siblings of one name in it or at it)
		// is that one finding, at the form; the form stage claimed the block, its
		// binds and its setvalues, and what stands around it stands under it.
		if (block.refusal !== undefined) {
			reading.failed.push({
				block,
				place: block.refusal.place ?? form.place,
				claim: block.refusal.claim,
				...(block.refusal.detail === undefined
					? {}
					: { detail: block.refusal.detail }),
			});
			continue;
		}
		const place = placeOf(block);
		if (guardOwners.has(block)) continue;
		const refusedOwner = namedGuards.includes(block)
			? refusedGuardOwner(xform, block)
			: undefined;
		if (refusedOwner !== undefined) {
			reading.failed.push({
				block,
				place: refusedOwner.place ?? place,
				claim: refusedOwner.claim,
				detail: refusedOwner.detail,
				at: refusedOwner.at,
			});
			continue;
		}
		if (!scopeOk(xform, block)) {
			reading.failed.push({
				block,
				place,
				claim: SAVE_TO_CASE_CLAIMS.outsideShape,
			});
			continue;
		}
		const read = readBlock(ctx, form, xform, block, place, earlierCreates);
		if (!read.ok || read.proposal === undefined) {
			// The group a published placement keeps a child's block in holds no
			// author's block: one it holds that Nova does not write today is of
			// an earlier shape of Nova's own.
			const kept =
				read.claim !== SAVE_TO_CASE_CLAIMS.childLostOnSave &&
				read.claim !== SAVE_TO_CASE_CLAIMS.leafRequired &&
				keptInSubcases(xform, block);
			reading.failed.push({
				block,
				place,
				claim: kept
					? SAVE_TO_CASE_CLAIMS.outsideShape
					: (read.claim ?? SAVE_TO_CASE_CLAIMS.outsideShape),
				...(!kept && read.detail !== undefined && { detail: read.detail }),
				...(!kept && read.at !== undefined && { at: read.at }),
			});
			continue;
		}
		// A create whose owner a condition can leave out, beside a guard that
		// requires that owner: when the condition is false the guard's case ID
		// is blank, and Core refuses the submission. Its owner condition is the
		// refusal's value, so the expression stage never holds it.
		const ownerBind = bindsUnder(xform, block.path).get("case/create/owner_id");
		const ownerCondition = ownerBind?.attribs.relevant;
		if (
			read.proposal.kind === "create" &&
			ownerBind !== undefined &&
			ownerCondition !== undefined &&
			!sameXPathText(ownerCondition, "true()", { ruleSet: "form" }) &&
			ownerLeftOutBesideRequiringBlock(xform, block, ownerCondition)
		) {
			reading.failed.push({
				block,
				place,
				claim: SAVE_TO_CASE_CLAIMS.missingOwnerGuard,
				at: { element: ownerBind, attribute: "relevant" },
			});
			continue;
		}
		let proposal = read.proposal;
		// Own-case recognition needs the presence of a guard. Which links
		// it protects can wait until the operation has its identity.
		if (
			proposal.links.some(isIndexLookup) &&
			!guardBeside(xform, proposal.block, guards, "type")
		)
			proposal = markIndexLookups(proposal, new Set());
		const reach = selectedReach(proposal.target, earlierCreates);
		if (proposal.kind === "create")
			earlierCreates.set(
				`/${root}/${[...block.path, "case", "@case_id"].join("/")}`,
				reach,
			);
		// The selected case ID decides where a direct update or close lands.
		// Vellum's type label remains in the editor. The operation uses the
		// type of the case chosen by the basic entry.
		const selectedType = module.module.caseType;
		const selectedRow = selectedRowTarget(xform, block, proposal.target);
		const multiple = isMultiSelectMenu({
			case_details: module.json.peek("case_details"),
			search_config: module.json.peek("search_config"),
		});
		const addressesSelectedCase =
			selectedType !== undefined &&
			!RESERVED_CASE_OPERATION_TYPES.has(selectedType) &&
			module.json.peek("doc_type") === "Module" &&
			(form.form.type === "followup" || form.form.type === "close") &&
			proposal.kind !== "create" &&
			(multiple
				? selectedRow !== undefined
				: targetsSelectedCase(proposal.target));
		const search = module.json.peek("search_config");
		const otherTypes = isJsonObject(search)
			? search.additional_case_types
			: undefined;
		const listedTypes =
			selectedType === undefined
				? []
				: [
						selectedType,
						...new Set(
							Array.isArray(otherTypes)
								? otherTypes.filter(
										(type): type is string =>
											typeof type === "string" && type !== selectedType,
									)
								: [],
						),
					];
		const selectedTypes = addressesSelectedCase
			? caseTypesAfterChanges(
					xform,
					listedTypes,
					proposal.block,
					proposed
						.map(({ read }) => read)
						.filter((earlier) =>
							selectedRow === undefined
								? targetsSelectedCase(earlier.target)
								: selectedRowTarget(xform, earlier.block, earlier.target) ===
									selectedRow,
						),
				)
			: [];
		const advancedTarget =
			proposal.target.kind === "expression" &&
			proposal.target.selectionCaseType !== undefined
				? proposal.target
				: undefined;
		const explicitTarget =
			proposal.target.kind === "expression" &&
			proposal.target.caseType !== undefined
				? proposal.target
				: undefined;
		const reachableTypes =
			advancedTarget?.selectionCaseType !== undefined
				? caseTypesAfterChanges(
						xform,
						[advancedTarget.selectionCaseType],
						proposal.block,
						proposed
							.map(({ read }) => read)
							.filter(
								({ target }) =>
									target.kind === "expression" &&
									target.selectionCaseType !== undefined &&
									sameXPathText(target.text, advancedTarget.text, {
										ruleSet: "form",
									}),
							),
					)
				: proposal.target.kind === "worker-record"
					? ["commcare-user"]
					: addressesSelectedCase
						? selectedTypes
						: proposal.target.kind === "op" && proposal.kind !== "create"
							? createdTargetTypes(
									xform,
									proposal.target.path,
									proposal.block,
									proposed,
								)
							: explicitTarget !== undefined &&
									explicitTarget.caseType !== undefined
								? caseTypesAfterChanges(
										xform,
										[explicitTarget.caseType],
										proposal.block,
										proposed
											.map(({ read }) => read)
											.filter(
												(earlier) =>
													earlier.target.kind === "expression" &&
													enclosingCaseEffect(earlier.block, proposal.block) &&
													sameXPathText(
														earlier.target.text,
														explicitTarget.text,
														{
															ruleSet: "form",
														},
													),
											),
									)
								: [];
		const openingTypes =
			addressesSelectedCase &&
			!multiple &&
			block.repeat === null &&
			proposal.writes.some((row) => row.property === CASE_OPENED_DAY_PROPERTY)
				? caseTypesAfterChanges(xform, listedTypes, block, openingEffects)
				: [];
		proposal = withTargetTypes(
			retainUntypedSelectedLinks(
				xform,
				proposal,
				proposed,
				module.json.peek("doc_type") === "Module" ? listedTypes : [],
			),
			reachableTypes,
			openingTypes,
		);
		// Compare a fixed assignment with the guard this operation would
		// generate after resolving the ID. A literal matching the editor
		// label can override an earlier change or a calculated type.
		let finalGuardType: string | undefined;
		if (proposal.kind === "update" || proposal.kind === "create") {
			const defaultLiteral =
				proposal.retypeCondition === undefined &&
				guardTypeSource(proposal) === undefined
					? (proposal.retype ?? proposal.caseType)
					: undefined;
			const typeByGuard = GUARD_KINDS.flatMap((kind) =>
				guardsBeside(xform, proposal.block, guards, kind).map((guard) => {
					const formula = independentGuardType(xform, guard, proposal);
					return {
						kind,
						type:
							formula === undefined
								? heldRetypeGuardType(xform, guard)
								: undefined,
						formula,
					};
				}),
			);
			const lastGuard = typeByGuard.at(-1)?.kind;
			if (lastGuard !== undefined) proposal = { ...proposal, lastGuard };
			const guardTypeExpressions = typeByGuard.flatMap(({ kind, formula }) =>
				formula === undefined ? [] : [{ guard: kind, ...formula }],
			);
			if (guardTypeExpressions.length > 0)
				proposal = { ...proposal, guardTypeExpressions };
			const firstType = typeByGuard[0]?.type;
			const lastType = typeByGuard.at(-1)?.type;
			if (lastType?.kind === "fixed") finalGuardType = lastType.caseType;
			if (
				firstType !== undefined &&
				typeByGuard.every(
					({ type }) =>
						type?.kind === firstType.kind &&
						type.caseType === firstType.caseType,
				)
			) {
				if (firstType.kind === "fixed" && firstType.caseType !== defaultLiteral)
					proposal = { ...proposal, fixedRetypeGuardType: firstType.caseType };
				else if (
					firstType.kind === "skipped" &&
					proposal.retypeCondition !== undefined
				)
					proposal = {
						...proposal,
						skippedRetypeGuardType: firstType.caseType,
					};
			} else if (typeByGuard.length > 1) {
				const fixedGuardTypes: Partial<Record<GuardKind, string>> = {};
				const skippedGuardTypes: Partial<Record<GuardKind, string>> = {};
				for (const { kind, type } of typeByGuard) {
					if (type?.kind === "skipped") skippedGuardTypes[kind] = type.caseType;
					if (type?.kind === "fixed" && type.caseType !== defaultLiteral)
						fixedGuardTypes[kind] = type.caseType;
				}
				if (Object.keys(fixedGuardTypes).length > 0)
					proposal = { ...proposal, fixedGuardTypes };
				if (Object.keys(skippedGuardTypes).length > 0)
					proposal = { ...proposal, skippedGuardTypes };
			}
		}
		// Keep the last physical type assignment before removing an ordering
		// write. A rename guard can restore a type an earlier alias changed.
		if (
			reach !== "distinct" &&
			(proposal.kind === "create" ||
				proposal.retype !== undefined ||
				proposal.retypeExpression !== undefined ||
				proposal.guardTypeExpressions !== undefined ||
				finalGuardType !== undefined)
		)
			openingEffects.push({
				...proposal,
				selectedReach: reach,
				...(finalGuardType !== undefined && {
					fixedRetypeGuardType: finalGuardType,
				}),
			});
		proposed.push({
			read:
				reachableTypes.length === 1 && advancedTarget === undefined
					? withoutOrderingTypeWrite(xform, proposal, guards)
					: proposal,
		});
	}
	for (const candidate of proposed) {
		let { read } = candidate;
		const guardKinds = guardKindsBeside(xform, read.block, guards);
		// Only an update's type change takes a retype guard
		// (`forms.ts::caseOperationProtectsAuthoredKey`): a create's placement
		// says nothing of one.
		if (
			read.kind === "update" &&
			(read.retypeExpression !== undefined || read.retype !== undefined)
		) {
			if (!guardKinds.includes("retype"))
				read = { ...read, noRetypeKeyGuard: true };
			else if (read.retype !== undefined && read.retype === read.caseType)
				read = { ...read, keepRetypeKeyGuard: true };
			if (
				read.kind === "update" &&
				read.skippedRetypeGuardType === read.caseType
			) {
				const { skippedRetypeGuardType: _derived, ...rest } = read;
				read = rest;
			}
			candidate.read = read;
		}
		const binds = bindsUnder(xform, read.block.path);
		if (read.rename !== undefined && read.shared === undefined) {
			const calculate = binds.get("case/update/case_name")?.attribs.calculate;
			const rawRename =
				calculate !== undefined && !untrimmed(calculate).trimmed;
			const noRenameGuard = !textGuardReadsRename(xform, read.block, guards);
			if (rawRename || noRenameGuard)
				read = {
					...read,
					...(rawRename && { rawRename: true as const }),
					...(noRenameGuard && { noRenameGuard: true as const }),
				};
		}
		candidate.read = read;
		if (read.kind !== "create") continue;
		const raw = (key: string) => {
			const value = binds.get(key)?.attribs.calculate;
			return value !== undefined && !untrimmed(value).trimmed;
		};
		const nameFromTrimmedAnswer =
			read.name?.answer !== undefined && !isBuiltFromBasicChild(form, read);
		const rawName = !nameFromTrimmedAnswer && raw("case/create/case_name");
		const rawOwner = raw("case/create/owner_id");
		const noTextGuard = !guardKinds.includes("text");
		if (
			nameFromTrimmedAnswer ||
			rawName ||
			rawOwner ||
			noTextGuard ||
			read.noCreateOwner
		)
			candidate.read = {
				...read,
				createScalars: {
					...(nameFromTrimmedAnswer && { nameFromTrimmedAnswer: true }),
					...(rawName && { rawName: true }),
					...(rawOwner && { rawOwner: true }),
					...(read.noCreateOwner && { omitOwner: true }),
					...(noTextGuard && { noTextGuard: true }),
				},
			};
	}

	// A UUID generated at form opening is readable immediately. Its case
	// does not exist until Core processes the create in submission order.
	// An earlier create with an authored ID could have reused that same ID.
	const freshCreates = new Map<string, ReadSaveToCaseBlock>();
	for (const { read } of proposed)
		if (
			read.target.kind === "new" &&
			read.target.idFrom === undefined &&
			read.target.authoredId === undefined
		)
			freshCreates.set(
				[...read.block.path, "case", "@case_id"].join("/"),
				read.block,
			);
	const futureCreates = new Set(freshCreates.keys());
	proposed = proposed.filter(({ read }) => {
		const { block, target } = read;
		if (target.kind === "new") {
			if (target.authoredId !== undefined) futureCreates.clear();
			else futureCreates.delete([...block.path, "case", "@case_id"].join("/"));
			return true;
		}
		if (
			target.kind === "expression" &&
			target.caseType !== undefined &&
			selectsFreshId(xform, block, target.text, freshCreates)
		) {
			reading.failed.push({
				block,
				place: read.place,
				claim: SAVE_TO_CASE_CLAIMS.deviceRefuses,
			});
			return false;
		}
		if (
			futureCreates.size === 0 ||
			target.kind !== "expression" ||
			!target.keepTargetId ||
			!children(block.element).some(
				(child) =>
					localName(child) === "case" &&
					children(child).some((part) =>
						["update", "close"].includes(localName(part)),
					),
			)
		)
			return true;
		const id = parse(target.text);
		const path =
			id === undefined
				? undefined
				: resolveContextPath(id, [...block.path, "case", "@case_id"], root, {
						leadingParentsOnly: true,
						allowRelative: true,
					});
		if (path === undefined || !futureCreates.has(path.join("/"))) return true;
		// A reference from outside the producer's repeat can name several
		// IDs. Leave that ambiguity to expression reading, just as for an
		// earlier create or a lookup against the restored cases.
		const producer = freshCreates.get(path.join("/"));
		if (producer === undefined) return true;
		const row = repeatedBlockScope(xform, producer);
		if (row && !row.every((step, i) => block.path[i] === step)) return true;
		reading.failed.push({
			block,
			place: read.place,
			claim: SAVE_TO_CASE_CLAIMS.deviceRefuses,
		});
		return false;
	});
	for (const proposal of [...proposed]) {
		const { read } = proposal;
		if (!keyedRetypeWithoutGuardTarget(xform, read, guards, proposed)) continue;
		reading.failed.push({
			block: read.block,
			place: read.place,
			claim: SAVE_TO_CASE_CLAIMS.deviceRefuses,
		});
		proposed.splice(proposed.indexOf(proposal), 1);
	}

	// The own arm in a block, where the form's own arm stands in no slot: the
	// Basic own arm, or an Advanced form's load of its own case, that writes.
	const ownTaken = [
		...(basicCaseReading(form)?.operations ?? []),
		...(advancedCaseReading(form)?.operations ?? []),
	].some(
		(one) =>
			one.action === "own" &&
			(one.writes.length > 0 ||
				one.name !== undefined ||
				one.owner !== undefined),
	);
	const menuType = module.module.caseType;
	const type = form.form.type;
	const severalCases =
		(type === "followup" || type === "close") &&
		isMultiSelectMenu({
			case_details: module.json.peek("case_details"),
			search_config: module.json.peek("search_config"),
		});
	// The own arm where its block prints back as the own arm's: each row of an
	// answer as it is led by its presence, and the guards the own arm takes.
	// Where the form's own case also has a basic block that writes nothing,
	// a block that prints back as an update of the session's case as well is
	// that update, beside the basic block. The two differ by name: the
	// emitter names a block by its operation's id, and the basic block's
	// operation takes the id the own arm would.
	const bareOwnId = basicCaseReading(form)?.bareOwnId;
	const ownCandidate =
		!ownTaken &&
		menuType !== undefined &&
		(type === "followup" || type === "close")
			? proposed.find(({ read }) => {
					if (
						read.kind === "create" ||
						read.editorCaseType !== undefined ||
						read.caseType !== menuType ||
						read.target.kind !== "session" ||
						read.block.repeat !== null ||
						read.segments.join("/") !== "operations/block" ||
						read.retype !== undefined ||
						read.retypeExpression !== undefined ||
						hasIndependentGuardType(read) ||
						read.ownerCondition !== undefined ||
						read.renameCondition !== undefined
					)
						return false;
					const present = guardKindsBeside(xform, read.block, guards);
					const answers = read.writes.flatMap((row) =>
						row.answerAsIs === undefined ? [] : [row.answerAsIs],
					);
					const name = read.block.path[read.block.path.length - 1];
					const asOwn =
						answers.every((one) => one.led) &&
						sameKinds(present, operationGuardKinds(ownShape(read)));
					const asUpdate =
						answers.every((one) => !one.led) &&
						sameKinds(present, operationGuardKinds(updateShape(read))) &&
						name !== bareOwnId;
					return asOwn && !(bareOwnId !== undefined && asUpdate);
				})
			: undefined;
	// The own arm of a form whose menu selects several cases: one shared
	// update of every selected case, in the shape no other operation takes
	// with a group present while some row is.
	const sharedCandidate =
		ownCandidate === undefined &&
		!ownTaken &&
		menuType !== undefined &&
		severalCases
			? proposed.find(
					({ read }) =>
						read.shared !== undefined &&
						read.kind === "update" &&
						read.caseType === menuType &&
						read.block.repeat === null &&
						read.retype === undefined &&
						read.retypeExpression === undefined &&
						read.guardTypeExpressions === undefined,
				)
			: undefined;
	// The own arm of a registration whose own case takes no slot of Case
	// Management: CommCare HQ's app holds no open action there, so the form
	// reads as a survey, and its own case is the first block of the form, a
	// create of the menu's case type in the root operations group. The
	// emitter writes that block as it writes a create's, but for the guards:
	// a create always takes its text guard, and the own arm takes the guards
	// `operationGuardKinds` gives it, so the arm is read only where the
	// guards beside the block are the arm's. Where those are a create's too
	// (the arm writes a fixed text column), the arm is read first, and
	// test 4 holds its guard's content to the emitter's.
	const firstBlock = proposed[0]?.read;
	const registrationCandidate =
		!ownTaken &&
		menuType !== undefined &&
		type === "survey" &&
		advancedCaseReading(form) === undefined &&
		firstBlock !== undefined &&
		firstBlock.kind === "create" &&
		firstBlock.caseType === menuType &&
		firstBlock.target.kind === "new" &&
		firstBlock.target.idFrom === undefined &&
		firstBlock.target.authoredId === undefined &&
		firstBlock.ownerCondition === undefined &&
		firstBlock.ownerAfterCreate === undefined &&
		firstBlock.rename === undefined &&
		firstBlock.typeCalculation === undefined &&
		firstBlock.typeChoice === undefined &&
		!hasIndependentGuardType(firstBlock) &&
		// A type change in the block, which the own arm does not hold.
		firstBlock.retype === undefined &&
		firstBlock.retypeExpression === undefined &&
		firstBlock.retypeCondition === undefined &&
		firstBlock.block.repeat === null &&
		firstBlock.segments.join("/") === "operations/block" &&
		firstBlock.name?.answer === undefined &&
		!keptInSubcases(xform, firstBlock.block) &&
		sameKinds(
			guardKindsBeside(xform, firstBlock.block, guards),
			operationGuardKinds(ownShape(firstBlock)),
		) &&
		ownGuardsPrinted(firstBlock)
			? firstBlock
			: undefined;
	// The ids the blocks carry win over the ids Case Management's operations
	// take, which no source names: those are named past them.
	const questionIds = new Set(xform.childrenOf(null).map((field) => field.id));
	const carried = new Set<string>();
	for (const { read } of proposed) {
		const name = carriedName(
			xform,
			read,
			guards,
			read === sharedCandidate?.read,
		);
		if (name !== undefined && !questionIds.has(name)) carried.add(name);
	}
	nameBasicOperationsPast(form, carried);
	nameAdvancedOperationsPast(form, carried);

	// Mint, register and record each proposal.
	// Free among the form's ids: its root questions' and the operations its
	// actions already gave.
	const knownIds = ctx.input.held?.positionedCaseOperationIds.get(form.uuid);
	const basic = basicCaseReading(form);
	const operationIds = new Set(
		[
			...(basic?.operations ?? []),
			...(advancedCaseReading(form)?.operations ?? []),
		].map((operation) => operation.id),
	);
	if (basic?.bareOwnId !== undefined) operationIds.add(basic.bareOwnId);
	const takenIds = new Set([
		...questionIds,
		...operationIds,
		...(knownIds?.values() ?? []),
	]);
	const counts = new Map<string, number>();
	const earlierChanges = new Map<string, TypeEffect[]>();
	for (const { read } of proposed) {
		const shared = read === sharedCandidate?.read;
		const own =
			read === ownCandidate?.read || shared || read === registrationCandidate;
		if (
			own &&
			severalCases &&
			read.links.some(isIndexLookup) &&
			guardBeside(xform, read.block, guards, "type")
		) {
			// Every selected case receives the one shared update. Its
			// calculated links cannot carry a separate type guard.
			reading.failed.push({
				block: read.block,
				place: read.place,
				claim: SAVE_TO_CASE_CLAIMS.outsideShape,
			});
			continue;
		}
		const action: ProposedBlock["action"] = own ? "own" : read.kind;
		const sourceScope =
			authoredCaseGroup(xform, read.block) ?? read.block.repeat;
		const repeatPath = sourceScope === null ? [] : fieldIdsOf(sourceScope);
		const scopeLength =
			read.block.authoredScopeLength ??
			read.block.path.length - read.segments.length;
		const path = read.block.path.slice(scopeLength);
		const key = JSON.stringify([repeatPath, path, action]);
		const n = counts.get(key) ?? 0;
		counts.set(key, n + 1);
		const place = ["save-to-case", repeatPath, path] as const;
		const operationKey = externalKey.caseOperation(
			form.xmlns,
			place,
			action,
			n,
		);
		const uuid = ctx.accounting.identity(
			ctx.identities.claim(operationKey, whereText(read.place)),
			read.place,
			MUG,
		);
		if (uuid === undefined) continue;
		const knownId =
			read.block.authoredScopeLength === undefined
				? undefined
				: knownIds?.get(uuid);
		const wireName = carriedName(xform, read, guards, shared);
		const id =
			knownId !== undefined && !operationIds.has(knownId)
				? knownId
				: wireName !== undefined && !takenIds.has(wireName)
					? wireName
					: ownCaseOperationId(read.caseType, takenIds);
		operationIds.add(id);
		takenIds.add(id);
		// The own arm's rows of an answer as it is lead with its presence.
		const guardedScalars = guardKindsBeside(xform, read.block, guards).includes(
			"text",
		);
		const sourceBinds = bindsUnder(xform, read.block.path);
		const writes = own
			? read.writes.map(({ answerAsIs, condition, ...row }) =>
					answerAsIs === undefined
						? { ...row, ...(condition !== undefined && { condition }) }
						: {
								...row,
								...(answerAsIs.rest !== undefined && {
									condition: answerAsIs.rest,
								}),
							},
				)
			: read.writes.map((write): ProposedRow => {
					if (guardedScalars || !writesFixedTextColumn(write)) return write;
					const calculate = sourceBinds.get(`case/update/${write.property}`)
						?.attribs.calculate;
					if (calculate === undefined) return write;
					return {
						...write,
						nativeScalar: untrimmed(calculate).trimmed ? "trimmed" : "raw",
					};
				});
		if (shared && read.shared !== undefined) {
			reading.proposals.push({
				...sharedOwn(ctx, xform, read, read.shared),
				uuid,
				id,
				action,
			});
			continue;
		}
		// An update beside a bare own arm can read as the own arm itself
		// (updateBesideBareOwnAsOwnArm). The action changes the external key,
		// but the saved checks still belong to this exact block.
		const priorUpdate =
			read === ownCandidate?.read &&
			read.kind === "update" &&
			path.at(-1) === bareOwnId &&
			ctx.input.resolver.knownUuidOf?.(operationKey) === undefined
				? ctx.input.resolver.knownUuidOf?.(
						externalKey.caseOperation(form.xmlns, place, "update", n),
					)
				: undefined;
		const guarded = retainMixedIndexLookups(
			xform,
			read,
			guards,
			ctx.input.held?.guardedIndexLinks.get(priorUpdate ?? uuid),
			earlierChanges,
		);
		reading.proposals.push({ ...guarded, writes, uuid, id, action });
		if (
			read.target.kind === "expression" &&
			read.target.caseType !== undefined &&
			(read.retype !== undefined ||
				read.retypeExpression !== undefined ||
				read.lastGuard !== undefined)
		) {
			const changes = earlierChanges.get(read.target.caseType) ?? [];
			// A check that depends on this type change inherits its operation
			// condition (caseTargetOrder). Check that branch here and leave
			// any separate condition on the type leaf intact. The final
			// comparison still requires the inherited condition on the wire.
			const { condition: _inherited, ...applied } = read;
			changes.push(applied);
			earlierChanges.set(read.target.caseType, changes);
		}
		if (read.block.authoredScopeLength !== undefined) {
			const node = xform.nodes.get(read.block.path.join("/"));
			if (node !== undefined) xform.attachCaseChange(node, uuid);
		}
	}
	// A guard is held only with its final proposal. Identifying a shared
	// update can refuse the block after its individual links have been read.
	const acceptedBlocks = new Set(reading.proposals.map((one) => one.block));
	const failedBlocks = new Map(reading.failed.map((one) => [one.block, one]));
	for (const guard of guards) {
		const block = guardOwners.get(guard);
		const owner = block === undefined ? undefined : failedBlocks.get(block);
		// A sibling refused whole by the form stage need not be in the
		// proposal list. Its guard belongs to the same finding.
		const refusedOwner =
			owner === undefined ? refusedGuardOwner(xform, guard) : undefined;
		// A malformed region can include its guard. A particular role or
		// type on the owner, however, is not the guard's role or type.
		if (owner !== undefined)
			reading.failed.push({
				...owner,
				block: guard,
				...(owner.at === undefined &&
					owner.claim.key?.startsWith("vellum-markup:") && {
						at: { element: owner.block.element },
					}),
			});
		else if (refusedOwner !== undefined)
			reading.failed.push({
				block: guard,
				place: refusedOwner.place,
				claim: refusedOwner.claim,
				...(refusedOwner.detail === undefined
					? {}
					: { detail: refusedOwner.detail }),
				...(refusedOwner.at === undefined ? {} : { at: refusedOwner.at }),
			});
		else if (
			!scopeOk(xform, guard) ||
			block === undefined ||
			!acceptedBlocks.has(block)
		)
			reading.failed.push({
				block: guard,
				place: placeOf(guard),
				claim: SAVE_TO_CASE_CLAIMS.outsideShape,
			});
	}

	// The own close in a block of its own: a close-only block of the own case
	// in a condition group, its condition the group's, under the root
	// operations container, or, in a form whose menu selects several cases,
	// in each selected case's row (`OWN_CLOSE_SHAPES`). A close-only block
	// whose `case/close` carries the condition cannot use this own arm: an
	// omitted close still submits its case block and modifies its timestamp.
	// A block whose
	// `update` holds a row is a close operation's, never the own close's: the
	// emitter writes the own close's block with no `update`, and a close
	// operation's with its idempotent `case_type` row (`xform/caseOps.ts`),
	// which the gate then judges beside the form's own change
	// (`index.ts::settleCaseChanges`). An empty `update` is neither: Core and
	// HQ's server act on no row of it beside the close, HQ's form builder drops
	// it on its next save, and no block Nova writes holds one, so the block is
	// outside Nova's shape and nothing else.
	if (type === "followup" || type === "close" || type === "registration") {
		const shapes = severalCases
			? OWN_CLOSE_SHAPES.severalCases
			: OWN_CLOSE_SHAPES.oneCase;
		const holdsUpdateRow = (block: ReadSaveToCaseBlock) =>
			children(block.element).some(
				(one) =>
					localName(one) === "case" &&
					children(one).some(
						(child) =>
							localName(child) === "update" && children(child).length > 0,
					),
			);
		const ownClose = reading.proposals.find(
			(one) =>
				one.action === "close" &&
				one.caseType === menuType &&
				one.target.kind === "session" &&
				one.block.repeat === null &&
				one.writes.length === 0 &&
				one.modifiedAt === undefined &&
				one.modifiedBy === undefined &&
				!one.blankModifier &&
				!one.emptyIndex &&
				!holdsUpdateRow(one.block) &&
				shapes.has(one.segments.join("/")) &&
				!reading.proposals.some(
					(other) => other.action === "own" && other.closes,
				),
		);
		if (ownClose !== undefined) {
			reading.proposals.splice(reading.proposals.indexOf(ownClose), 1);
			const scopeLength = ownClose.block.path.length - ownClose.segments.length;
			reading.ownClose = {
				path: ownClose.block.path.slice(scopeLength) as unknown as readonly [
					string,
					...string[],
				],
				...(ownClose.condition !== undefined && {
					condition: ownClose.condition,
				}),
				block: ownClose.block,
				segments: ownClose.segments,
				place: ownClose.place,
			};
		}
	}
	// Basic and Advanced readers have already claimed the questions whose
	// native actions stamp Required. A standalone block reading the same
	// trimmed value as an external-ID write does not own the question's bind.
	dropCreateNameRequired(
		ctx,
		form,
		reading.proposals.flatMap((one) => {
			// In a multi-record form the synthesized child action names the
			// question even where its write runs in the selected-case row.
			if (isBuiltFromBasicChild(form, one))
				return one.name?.answer === undefined ? [] : [one.name.answer];
			// A registration's own arm in a block reads its name question as it
			// is, and the question carries its check (`ownGuardsPrinted`).
			if (one.action === "own" && one.name !== undefined) {
				const named = one.name.answer ?? one.name.readsField;
				return named === undefined ? [] : [named];
			}
			return [];
		}),
	);
	for (const failed of reading.failed) refuseBlock(xform, failed);
	claimAccepted(ctx, xform, reading, form);
	registerTexts(ctx, form, reading);
	READINGS.set(form, reading);
}

/** A selected-row block can share a name answer with the basic child action
 * the app already holds. A standalone create reading the same kind of
 * answer owns neither that action nor the question's Required rule. */
function isBuiltFromBasicChild(
	form: DraftForm,
	block: Pick<
		ProposedBlock,
		"block" | "caseType" | "links" | "name" | "segments"
	>,
): boolean {
	if (
		block.name?.answer === undefined ||
		!block.segments.includes("selected-case")
	)
		return false;
	const [link] = block.links;
	if (
		block.links.length !== 1 ||
		link?.relationship !== "child" ||
		link.target?.kind !== "session"
	)
		return false;
	const actions = form.json.peek("actions");
	if (!isJsonObject(actions) || !Array.isArray(actions.subcases)) return false;
	const xform = form.xform;
	if (xform === null) return false;
	const fromName = generatedSiblingOf(xform, block.name.text, [
		...block.block.path,
		"case",
		"create",
		"case_name",
	]);
	return actions.subcases.some((action, index) => {
		if (
			!isJsonObject(action) ||
			action.case_type !== block.caseType ||
			(action.reference_id || "parent") !== link.identifier ||
			!isAllocatedName(
				block.block.path.at(-1) ?? "",
				`nova_subcase_${index}`,
			) ||
			!isJsonObject(action.name_update)
		)
			return false;
		const question = action.name_update.question_path;
		const path =
			typeof question === "string"
				? conditionQuestionPath(form, question)
				: undefined;
		const answer = block.name?.answer;
		return (
			path !== undefined &&
			((answer !== undefined && path === fieldIdsOf(answer).join("/")) ||
				path === fromName?.node.path.join("/"))
		);
	});
}

/**
 * The id a block carries for its operation: the one its guard is named after
 * where a published placement or the child's place names the block, else the
 * block's own name where it passes the identifier grammar; none for a block
 * the emitter names by its purpose (a child's block read from HQ's child case
 * action, which names its case's name from a trimmed question, and the shared
 * update of a several-case form), whose id is its case type's.
 */
function carriedName(
	xform: ReadXForm,
	read: NonNullable<BlockRead["proposal"]>,
	guards: readonly ReadSaveToCaseBlock[],
	shared: boolean,
): string | undefined {
	const named = keptName(xform, read.block, guards);
	if (named !== undefined) return named;
	const blockName = read.block.path[read.block.path.length - 1] as string;
	return read.name?.answer === undefined &&
		!shared &&
		!keptInSubcases(xform, read.block) &&
		isCaseOperationIdentifier(blockName)
		? blockName
		: undefined;
}

/** A field's ids from the form's root. */
function fieldIdsOf(field: DraftField): string[] {
	const ids: string[] = [];
	for (let at: DraftField | null = field; at !== null; at = at.dataParent)
		ids.unshift(at.id);
	return ids;
}

type FailedBlock = FormBlocks["failed"][number];

/** One finding at the block's place, covering the block, its binds and its
 *  setvalues; nothing for a block the data tree refused, whose refusal the form
 *  stage made over all three. */
function refuseBlock(xform: ReadXForm, failed: FailedBlock): void {
	const { block, place, claim, detail, at } = failed;
	if (block.refusal !== undefined) return;
	// The refusal's record stands where its class is, where that is not the block's own node; a
	// guard of a refused block takes its block's.
	if (at === undefined)
		xform.cursor.refuseSubtree(block.element, claim, place, detail);
	else xform.cursor.refuseSubtreeAt(block.element, at, claim, place, detail);
	for (const [key, bind] of bindsUnder(xform, block.path)) {
		if (key.includes("@")) reachElement(xform, bind, failed);
		else
			for (const attribute of Object.keys(bind.attribs))
				if (
					[
						"calculate",
						"relevant",
						"type",
						"constraint",
						"required",
						"readonly",
					].includes(attribute)
				)
					reachNode(xform, { element: bind, attribute }, failed);
	}
	if (
		claim === SAVE_TO_CASE_CLAIMS.linkUnicodeName &&
		typeof detail?.name === "string"
	)
		for (const bind of sourceIndexBinds(xform, block, detail.name))
			reachElement(xform, bind, failed);
	for (const bind of laterBindsUnder(xform, block.path))
		reachElement(xform, bind, failed);
	for (const setvalue of setvaluesUnder(xform, block.path))
		reachElement(xform, setvalue, failed);
}

/** A node a refused block reaches outside its own element (a bind, a setvalue, a wrapper the
 *  block stands in): part of the block's refusal, with no finding of its own, and recorded under
 *  the refusal's entry only at each key the lane names the node by (`regionKey`, a bind's other
 *  attributes by their own name, a bind's `type` also by the type Core reads, `bindType`) where
 *  that entry names it, so no record names a key another node holds. */
function reachNode(
	xform: ReadXForm,
	node: XmlNode,
	{ claim, at }: FailedBlock,
): void {
	xform.cursor.partOf(node, claim);
	// A bind finding stands on the offending attribute. The rest of the
	// region is covered by that refusal, but the clock's type and a guard's
	// calculation say nothing about a property type or the create's ID.
	// Other leaves with the same unsupported setting still count.
	if (at !== undefined && claim.key?.startsWith("xform:model/bind@")) {
		if (node.element === at.element) {
			const type = bindType(node);
			if (type !== undefined) xform.cursor.within(node, claim, [type]);
			return;
		}
		if (
			claim.key !== `xform:model/bind@${node.attribute}` ||
			droppedBindSetting(xform, node) !== claim
		)
			return;
	}
	const region = regionKey(xform, node);
	const key =
		region === undefined &&
		node.attribute !== undefined &&
		localName(node.element) === "bind" &&
		!inInstanceContent(node.element)
			? `xform:model/bind@${qualifiedAttribute(node.attribute, xform.parsed.scope(node.element))}`
			: region;
	if (key !== undefined && key !== null)
		xform.cursor.within(node, claim, [key]);
	const type = bindType(node);
	if (type !== undefined) xform.cursor.within(node, claim, [type]);
}

/** `reachNode` of an element and each attribute it holds. */
function reachElement(
	xform: ReadXForm,
	element: Element,
	failed: FailedBlock,
): void {
	reachNode(xform, { element }, failed);
	for (const attribute of Object.keys(element.attribs))
		if (!attribute.startsWith("xmlns:"))
			reachNode(xform, { element, attribute }, failed);
}

/** Claims every accepted block, the binds and setvalues under it, and each
 *  wrapper it stands under, leaving each attribute a text is registered
 *  from to the expression stage, and registering each other text the region
 *  holds (the emitter's own: a block's case id, its clock, a generated row's
 *  value) for the uses its syntax makes (`PendingExpression.usesOnly`). */
function claimAccepted(
	ctx: ReadContext,
	xform: ReadXForm,
	reading: FormBlocks,
	form: DraftForm,
): void {
	const registeredAttributes = new Map<Element, Set<string>>();
	const note = (site: ClaimSite | undefined) => {
		if (
			site === undefined ||
			!("element" in site) ||
			site.attribute === undefined
		)
			return;
		const set = registeredAttributes.get(site.element) ?? new Set<string>();
		set.add(site.attribute);
		registeredAttributes.set(site.element, set);
	};
	for (const one of reading.proposals) {
		if (one.name?.answer === undefined) note(one.name?.site);
		if (one.owner?.kind === "text") note(one.owner.site);
		if (one.ownerAfterCreate?.owner.kind === "text")
			note(one.ownerAfterCreate.owner.site);
		note(one.ownerAfterCreate?.condition?.site);
		if (one.rename?.answer === undefined) note(one.rename?.site);
		note(one.renameCondition?.site);
		note(one.condition?.site);
		note(one.closeCondition?.site);
		note(one.modifiedAt?.site);
		note(one.modifiedBy?.site);
		note(one.ownerCondition?.site);
		note(one.typeChoice?.site);
		note(one.typeExpression?.site);
		note(one.retypeExpression?.site);
		for (const formula of one.guardTypeExpressions ?? []) note(formula.site);
		note(one.retypeCondition?.site);
		if (one.target.kind === "expression") note(one.target.site);
		if (one.target.kind === "new") note(one.target.authoredId?.site);
		for (const write of one.writes) {
			if (write.value.kind === "text") note(write.value.site);
			note(write.condition?.site);
		}
		for (const link of one.links)
			if (link.target?.kind === "expression") note(link.target.site);
	}
	if (reading.ownClose?.condition !== undefined)
		note(reading.ownClose.condition.site);
	const wrappers = new Set<DataNode>();
	const controls = regionControls(xform);
	// The emitter's texts are read in the form's logic: under its first operation, or the own
	// close's condition where the form's only block is that close.
	const first = reading.proposals[0]?.uuid;
	const usesRef: SlotContextRef | undefined =
		first !== undefined
			? caseSlot(form.uuid, "case_operation_condition", first)
			: reading.ownClose !== undefined
				? ({
						entity: "form",
						uuid: form.uuid,
						slot: "form_close_condition",
					} as SlotContextRef)
				: undefined;
	// What was registered before this settle: a use it registers below does not count.
	const registeredBefore = ctx.pending.list().length;
	const registeredAt = (element: Element, attribute: string) => {
		if (registeredAttributes.get(element)?.has(attribute) === true) return true;
		const index = ctx.pending.firstAt(element, attribute);
		return index !== undefined && index < registeredBefore;
	};
	const registerUses = (element: Element) => {
		if (usesRef === undefined) return;
		for (const attribute of ["calculate", "relevant", "value"]) {
			const text = element.attribs[attribute];
			if (text === undefined || registeredAt(element, attribute)) continue;
			ctx.pending.register(
				{
					ref: usesRef,
					text,
					mode: { target: "xform", constraint: false },
					place: form.place,
					key: `${regionKey(xform, { element }) ?? "xform:model/bind"}@${attribute}`,
					usesOnly: true,
				},
				{ element, attribute },
			);
		}
	};
	/** A bind on an attribute, or a leaf of the region: claimed whole at its element, each
	 *  attribute recorded where it sits. Test 4 holds each to the emitter's whole
	 *  (`saveToCaseCompare.ts`, `sameBind` and `sameElementWhole`). */
	const claimWhole = (
		element: Element,
		claims: ReadonlyMap<RegionKey, Claim<"derived">>,
		fallback: Claim<"derived">,
	) => {
		const key = regionKey(xform, { element });
		const claim =
			(key === undefined || key === null ? undefined : claims.get(key)) ??
			fallback;
		xform.cursor.derivedSubtree(element, claim);
		recordWithin(xform, element, claim, controls);
		registerUses(element);
	};
	/** A setvalue: its element and the three attributes Nova writes on one, each claimed where it
	 *  sits, so any other attribute (a `bind`, which Core reads in place of `ref`) is left for the
	 *  close to report. */
	const claimSetvalue = (
		element: Element,
		claims: ReadonlyMap<RegionKey, Claim<"derived">>,
		fallback: Claim<"derived">,
	) => {
		claimRegionNode(xform, { element }, claims, fallback);
		const held = registeredAttributes.get(element);
		for (const attribute of ["event", "ref", "value"])
			if (Object.hasOwn(element.attribs, attribute) && !held?.has(attribute))
				claimRegionNode(xform, { element, attribute }, claims, fallback);
		if (element.attribs.event === "jr-insert")
			xform.cursor.within(
				{ element, attribute: "event" },
				SAVE_TO_CASE_CLAIMS.rows,
				["jr-event:jr-insert"],
			);
		registerUses(element);
	};
	const claimBinds = (
		prefix: readonly string[],
		binds: ReadonlyMap<RegionKey, Claim<"derived">>,
		fallback: Claim<"derived">,
	) => {
		for (const [key, bind] of bindsUnder(xform, prefix)) {
			if (key.includes("@")) {
				claimWhole(bind, binds, fallback);
				continue;
			}
			const skip = registeredAttributes.get(bind);
			for (const attribute of ["calculate", "relevant"])
				if (
					bind.attribs[attribute] !== undefined &&
					skip?.has(attribute) !== true
				)
					claimRegionNode(xform, { element: bind, attribute }, binds, fallback);
			registerUses(bind);
		}
		for (const setvalue of setvaluesUnder(xform, prefix))
			claimSetvalue(setvalue, binds, fallback);
	};
	const blocks: {
		block: ReadSaveToCaseBlock;
		claim: ReadonlyMap<RegionKey, Claim<"take">>;
		binds: ReadonlyMap<RegionKey, Claim<"derived">>;
		bindFallback: Claim<"derived">;
		links?: readonly ProposedLink[];
		target?: ProposedTarget;
	}[] = [
		...reading.proposals.map((one) => ({
			block: one.block,
			links: one.links,
			target: one.target,
			// A block is claimed under the entry its own class names: an update
			// of the worker's record in a repeat inside another under that one's,
			// another in a repeat under the repeat's, one writing a property whose
			// name holds a hyphen under that one's, any other under its action's.
			claim:
				one.block.repeat !== null
					? one.target.kind === "worker-record" && repeatsAround(one.block) > 1
						? REGION.nestedWorker
						: REGION.inRepeat
					: one.writes.some((row) => row.property.includes("-"))
						? REGION.hyphenated
						: one.action === "create" || one.action === "own"
							? REGION.create
							: REGION.update,
			binds: one.action === "create" ? REGION.createBind : REGION.updateBind,
			bindFallback:
				one.action === "create"
					? SAVE_TO_CASE_CLAIMS.createBind
					: SAVE_TO_CASE_CLAIMS.updateBind,
		})),
	];
	const guardBlocks = xform.saveToCaseBlocks.filter(
		(block) =>
			!reading.failed.some((one) => one.block === block) &&
			!reading.proposals.some((one) => one.block === block),
	);
	for (const block of guardBlocks)
		blocks.push({
			block,
			claim: REGION.update,
			binds: REGION.updateBind,
			bindFallback: SAVE_TO_CASE_CLAIMS.updateBind,
		});
	for (const { block, claim, binds, bindFallback, links, target } of blocks) {
		// The block's data node, recorded at its own depth, and each node it holds where the
		// lane reads it (`recordWithin`).
		const own = claim.get(
			block.element.parent === xform.parsed.dataRoot ? TOP : NESTED,
		) as Claim<"take">;
		void xform.cursor.takeSubtree(block.element, own).value;
		recordWithin(
			xform,
			block.element,
			own,
			controls,
			savedReservedRows(xform, block.element, target),
		);
		// Each link and unlink, whatever its target, at its `index/<name>`.
		for (const link of links ?? []) {
			const at = linkElement(block.element, link.identifier);
			if (at !== undefined)
				xform.cursor.derived(
					{ element: at },
					REGION.link.get(NESTED) as Claim<"derived">,
				);
		}
		claimBinds(block.path, binds, bindFallback);
		for (const wrapper of block.wrappers) wrappers.add(wrapper);
	}
	// The wrappers, the nodes of the region that stand beside the blocks (a
	// keyed create's count, a clock read, a selected-cases query node), and
	// the controls that name them.
	for (const node of xform.caseRegion) {
		if (node.role === "SaveToCase" || isInsideBlock(node)) continue;
		const role = xform.roles.get(node);
		const container = role?.kind === "case-region" ? role.container : undefined;
		// A wrapper no read block stands in (an operations, children's or
		// condition group, a keyed create's one-row repeat, the selected cases'
		// repeat and its row) is part of the finding of the first block that
		// does, as that block's guards are: the reading holds none of what it
		// wraps, so the source's one cause is one finding. A repeat's iteration
		// (the binds and setvalues on its attributes and its row's) stands under
		// that finding with it.
		const failedIn =
			wrappers.has(node) || container === undefined
				? undefined
				: reading.failed.find((one) => one.block.wrappers.includes(node));
		if (failedIn !== undefined) {
			const { claim } = failedIn;
			if (container === "selected-cases" || container === "selected-case") {
				for (const [key, attributeBind] of bindsUnder(xform, node.path))
					if (key.startsWith("@") && !key.includes("/"))
						reachElement(xform, attributeBind, failedIn);
				for (const one of iterationSetvalues(xform, node))
					reachElement(xform, one.element, failedIn);
			}
			if (claim === X.questionIdGrammar && failedIn.at !== undefined)
				xform.cursor.partOf({ element: node.element }, claim);
			else reachNode(xform, { element: node.element }, failedIn);
			for (const attribute of Object.keys(node.element.attribs))
				if (!attribute.startsWith("xmlns"))
					reachNode(xform, { element: node.element, attribute }, failedIn);
			const bind = xform.binds.get(node);
			if (bind?.logic.relevant !== undefined)
				reachNode(
					xform,
					{ element: bind.element, attribute: "relevant" },
					failedIn,
				);
			continue;
		}
		if (wrappers.has(node)) {
			const [claims, fallback] =
				container === "condition"
					? [REGION.conditionGroup, SAVE_TO_CASE_CLAIMS.conditionGroup]
					: [REGION.rows, SAVE_TO_CASE_CLAIMS.rows];
			claimRegionNode(xform, { element: node.element }, claims, fallback);
			const question = regionQuestion(node.element, controls);
			const questionClaim =
				question === undefined ? undefined : claims.get(question);
			if (question !== undefined && questionClaim !== undefined)
				xform.cursor.within({ element: node.element }, questionClaim, [
					question,
				]);
			for (const attribute of Object.keys(node.element.attribs))
				if (!attribute.startsWith("xmlns"))
					claimRegionNode(
						xform,
						{ element: node.element, attribute },
						claims,
						fallback,
					);
			// A condition the expression stage reads is its to claim.
			const bind = xform.binds.get(node);
			if (
				bind?.logic.relevant !== undefined &&
				registeredAttributes.get(bind.element)?.has("relevant") !== true
			)
				claimRegionNode(
					xform,
					{ element: bind.element, attribute: "relevant" },
					claims,
					fallback,
				);
			if (bind !== undefined) registerUses(bind.element);
			// A selected-cases repeat's own iteration: the binds and setvalues
			// on its attributes and its row's (`@current_index`, `@ids`,
			// `@count`, `item/@index`, `item/@id`), which test 4 holds to the
			// emitter's with the wrapper.
			if (container === "selected-cases" || container === "selected-case") {
				for (const [key, attributeBind] of bindsUnder(xform, node.path))
					if (key.startsWith("@") && !key.includes("/"))
						claimWhole(attributeBind, REGION.rows, fallback);
				for (const one of iterationSetvalues(xform, node))
					claimSetvalue(one.element, REGION.rows, fallback);
			}
			continue;
		}
		if (node.children.length > 0) continue;
		const parentWrapper = node.parent !== null && wrappers.has(node.parent);
		const inRegion =
			parentWrapper ||
			(node.parent !== null && xform.caseRegion.includes(node.parent));
		if (!inRegion) continue;
		claimWhole(node.element, REGION.rows, SAVE_TO_CASE_CLAIMS.rows);
		const bind = xform.binds.get(node);
		if (bind !== undefined)
			for (const attribute of ["calculate", "relevant", "type"])
				if (bind.element.attribs[attribute] !== undefined)
					claimRegionNode(
						xform,
						{ element: bind.element, attribute },
						REGION.rows,
						SAVE_TO_CASE_CLAIMS.rows,
					);
		if (bind !== undefined) registerUses(bind.element);
		for (const setvalue of setvaluesUnder(xform, node.path))
			claimSetvalue(setvalue, REGION.rows, SAVE_TO_CASE_CLAIMS.rows);
	}
	claimControls(ctx, xform);
}

/** Each data node of the case region a body group or repeat names, with the control's kind:
 *  what HQ's question reader types the node by. */
function regionControls(
	xform: ReadXForm,
): ReadonlyMap<Element, "group" | "repeat"> {
	const root = xform.parsed.dataRoot.name;
	const byPath = new Map(
		xform.caseRegion.map((node) => [node.path.join("/"), node.element]),
	);
	const found = new Map<Element, "group" | "repeat">();
	const walk = (element: Element) => {
		for (const child of children(element)) {
			const local = localName(child);
			const binding = coreControlPath(child, local);
			const ref = binding?.attribute === "bind" ? undefined : binding?.text;
			if ((local === "group" || local === "repeat") && ref !== undefined) {
				const steps = pathSteps(ref);
				const node =
					steps !== undefined && steps[0] === "/" && steps[1] === root
						? byPath.get(steps.slice(2).join("/"))
						: undefined;
				if (node !== undefined) found.set(node, local);
			}
			walk(child);
		}
	};
	walk(xform.parsed.body);
	return found;
}

/** A block's `case/index/<identifier>` element. */
function linkElement(block: Element, identifier: string): Element | undefined {
	const step = (from: Element | undefined, name: string) =>
		from === undefined
			? undefined
			: children(from).find((child) => localName(child) === name);
	return step(step(step(block, "case"), "index"), identifier);
}

/** The setvalues on an attribute of `node` itself: a repeat's iteration. */
function iterationSetvalues(
	xform: ReadXForm,
	node: DataNode,
): ReadXForm["setvalues"] {
	return xform.setvalues.filter(
		(one) =>
			one.target !== undefined &&
			one.target.length === node.path.length + 1 &&
			node.path.every((step, i) => one.target?.[i] === step) &&
			(one.target[node.path.length] as string).startsWith("@"),
	);
}

function isInsideBlock(node: DataNode): boolean {
	for (let at = node.parent; at !== null; at = at.parent)
		if (at.role === "SaveToCase") return true;
	return false;
}

/** The body controls that name a node of the case region: each group or
 *  repeat with no label, and a `<group>` with no `ref` whose one control
 *  is such a repeat. A `vellum:` shadow on one (the `vellum:ref` and
 *  `vellum:nodeset` HQ's form builder writes on every control it saves, a
 *  count-bound repeat's `vellum:jr__count`) is the shadow reader's, which
 *  holds it to its real attribute (`xform/shadow.ts::judgeShadows`). */
function claimControls(ctx: ReadContext, xform: ReadXForm): void {
	void ctx;
	const root = xform.parsed.dataRoot.name;
	const region = new Set(xform.caseRegion.map((node) => node.path.join("/")));
	const claimed = new Set<Element>();
	const claimControl = (element: Element) => {
		claimRegionNode(xform, { element }, REGION.rows, SAVE_TO_CASE_CLAIMS.rows);
		const kind = localName(element) === "group" ? "group" : "repeat";
		xform.cursor.within({ element }, SAVE_TO_CASE_CLAIMS.rows, [
			`jr-control:${kind}`,
		]);
		const parent = element.parent;
		if (
			parent !== null &&
			isTag(parent) &&
			claimed.has(parent) &&
			localName(parent) === "repeat"
		)
			xform.cursor.within(
				{ element, attribute: "xmlns" },
				SAVE_TO_CASE_CLAIMS.rows,
				["xform:repeat/*@xmlns"],
			);
	};
	const walk = (element: Element) => {
		for (const child of children(element)) {
			const local = localName(child);
			const binding = coreControlPath(child, local);
			const ref = binding?.attribute === "bind" ? undefined : binding?.text;
			if ((local === "group" || local === "repeat") && ref !== undefined) {
				const steps = pathSteps(ref);
				const path =
					steps !== undefined && steps[0] === "/" && steps[1] === root
						? steps.slice(2)
						: undefined;
				if (path !== undefined && region.has(path.join("/"))) {
					claimControl(child);
					const scope = xform.parsed.scope(child);
					for (const attribute of Object.keys(child.attribs))
						if (attributeNamespace(attribute, scope) !== VELLUM_NS)
							claimRegionNode(
								xform,
								{ element: child, attribute },
								REGION.rows,
								SAVE_TO_CASE_CLAIMS.rows,
							);
					claimed.add(child);
				}
			}
			walk(child);
			if (
				local === "group" &&
				ref === undefined &&
				children(child).length === 1 &&
				claimed.has(children(child)[0] as Element)
			)
				claimControl(child);
		}
	};
	walk(xform.parsed.body);
}

/** The ref of one registration: the operation's slot and member. */
function caseSlot(
	formUuid: Uuid,
	slot:
		| "case_operation_name"
		| "case_operation_owner"
		| "case_operation_modified_at"
		| "case_operation_modified_by"
		| "case_operation_type_condition"
		| "case_operation_type_expression"
		| "case_operation_retype_expression"
		| "case_operation_retype_condition"
		| "case_operation_rename_condition"
		| "case_operation_owner_condition"
		| "case_operation_later_owner"
		| "case_operation_later_owner_condition"
		| "case_operation_rename"
		| "case_operation_condition"
		| "case_operation_close_condition"
		| "case_operation_target_expression",
	operationUuid: Uuid,
): SlotContextRef {
	return {
		entity: "form",
		uuid: formUuid,
		slot,
		member: { operationUuid },
	} as SlotContextRef;
}

/** Registers every text a proposal holds, each once, in the mode the form's source is read in. */
function registerTexts(
	ctx: ReadContext,
	form: DraftForm,
	reading: FormBlocks,
): void {
	const mode = { target: "xform", constraint: false } as const;
	const register = (
		key: string,
		ref: SlotContextRef,
		text: string,
		site: ClaimSite,
		place: HqPlace,
		surfaceKey: string,
	) => {
		const index = ctx.pending.register(
			{ ref, text, mode, place, key: surfaceKey },
			site,
		);
		reading.registrations.set(key, { index });
	};
	const CALC = "xform:model/bind@calculate";
	const RELEVANT = "xform:model/bind@relevant";
	for (const one of reading.proposals) {
		const op = one.uuid;
		if (one.name !== undefined && one.name.answer === undefined)
			register(
				`${op} name`,
				caseSlot(form.uuid, "case_operation_name", op),
				one.name.text,
				one.name.site,
				one.place,
				CALC,
			);
		if (one.rename !== undefined && one.rename.answer === undefined)
			register(
				`${op} rename`,
				caseSlot(
					form.uuid,
					one.action === "own"
						? "case_operation_name"
						: "case_operation_rename",
					op,
				),
				one.rename.text,
				one.rename.site,
				one.place,
				CALC,
			);
		if (one.owner?.kind === "text")
			register(
				`${op} owner`,
				caseSlot(form.uuid, "case_operation_owner", op),
				one.owner.text,
				one.owner.site,
				one.place,
				CALC,
			);
		if (one.typeExpression !== undefined)
			register(
				`${op} type expression`,
				caseSlot(form.uuid, "case_operation_type_expression", op),
				one.typeExpression.text,
				one.typeExpression.site,
				one.place,
				CALC,
			);
		if (one.retypeExpression !== undefined)
			register(
				`${op} retype expression`,
				caseSlot(form.uuid, "case_operation_retype_expression", op),
				one.retypeExpression.text,
				one.retypeExpression.site,
				one.place,
				CALC,
			);
		for (const { guard, text, site } of one.guardTypeExpressions ?? [])
			register(
				`${op} guard ${guard}`,
				{
					entity: "form",
					uuid: form.uuid,
					slot: "case_operation_guard_type_expression",
					member: { operationUuid: op, guard },
				},
				text,
				site,
				one.place,
				CALC,
			);
		if (one.retypeCondition !== undefined)
			register(
				`${op} retype condition`,
				caseSlot(form.uuid, "case_operation_retype_condition", op),
				one.retypeCondition.text,
				one.retypeCondition.site,
				one.place,
				RELEVANT,
			);
		if (one.action !== "own" && one.renameCondition !== undefined)
			register(
				`${op} rename condition`,
				caseSlot(form.uuid, "case_operation_rename_condition", op),
				one.renameCondition.text,
				one.renameCondition.site,
				one.place,
				RELEVANT,
			);
		if (one.typeChoice !== undefined)
			register(
				`${op} type condition`,
				caseSlot(form.uuid, "case_operation_type_condition", op),
				one.typeChoice.text,
				one.typeChoice.site,
				one.place,
				CALC,
			);
		if (one.ownerCondition !== undefined)
			register(
				`${op} owner condition`,
				caseSlot(form.uuid, "case_operation_owner_condition", op),
				one.ownerCondition.text,
				one.ownerCondition.site,
				one.place,
				RELEVANT,
			);
		if (one.ownerAfterCreate !== undefined) {
			const { owner, condition } = one.ownerAfterCreate;
			if (owner.kind === "text")
				register(
					`${op} owner after creation`,
					caseSlot(form.uuid, "case_operation_later_owner", op),
					owner.text,
					owner.site,
					one.place,
					CALC,
				);
			if (condition !== undefined)
				register(
					`${op} condition to change the owner after creation`,
					caseSlot(form.uuid, "case_operation_later_owner_condition", op),
					condition.text,
					condition.site,
					one.place,
					RELEVANT,
				);
		}
		// A registration's own case opens under the form's open condition.
		if (one.condition !== undefined)
			register(
				`${op} condition`,
				one.action === "own"
					? ({
							entity: "form",
							uuid: form.uuid,
							slot: "form_open_condition",
						} as SlotContextRef)
					: caseSlot(form.uuid, "case_operation_condition", op),
				one.condition.text,
				one.condition.site,
				one.place,
				RELEVANT,
			);
		if (one.target.kind === "expression")
			register(
				`${op} target`,
				caseSlot(form.uuid, "case_operation_target_expression", op),
				one.target.text,
				one.target.site,
				one.place,
				CALC,
			);
		if (one.target.kind === "new" && one.target.authoredId !== undefined) {
			const { text, site } = one.target.authoredId;
			register(
				`${op} target`,
				caseSlot(form.uuid, "case_operation_target_expression", op),
				text,
				site,
				one.place,
				"attribute" in site && site.attribute === "value"
					? "xform:setvalue@value"
					: CALC,
			);
		}
		for (const [slot, value] of [
			["case_operation_modified_at", one.modifiedAt],
			["case_operation_modified_by", one.modifiedBy],
		] as const) {
			if (value !== undefined)
				register(
					`${op} ${slot}`,
					caseSlot(form.uuid, slot, op),
					value.text,
					value.site,
					one.place,
					CALC,
				);
		}
		if (one.closeCondition !== undefined)
			register(
				`${op} close`,
				one.action === "own"
					? ({
							entity: "form",
							uuid: form.uuid,
							slot: "form_close_condition",
						} as SlotContextRef)
					: caseSlot(form.uuid, "case_operation_close_condition", op),
				one.closeCondition.text,
				one.closeCondition.site,
				one.place,
				RELEVANT,
			);
		for (const write of one.writes) {
			const member = { operationUuid: op, property: write.property };
			if (write.value.kind === "text")
				register(
					`${op} write ${write.property}`,
					{
						entity: "form",
						uuid: form.uuid,
						slot: "case_operation_write_value",
						member,
					} as SlotContextRef,
					write.value.text,
					write.value.site,
					one.place,
					CALC,
				);
			if (write.condition !== undefined)
				register(
					`${op} when ${write.property}`,
					{
						entity: "form",
						uuid: form.uuid,
						slot: "case_operation_write_condition",
						member,
					} as SlotContextRef,
					write.condition.text,
					write.condition.site,
					one.place,
					RELEVANT,
				);
		}
		for (const link of one.links)
			if (link.target?.kind === "expression")
				register(
					`${op} link ${link.identifier}`,
					{
						entity: "form",
						uuid: form.uuid,
						slot: "case_operation_link_target_expression",
						member: { operationUuid: op, identifier: link.identifier },
					} as SlotContextRef,
					link.target.text,
					link.target.site,
					one.place,
					CALC,
				);
	}
	const ownClose = reading.ownClose?.condition;
	if (ownClose !== undefined) {
		const index = ctx.pending.register(
			{
				ref: {
					entity: "form",
					uuid: form.uuid,
					slot: "form_close_condition",
				} as SlotContextRef,
				text: ownClose.text,
				mode,
				place: form.place,
				key: RELEVANT,
			},
			ownClose.site,
		);
		reading.registrations.set("own-close", { index });
	}
}

/** Holds `case_references_data.save` to the form builder's computation over
 *  the read source. A form whose block is outside Nova's shape has that
 *  finding alone: its `save` is covered by it. */
function judgeSaveReferences(
	ctx: ReadContext,
	form: DraftForm,
	failed: FormBlocks["failed"],
): void {
	const cursor = caseReferencesOf(form);
	const xform = form.xform;
	if (cursor === undefined || xform === null) return;
	const stored = cursor.peek("save");
	if (
		stored === undefined ||
		(isJsonObject(stored) &&
			Object.keys(stored).length === 0 &&
			xform.saveToCaseBlocks.length === 0)
	)
		return;
	const computed = caseSaveReferencesOf(
		xform.parsed.model,
		xform.parsed.dataRoot,
	);
	if (sameJson(stored, computed)) {
		void cursor.take("save", SAVE_TO_CASE_CLAIMS.saveEqual, (value) => value)
			.value;
		return;
	}
	const blockFinding = ctx.accounting
		.findings()
		.find((finding) =>
			failed.some(
				(one) =>
					finding.code === one.claim.entry &&
					whereText(one.place) === whereText(finding.place),
			),
		);
	if (blockFinding !== undefined)
		ctx.accounting.cover({ json: cursor, key: "save" }, blockFinding);
	else cursor.refuse("save", SAVE_TO_CASE_CLAIMS.saveDiffering);
}

// ── The writes, once the fields have their UUIDs ────────────────────────

function placeholder(expectation: "condition" | "value"): Expression {
	return pendingPlaceholder(expectation);
}

/** A question's answer as it is: the question's own term. */
function answerOf(
	field: DraftField,
	spelling?: "relative" | "current",
): Expression | undefined {
	return field.uuid === undefined
		? undefined
		: term({ kind: "field", uuid: field.uuid, ...(spelling && { spelling }) });
}

/** The operation a proposal writes into the draft. A selected ID already
 * has an identity. Other texts wait for the expression stage. */
function operationOf(
	form: DraftForm,
	one: ProposedBlock,
	byPath: ReadonlyMap<string, Uuid>,
	selections: ReadonlyMap<string, Uuid>,
	ownerChoice: "absent" | "acting-user",
	sharedKeys: ReadonlyMap<string, KeyedCaseScope[]>,
	keyOrigins: ReadonlyMap<string, string>,
	input: ReadContext["input"],
): CaseOperation | undefined {
	const repeat = one.block.repeat?.uuid;
	const parent =
		form.xform === null
			? undefined
			: authoredCaseGroup(form.xform, one.block)?.uuid;
	const scopeLength =
		one.block.authoredScopeLength ??
		one.block.path.length - one.segments.length;
	const path = one.block.path.slice(scopeLength) as unknown as [
		string,
		...string[],
	];
	const sourcePrefix =
		one.target.kind === "new" && one.target.idPrefix !== undefined
			? keyOrigins.get(one.target.idPrefix)
			: undefined;
	const freshNamespace =
		sourcePrefix !== undefined &&
		input.knownNewCaseNamespaces?.has(sourcePrefix);
	const legacyScopes =
		sourcePrefix === undefined || freshNamespace
			? undefined
			: sharedKeys.get(sourcePrefix);
	const legacyAnchor =
		sourcePrefix === undefined || legacyScopes === undefined
			? undefined
			: input.knownKeyedCaseAnchors?.get(sourcePrefix);
	const previousKey = input.knownKeyedCaseMembership?.get(one.uuid);
	const newNamespace =
		sourcePrefix !== undefined &&
		(freshNamespace ||
			legacyScopes?.length === 0 ||
			(legacyScopes === undefined &&
				previousKey !== undefined &&
				previousKey.prefix !== sourcePrefix));
	const placement = {
		kind: "save-to-case" as const,
		...(repeat !== undefined && { repeat }),
		...(parent !== undefined && { parent }),
		path,
		...(one.action !== "own" &&
			one.segments.includes("selected-case") &&
			!(one.action === "create"
				? one.links.some((link) => link.target?.kind === "session")
				: one.target.kind === "session") && {
				runsPerSelectedCase: true as const,
			}),
		...(one.editorCaseType !== undefined && {
			editorCaseType: one.editorCaseType,
		}),
		...(one.target.kind === "expression" &&
			one.target.selectionCaseType !== undefined && {
				directSelectionId: true as const,
			}),
		...(one.target.kind === "expression" &&
			one.target.keepTargetId === true && {
				keepTargetId: true as const,
			}),
		...(one.noImplicitUpdate !== undefined && {
			noImplicitUpdate: true as const,
		}),
		...(one.emptyIndex && { emptyIndex: true as const }),
		...(one.blankModifier && { blankModifier: true as const }),
		...(one.rawRename && { rawRename: true as const }),
		...(one.action !== "own" &&
			one.noRenameGuard && { noRenameGuard: true as const }),
		...(one.renameRequiresPresentAnswer && {
			renameRequiresPresentAnswer: true as const,
		}),
		...(one.renameIndex !== undefined && { renameIndex: one.renameIndex }),
		...(one.action === "update" &&
			one.nativeOwnerUpdate !== undefined && {
				nativeOwnerUpdate: one.nativeOwnerUpdate,
			}),
		...(one.noRetypeKeyGuard !== undefined && {
			noRetypeKeyGuard: true as const,
		}),
		...(one.keepRetypeKeyGuard && { keepRetypeKeyGuard: true as const }),
		...(one.fixedRetypeGuardType !== undefined && {
			fixedRetypeGuardType: one.fixedRetypeGuardType,
		}),
		...(one.fixedGuardTypes !== undefined && {
			fixedGuardTypes: one.fixedGuardTypes,
		}),
		...(one.skippedGuardTypes !== undefined && {
			skippedGuardTypes: one.skippedGuardTypes,
		}),
		...(one.skippedRetypeGuardType !== undefined && {
			skippedRetypeGuardType: one.skippedRetypeGuardType,
		}),
		...(one.retypeIndex !== undefined && { retypeIndex: one.retypeIndex }),
		...(one.action === "create" &&
			sourcePrefix !== undefined && {
				keyedCaseOrigin: {
					caseType: one.caseType,
					prefix: sourcePrefix,
					...(newNamespace && { newNamespace: true as const }),
					...(legacyScopes !== undefined &&
						legacyScopes.length > 0 && { legacyScopes }),
					...(legacyAnchor !== undefined && { legacyAnchor }),
				},
			}),
		...(one.action === "create" &&
			one.createScalars !== undefined && {
				createScalars: one.createScalars,
			}),
	};
	const writes: CaseOperationWrite[] = [];
	for (const write of one.writes) {
		const value: Expression | undefined =
			write.value.kind === "capture"
				? write.value.field.uuid === undefined
					? undefined
					: term({ kind: "capture-link", field: write.value.field.uuid })
				: write.value.kind === "answer"
					? answerOf(write.value.field, write.value.spelling)
					: placeholder("value");
		if (value === undefined) return undefined;
		writes.push({
			property: write.property,
			...(write.requiresPresentAnswer && {
				requiresPresentAnswer: true as const,
			}),
			...(write.nativeScalar !== undefined && {
				nativeScalar: write.nativeScalar,
			}),
			...(write.value.kind === "answer" &&
				write.value.untypedAnswer && { untypedAnswer: true as const }),
			// A leaf of a name CommCare keeps for a case's own information is
			// held as this block saves it, and only here: no editor can mark a
			// write (`CaseOperationWrite.reservedName`). The recorded opening
			// day is read marked, so its value is read as the block saves it,
			// and keeps the mark only where a case change of Nova's own
			// couldn't save it (`index.ts::settleHeldOpeningDays`).
			...((isHeldOnlyCaseWriteName(write.property) ||
				write.property === CASE_OPENED_DAY_PROPERTY) && {
				reservedName: true as const,
			}),
			value:
				write.value.kind === "answer" && write.value.calendarDay
					? dateCoerce(value)
					: value,
			...(write.condition !== undefined && {
				condition: placeholder("condition"),
			}),
		});
	}
	const owner: Expression | undefined =
		one.owner === undefined
			? undefined
			: one.owner.kind === "unowned"
				? unowned()
				: one.owner.kind === "meta-user"
					? one.target.kind === "new" && ownerChoice === "absent"
						? undefined
						: actingUser()
					: placeholder("value");
	const links: CaseOperationLink[] = [];
	for (const link of one.links) {
		const target =
			link.target === null
				? null
				: link.target.kind === "op"
					? byPath.has(link.target.path)
						? {
								kind: "op" as const,
								opUuid: byPath.get(link.target.path) as Uuid,
							}
						: undefined
					: link.target.kind === "session" ||
							link.target.kind === "worker-record"
						? { kind: link.target.kind }
						: { kind: "expression" as const, expr: placeholder("value") };
		if (target === undefined) return undefined;
		links.push({
			identifier: link.identifier,
			targetType: link.targetType,
			relationship: link.relationship,
			...(link.nativeIndex && { nativeIndex: link.nativeIndex }),
			...(link.keepTargetId && { keepTargetId: true as const }),
			target,
		} as CaseOperationLink);
	}
	const forEach = repeat === undefined ? undefined : { repeat };
	// A child's block written from HQ's child case action is where the
	// emitter keeps a basic child of a several-case form, a place no
	// placement holds.
	const common = {
		uuid: one.uuid,
		id: one.id,
		...(writes.length > 0 && { writes }),
		...(!isBuiltFromBasicChild(form, one) && { placement }),
		...(one.modifiedAt !== undefined && { modifiedAt: placeholder("value") }),
		...(one.modifiedBy !== undefined && { modifiedBy: placeholder("value") }),
		...(one.action !== "own" &&
			one.closeCondition !== undefined && {
				closeCondition: placeholder("condition"),
			}),
		...((one.action === "create" || one.action === "update") &&
			one.closes && { closeAfter: true as const }),
		...((one.action === "create" || one.action === "update") &&
			one.rename !== undefined && { rename: placeholder("value") }),
		...((one.action === "create" || one.action === "update") &&
			one.renameCondition !== undefined && {
				renameCondition: placeholder("condition"),
			}),
	};
	if (one.action === "own") {
		// A registration's own arm names the case it creates; any other renames it.
		const name = one.rename ?? one.name;
		return {
			...common,
			action: "own",
			...(name !== undefined && {
				name:
					name.answer === undefined
						? placeholder("value")
						: answerOf(name.answer),
			}),
			...(owner !== undefined && { owner }),
			...(links.length > 0 && { links }),
		} as CaseOperation;
	}
	if (one.action === "create") {
		const idFrom =
			one.target.kind === "new" ? one.target.idFrom?.uuid : undefined;
		const name =
			one.name?.answer === undefined
				? placeholder("value")
				: answerOf(one.name.answer);
		if (name === undefined) return undefined;
		return {
			...common,
			action: "create",
			...(one.guardTypeExpressions !== undefined && {
				guardTypeExpressions: one.guardTypeExpressions.map(({ guard }) => ({
					guard,
					value: placeholder("value"),
				})),
			}),
			...(one.ownerCondition !== undefined && {
				ownerCondition: placeholder("condition"),
			}),
			...(one.ownerAfterCreate !== undefined && {
				ownerAfterCreate: {
					...(one.ownerAfterCreate.nativeUpdate !== undefined && {
						nativeUpdate: one.ownerAfterCreate.nativeUpdate,
					}),
					...(one.ownerAfterCreate.keepOwnerTextAfterWrites && {
						keepOwnerTextAfterWrites: true as const,
					}),
					value:
						one.ownerAfterCreate.owner.kind === "unowned"
							? unowned()
							: one.ownerAfterCreate.owner.kind === "meta-user"
								? actingUser()
								: placeholder("value"),
					...(one.ownerAfterCreate.condition !== undefined && {
						condition: placeholder("condition"),
					}),
				},
			}),
			caseType: one.caseType,
			...(one.retype !== undefined && { retype: one.retype }),
			...(one.retypeExpression !== undefined && {
				retypeExpression: placeholder("value"),
			}),
			...(one.retypeCondition !== undefined && {
				retypeCondition: placeholder("condition"),
			}),
			...(one.typeCalculation !== undefined && {
				typeCalculation: one.typeCalculation,
			}),
			...(one.typeExpression !== undefined && {
				typeExpression: placeholder("value"),
			}),
			...(one.typeChoice !== undefined && {
				typeChoice: {
					...(one.typeChoice.reapplyPrimaryAtEnd && {
						reapplyPrimaryAtEnd: true as const,
					}),
					otherwise: one.typeChoice.otherwise,
					...(one.typeChoice.keepPrimaryGuardLabel && {
						keepPrimaryGuardLabel: true as const,
					}),
					condition: placeholder("condition"),
				},
			}),
			target: {
				kind: "new",
				...(idFrom !== undefined && { idFrom }),
				...(one.target.kind === "new" &&
					one.target.shareKeyAcrossRows && {
						shareKeyAcrossRows: true as const,
					}),
				...(one.target.kind === "new" &&
					one.target.authoredId !== undefined && {
						expr: placeholder("value"),
					}),
			},
			name,
			...(one.name?.keepNameText && { keepNameText: true as const }),
			...(owner !== undefined && { owner }),
			...(links.length > 0 && { links }),
			...(one.condition !== undefined && {
				condition: placeholder("condition"),
			}),
			...(forEach !== undefined && { forEach }),
		} as CaseOperation;
	}
	// The catalog needs the same selection as the eventual bound expression
	// to follow a shared entry's replacements. The registered expression
	// still binds and checks the source in the ordinary expression pass.
	const selected =
		one.target.kind === "expression" && one.target.selectionTag !== undefined
			? selections.get(one.target.selectionTag)
			: undefined;
	const target =
		one.target.kind === "op"
			? byPath.has(one.target.path)
				? { kind: "op" as const, opUuid: byPath.get(one.target.path) as Uuid }
				: undefined
			: one.target.kind === "worker-record"
				? { kind: "worker-record" as const }
				: one.target.kind === "session"
					? { kind: "session" as const }
					: one.target.kind === "expression"
						? {
								kind: "expression" as const,
								expr:
									selected === undefined
										? placeholder("value")
										: term({
												kind: "session-datum",
												datum: { kind: "form-selection", selection: selected },
											}),
							}
						: undefined;
	if (target === undefined) return undefined;
	return {
		...common,
		action: one.action,
		...(one.action === "update" &&
			one.guardTypeExpressions !== undefined && {
				guardTypeExpressions: one.guardTypeExpressions.map(({ guard }) => ({
					guard,
					value: placeholder("value"),
				})),
			}),
		caseType: one.caseType,
		target,
		...(one.action === "update" && owner !== undefined && { owner }),
		...(one.action === "update" &&
			one.ownerCondition !== undefined && {
				ownerCondition: placeholder("condition"),
			}),
		...(one.action === "update" &&
			one.retype !== undefined && { retype: one.retype }),
		...(one.action === "update" &&
			one.retypeExpression !== undefined && {
				retypeExpression: placeholder("value"),
			}),
		...(one.action === "update" &&
			one.retypeCondition !== undefined && {
				retypeCondition: placeholder("condition"),
			}),
		...(one.action === "update" && links.length > 0 && { links }),
		...(one.condition !== undefined && { condition: placeholder("condition") }),
		...(forEach !== undefined && { forEach }),
	} as CaseOperation;
}

/** Each create block's `@case_id` path to its operation. */
function createPaths(form: DraftForm, reading: FormBlocks): Map<string, Uuid> {
	const root = form.xform?.parsed.dataRoot.name ?? "data";
	const byPath = new Map<string, Uuid>();
	for (const one of reading.proposals)
		if (one.target.kind === "new")
			byPath.set(
				`/${root}/${[...one.block.path, "case", "@case_id"].join("/")}`,
				one.uuid,
			);
	return byPath;
}

/** The generated-looking group can still have an authored place in the form. */
function caseChangeGroupPositions(xform: ReadXForm) {
	const groups = xform.caseRegion.flatMap((node) => {
		const role = xform.roles.get(node);
		if (
			role?.kind !== "case-region" ||
			(role.container !== "operations" &&
				role.container !== "subcases" &&
				role.container !== "selected-cases")
		)
			return [];
		const parent =
			node.parent === null ? undefined : xform.roles.get(node.parent);
		const field =
			parent?.kind === "query-row"
				? parent.repeat
				: parent?.kind === "field"
					? parent.field
					: undefined;
		if (node.parent !== null && field?.uuid === undefined) return [];
		return [
			{
				node,
				field,
				append: node.parent !== null || role.container !== "operations",
				selected: role.container === "selected-cases",
			},
		];
	});
	if (!groups.length) return;
	const fields: DraftField[] = [];
	const visit = (parent: DraftField | null) => {
		for (const field of xform.childrenOf(parent)) {
			if (field.uuid !== undefined && !field.standIn) fields.push(field);
			visit(field);
		}
	};
	visit(null);
	const path = (steps: readonly string[]) =>
		`/${[xform.parsed.dataRoot.name, ...steps].join("/")}`;
	const controls = new Map(
		descendants(xform.parsed.body).flatMap((element) =>
			localName(element) === "group" && element.attribs.ref
				? [[element.attribs.ref, element] as const]
				: [],
		),
	);
	const selectedRowControls = new Map(
		descendants(xform.parsed.body).flatMap((element) => {
			const nodeset = element.attribs.nodeset;
			const parent = element.parent;
			return localName(element) === "repeat" &&
				nodeset &&
				parent &&
				isTag(parent) &&
				localName(parent) === "group"
				? [[nodeset, parent] as const]
				: [];
		}),
	);
	const siblingOf = (
		element: Element,
		parent: Element,
	): Element | undefined => {
		let sibling = element;
		while (sibling.parent !== parent) {
			if (sibling.parent === null || !isTag(sibling.parent)) return;
			sibling = sibling.parent;
		}
		return sibling;
	};
	const position = (
		element: Element | undefined,
		fieldsOfParent: readonly DraftField[],
		data: boolean,
		append: boolean,
		useExplicitPosition: boolean,
	) => {
		if (element?.parent == null || !isTag(element.parent)) return;
		const parent = element.parent;
		const byElement = new Map<Element, Uuid>();
		for (const field of fieldsOfParent) {
			const child = data ? field.node.element : field.control?.element;
			const sibling =
				child === undefined ? undefined : siblingOf(child, parent);
			if (sibling !== undefined && field.uuid !== undefined)
				byElement.set(sibling, field.uuid);
		}
		const siblings = children(parent);
		const index = siblings.indexOf(element);
		if (
			!useExplicitPosition &&
			!append &&
			!siblings.slice(0, index).some((item) => byElement.has(item))
		)
			return;
		for (const next of siblings.slice(index + 1)) {
			const uuid = byElement.get(next);
			if (uuid !== undefined) return uuid;
		}
		if (useExplicitPosition || !append) return "end" as const;
	};
	const placements = groups.flatMap(({ node, field, append, selected }) => {
		const parent = field?.uuid;
		const preserveBetweenGroups =
			groups.filter((other) => node.parent === other.node.parent).length > 1;
		const beforeDataField = position(
			node.element,
			fields.filter((candidate) => candidate.dataParent === (field ?? null)),
			true,
			append,
			preserveBetweenGroups,
		);
		const beforeControlField = position(
			controls.get(path(node.path)) ??
				(selected
					? selectedRowControls.get(`${path(node.path)}/item`)
					: undefined),
			fields.filter((candidate) => candidate.parent === (field ?? null)),
			false,
			append,
			preserveBetweenGroups,
		);
		const selectedRowGroups = selected
			? xform.caseRegion.flatMap((candidate) => {
					const role = xform.roles.get(candidate);
					if (
						candidate.parent?.parent !== node ||
						role?.kind !== "case-region" ||
						(role.container !== "operations" && role.container !== "subcases")
					)
						return [];
					return [
						{
							group: candidate.name,
							children: children(candidate.element).map(localName),
						},
					];
				})
			: [];
		if (
			beforeDataField === undefined &&
			beforeControlField === undefined &&
			selectedRowGroups.length === 0
		)
			return [];
		return [
			{
				group: node.name,
				...(parent !== undefined && { parent }),
				defaultPosition: append ? ("last" as const) : ("first" as const),
				...(beforeDataField !== undefined && { beforeDataField }),
				...(beforeControlField !== undefined && { beforeControlField }),
				...(selectedRowGroups.length > 0 && { selectedRowGroups }),
			},
		];
	});
	return placements.length ? placements : undefined;
}

/** The shared update prints a typed selector without a guard whether or
 *  not a saved link names that lookup. `markIndexLookups` and `sharedOwn`
 *  return the explicit spelling. Use the same projection as guard allocation
 *  for this comparison, leaving the saved form and other operations alone. */
export function sharedLookupsAsRead(doc: BlueprintDoc): BlueprintDoc {
	const changes: { form: Uuid; index: number; links: CaseOperationLink[] }[] =
		[];
	for (const form of Object.values(doc.forms)) {
		for (const [index, operation] of (form.caseOperations ?? []).entries()) {
			const read = operationWithSharedLookups(doc, form.uuid, operation);
			if (read !== operation && read.links)
				changes.push({ form: form.uuid, index, links: read.links });
		}
	}
	if (changes.length === 0) return doc;
	return withCandidate(doc, (draft) => {
		for (const { form, index, links } of changes) {
			const operation = draft.forms[form]?.caseOperations?.[index];
			if (operation) operation.links = links as typeof operation.links;
		}
	});
}

/**
 * A several-case form whose selected-case row holds no layout, and the same
 * form holding the layout the emitter prints for that row: one export. The
 * emitter orders a row's groups and their blocks by a held layout
 * (`xform/caseOps.ts::buildCaseOperations`, through
 * `orderHeldCaseChangeSiblings`), and a layout that names every group and
 * child in the order the emitter derives leaves that order as it is. The
 * reader keeps the layout of every selected-case row it reads
 * (`caseChangeGroupPositions`), so an edit in Nova cannot move the blocks of a
 * row an app made in CommCare HQ ordered, and it returns the member holding
 * it: each selected-cases group, a repeat's and the form root's alike, at the
 * end of its parent with its row's groups and children as printed (the
 * emitter's own account of each row, `SelectedCaseOperationScope.rowGroups`,
 * from one print of the form).
 *
 * The row takes only a form that holds no layout of any group, and only where
 * the layout leaves the order of the form's case blocks as the form derives it
 * without one (`caseOperationsInSubmissionOrder`), so the gate, Preview and
 * the case store order the blocks alike with it and without it.
 */
export function selectedCaseRowLayoutsAsRead(doc: BlueprintDoc): BlueprintDoc {
	if (
		!Object.values(doc.modules).some(
			(module) => module.caseListConfig?.selection?.kind === "multiple",
		)
	)
		return doc;
	let next = doc;
	for (const formUuid of Object.keys(doc.forms) as Uuid[]) {
		const form = doc.forms[formUuid];
		if (
			form === undefined ||
			form.caseChangeGroups !== undefined ||
			(form.caseOperations ?? []).length === 0
		)
			continue;
		let scopes: ReturnType<typeof devicePrimaryInstance>["selectedCaseScopes"];
		try {
			scopes = devicePrimaryInstance(
				next,
				formUuid,
				identityLookupWireNaming(),
			).selectedCaseScopes;
		} catch (error) {
			rethrowWorkStop(error);
			continue;
		}
		const positions = scopes.flatMap((scope) =>
			scope.rowGroups.length === 0
				? []
				: [
						{
							group: scope.container,
							...(scope.parentField !== undefined && {
								parent: scope.parentField,
							}),
							defaultPosition: "last" as const,
							selectedRowGroups: scope.rowGroups.map(({ group, children }) => ({
								group,
								children: [...children],
							})),
						},
					],
		);
		if (positions.length === 0) continue;
		const candidate = withCandidate(next, (draft) => {
			const one = draft.forms[formUuid];
			if (one !== undefined) one.caseChangeGroups = positions;
		});
		const order = (of: BlueprintDoc) =>
			caseOperationsInSubmissionOrder(of, formUuid).map(({ uuid }) => uuid);
		if (order(candidate).join() !== order(next).join()) continue;
		next = candidate;
	}
	return next;
}

/**
 * Writes `form`'s Save to Case operations into its draft after every other
 * case operation, in document order, with the paths the expression reader
 * binds a block's id reads against (`DraftForm.operationIdPaths`), and the own close's block
 * where one was read.
 */
export function writeSaveToCaseOperations(
	ctx: ReadContext,
	form: DraftForm,
	sharedKeys: ReadonlyMap<string, KeyedCaseScope[]>,
	keyOrigins: ReadonlyMap<string, string>,
): void {
	const reading = READINGS.get(form);
	if (reading === undefined) return;
	const byPath = createPaths(form, reading);
	const selections = new Map<string, Uuid>();
	for (const [uuid, tag] of Object.entries(form.form.heldSelectionTags ?? {}))
		selections.set(tag, uuid as Uuid);
	const operations: CaseOperation[] = [];
	for (const one of reading.proposals) {
		const operation = operationOf(
			form,
			one,
			byPath,
			selections,
			"absent",
			sharedKeys,
			keyOrigins,
			ctx.input,
		);
		if (operation === undefined) {
			ctx.accounting.finding(SAVE_TO_CASE_CLAIMS.outsideShape, one.place);
			continue;
		}
		operations.push(operation);
	}
	const ownInBlock = reading.proposals.find((one) => one.action === "own");
	const groupPositions = form.xform && caseChangeGroupPositions(form.xform);
	ctx.writeDraft(() => {
		const existing = (form.form.caseOperations ?? []).filter(
			(one) => !(ownInBlock !== undefined && one.action === "own"),
		);
		const own = operations.filter((one) => one.action === "own");
		const rest = operations.filter((one) => one.action !== "own");
		const all = [...own, ...existing, ...rest];
		if (all.length > 0) form.form.caseOperations = all;
		if (groupPositions) form.form.caseChangeGroups = groupPositions;
		// A registration whose own case is a block reads as a survey from
		// CommCare HQ's form actions; its block is what makes it one.
		if (ownInBlock?.target.kind === "new") {
			form.form.type = "registration";
			if (ownInBlock.condition !== undefined)
				form.form.openCondition = placeholder("condition");
		}
		if (ownInBlock?.closes === true && form.form.type === "followup")
			form.form.type = "close";
		if (ownInBlock?.closeCondition !== undefined)
			form.form.closeCondition = placeholder("condition");
		if (reading.ownClose !== undefined) {
			const parent =
				form.xform === null
					? undefined
					: authoredCaseGroup(form.xform, reading.ownClose.block)?.uuid;
			form.form.ownClosePlacement = {
				kind: "save-to-case",
				...(parent !== undefined && { parent }),
				path: [...reading.ownClose.path] as [string, ...string[]],
			};
			if (reading.ownClose.condition !== undefined)
				form.form.closeCondition = placeholder("condition");
			if (form.form.type === "followup") form.form.type = "close";
		}
		form.operationIdPaths = byPath;
	});
}

// ── Pass 2: test 2 over the document, test 4 by re-emission ─────────────

/** The prefix each keyed create read from a block stands under in the source, by operation. */
function keyedCaseIdPrefixes(ctx: ReadContext): Map<Uuid, string> {
	const prefixes = new Map<Uuid, string>();
	for (const module of ctx.draft.modules)
		for (const form of module.forms)
			for (const one of READINGS.get(form)?.proposals ?? [])
				if (one.target.kind === "new" && one.target.idPrefix !== undefined)
					prefixes.set(one.uuid, one.target.idPrefix);
	return prefixes;
}

/**
 * Within one HQ project space each physical prefix names its own case key.
 * A newly seen wire string can equal the local identity of a different wire
 * prefix, for example when a builder copies a calculation from the original
 * project space. Keep established bindings first, then give a colliding
 * physical key its own stable local identity.
 */
export function readKeyedCaseOrigins(
	ctx: ReadContext,
): ReadonlyMap<string, string> {
	const physical = new Map<string, KeyedCaseScope>();
	for (const { forms } of ctx.draft.modules)
		for (const form of forms)
			for (const one of READINGS.get(form)?.proposals ?? [])
				if (one.target.kind === "new" && one.target.idPrefix !== undefined)
					physical.set(one.target.idPrefix, {
						formUuid: form.uuid,
						operationUuid: one.uuid,
						caseType: one.caseType,
					});

	const retained = ctx.input.knownKeyedCaseOrigins;
	const knownLocals = new Set(retained?.values());
	const occupied = ctx.input.occupiedCaseKeyOrigins;
	const reserved = new Set([
		...knownLocals,
		...physical.keys(),
		...(occupied ?? []),
	]);
	const used = new Set<string>();
	const resolved = new Map<string, string>();
	for (const [wire, local] of retained ?? []) {
		if (physical.has(wire) && !used.has(local)) {
			resolved.set(wire, local);
			used.add(local);
		}
	}
	for (const [wire, scope] of [...physical].sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	)) {
		if (resolved.has(wire)) continue;
		let local = wire;
		const member = ctx.input.knownKeyedCaseMembership?.get(scope.operationUuid);
		const establishedMember =
			member?.prefix === wire && member.caseType === scope.caseType;
		if (
			knownLocals.has(wire) ||
			retained?.has(wire) ||
			(occupied?.has(wire) && !establishedMember)
		) {
			const { appId, target, source } = ctx.input;
			let salt = 0;
			do {
				local = authoredCaseIdPrefix({
					appId,
					...scope,
					retainedPrefix: JSON.stringify([
						"HQ wire case key",
						target.origin,
						target.domain,
						source.raw._id ?? null,
						wire,
						salt++,
					]),
				});
			} while (reserved.has(local));
			reserved.add(local);
		}
		resolved.set(wire, local);
	}
	return resolved;
}

/** Repeated use of a source namespace denotes one key space across forms. */
export function readSharedKeyedCaseScopes(
	ctx: ReadContext,
	keyOrigins: ReadonlyMap<string, string>,
): ReadonlyMap<string, KeyedCaseScope[]> {
	const groups = new Map<string, Map<string, KeyedCaseScope>>();
	const joined = new Set<string>();
	const previousGroups = ctx.input.knownSharedCaseKeys ?? new Map();
	const memberKey = (scope: KeyedCaseScope) =>
		JSON.stringify([scope.formUuid, scope.operationUuid, scope.caseType]);
	const add = (prefix: string, scope: KeyedCaseScope) => {
		const members = groups.get(prefix) ?? new Map<string, KeyedCaseScope>();
		members.set(memberKey(scope), scope);
		groups.set(prefix, members);
	};
	for (const [prefix, scopes] of previousGroups)
		for (const scope of scopes) add(prefix, scope);
	for (const module of ctx.draft.modules)
		for (const form of module.forms)
			for (const one of READINGS.get(form)?.proposals ?? []) {
				if (one.target.kind !== "new" || one.target.idPrefix === undefined)
					continue;
				const prefix =
					keyOrigins.get(one.target.idPrefix) ?? one.target.idPrefix;
				if (ctx.input.knownNewCaseNamespaces?.has(prefix)) continue;
				const scope = {
					formUuid: form.uuid,
					operationUuid: one.uuid,
					caseType: one.caseType,
				};
				const previous = ctx.input.knownKeyedCaseMembership?.get(one.uuid);
				if (previousGroups.has(prefix)) {
					// An active writer can join this namespace without making its
					// old derived IDs members of the established group.
					if (
						!groups.get(prefix)?.has(memberKey(scope)) ||
						(previous !== undefined && previous.prefix !== prefix)
					)
						joined.add(prefix);
					continue;
				}
				if (previous !== undefined && previous.prefix !== prefix) {
					// This block follows its new key space. Its old Preview
					// case IDs still belong to the previous key space.
					joined.add(prefix);
					if (!groups.has(prefix)) groups.set(prefix, new Map());
					continue;
				}
				add(prefix, scope);
			}
	const shared = new Map<string, KeyedCaseScope[]>();
	for (const [prefix, scopes] of groups)
		if (joined.has(prefix) && !previousGroups.has(prefix))
			shared.set(prefix, []);
		else if (scopes.size > 1 || joined.has(prefix))
			shared.set(
				prefix,
				[...scopes]
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.map(([, scope]) => scope),
			);
	return shared;
}

/** Each keyed create `doc` holds that was read from a block, with the prefix
 *  its id stands under in the source, in form and proposal order. */
export function keyedCreatesRead(
	ctx: ReadContext,
	doc: BlueprintDoc,
): ReadMenuAndFormIdentities["keyedCreates"] {
	const read: ReadMenuAndFormIdentities["keyedCreates"][number][] = [];
	for (const module of ctx.draft.modules)
		for (const form of module.forms) {
			const held = new Set(
				(doc.forms[form.uuid]?.caseOperations ?? []).map((one) => one.uuid),
			);
			for (const one of READINGS.get(form)?.proposals ?? [])
				if (
					one.target.kind === "new" &&
					one.target.idPrefix !== undefined &&
					held.has(one.uuid)
				)
					read.push({
						operationUuid: one.uuid,
						formUuid: form.uuid,
						caseType: one.caseType,
						prefix: one.target.idPrefix,
					});
		}
	return read;
}

/** Each form's source Nova's emitter writes for `doc` under the reading's projection inputs and
 *  the source's keyed case id prefixes, by file name; nothing where the emitter throws. Per
 *  document, inputs and prefixes. */
const emittedAttachments = documentAnswerBy(
	"form sources Nova emits for a Save to Case comparison",
	// The inputs are the reading's (`readProjectionInputs`): one object for as long as nothing
	// they are built from changes, never written. The prefixes are named by their text.
	(
		inputs: ReadProjectionInputs,
		_prefixes: ReadonlyMap<Uuid, string>,
		prefixesText: string,
	) => [inputs, prefixesText],
	(
		doc,
		inputs: ReadProjectionInputs,
		prefixes: ReadonlyMap<Uuid, string>,
		_prefixesText: string,
	): Readonly<Record<string, unknown>> => {
		try {
			return expandDoc(doc, {
				...inputs,
				readingComparison: true,
				keyedCaseIdPrefixes: prefixes,
			})._attachments as Record<string, unknown>;
		} catch (error) {
			rethrowWorkStop(error);
			return NO_ENTRIES;
		}
	},
);

/** The source of the form `id` names in an emission's files (`emittedAttachments`). */
const emittedFormSourceIn = answerOverBy(
	"form source Nova emits for a Save to Case comparison",
	(id: string) => id,
	(attachments: Readonly<Record<string, unknown>>, id: string) => {
		const xml = attachments[`${id}.xml`];
		return typeof xml === "string" ? emittedFormSource(xml) : undefined;
	},
);

/** The form's source Nova's emitter writes for `doc`, under the source's ids
 *  and the source's keyed case id prefixes. */
function emittedForm(
	ctx: ReadContext,
	doc: BlueprintDoc,
	form: DraftForm,
): FormSourceModel | undefined {
	const inputs = readProjectionInputs(ctx);
	const prefixes = keyedCaseIdPrefixes(ctx);
	return emittedFormSourceIn(
		emittedAttachments(doc, inputs, prefixes, JSON.stringify([...prefixes])),
		inputs.identity.formUniqueId(form.uuid),
	);
}

/** Each block a comparison of its own judges, with its wrappers: every
 *  proposal's, and the own close's, never judged as another's guard. */
function judgedApart(reading: FormBlocks): Set<string> {
	const blocks = [
		...reading.proposals.map((one) => one.block),
		...(reading.ownClose === undefined ? [] : [reading.ownClose.block]),
	];
	return new Set(
		blocks.flatMap((block) => [
			block.path.join("/"),
			...block.wrappers.map((wrapper) => wrapper.path.join("/")),
		]),
	);
}

/** The paths of the stored blocks the reading refuses, with each wrapper no
 *  judged block stands in and a refused keyed create's count beside its
 *  repeat: what no document the reading proposes prints, which the
 *  comparison of the blocks beside them leaves out. */
function leftOutPaths(
	reading: FormBlocks,
	apart: ReadonlySet<string>,
): Set<string> {
	const out = new Set<string>();
	for (const { block } of reading.failed) {
		out.add(block.path.join("/"));
		for (const wrapper of block.wrappers) {
			const path = wrapper.path.join("/");
			if (apart.has(path)) continue;
			out.add(path);
			if (wrapper.template)
				out.add(
					[...wrapper.path.slice(0, -1), `nova_count_${wrapper.name}`].join(
						"/",
					),
				);
		}
	}
	return out;
}

/** Whether the own close read from a block of its own holds tests 2 and 4
 *  over `doc`: the place the plan gives it is the block's shape, and the
 *  emitter's block, with the close condition `doc` binds, is the stored one. */
function ownCloseHolds(
	ctx: ReadContext,
	doc: BlueprintDoc,
	form: DraftForm,
	reading: FormBlocks,
): boolean {
	const ownClose = reading.ownClose;
	const xform = form.xform;
	if (ownClose === undefined || xform === null) return true;
	let shape: readonly SaveToCaseBlockSegment[] | undefined;
	try {
		shape = saveToCaseBlockShape(doc, form.uuid, { kind: "own-close" });
	} catch (error) {
		rethrowWorkStop(error);
		shape = undefined;
	}
	const emitted = emittedForm(ctx, doc, form);
	const apart = judgedApart(reading);
	return (
		shape !== undefined &&
		shape.join("/") === ownClose.segments.join("/") &&
		emitted !== undefined &&
		blockTreesEqual(
			{ block: ownClose.block, form: storedFormSource(xform.parsed) },
			emitted,
			apart,
			heldSlotPrints(ctx, doc, reading),
			leftOutPaths(reading, apart),
			earlierSpelling(xform, reading),
		)
	);
}

/**
 * How test 4 reads a form some of whose rows hold a date and time in the
 * spelling Nova wrote before its clock nodes existed: such a row is the
 * emitter's where the value inside it is the value the emitter's row holds,
 * each clock node's read put back from that node, and a clock node the
 * emitter writes for one of those rows' blocks that the stored form does not
 * hold is no difference. Undefined where no row of the form is so spelled.
 */
function earlierSpelling(
	xform: ReadXForm,
	reading: FormBlocks,
): EarlierSpelling | undefined {
	const blockNames = new Set<string>();
	const proposed = new Set(
		reading.proposals.map((one) => one.block.path[one.block.path.length - 1]),
	);
	const createIds = new Map(
		reading.proposals.flatMap((one) =>
			one.target.kind === "new"
				? [
						[
							[...one.block.path, "case", "@case_id"].join("/"),
							repeatedBlockScope(xform, one.block) ?? [],
						] as const,
					]
				: [],
		),
	);
	for (const bind of xform.parsed.binds) {
		const earlier = EARLIER_ROWS.get(bind);
		if (earlier !== undefined && proposed.has(earlier.blockName))
			blockNames.add(earlier.blockName);
	}
	if (reading.proposals.length === 0 && blockNames.size === 0) return undefined;
	return {
		calculate: (stored, emitted, emittedForm, path) => {
			const source = parse(stored.attribs.calculate);
			const output = parse(emitted);
			if (
				source &&
				output &&
				((path.at(-2) === "case" && path.at(-1) === "@case_id") ||
					(path.at(-3) === "case" && path.at(-2) === "index")) &&
				sameAtGeneratedBinds(source, path, output, path, true)
			)
				return true;
			if (createIds.size > 0) {
				const root = xform.parsed.dataRoot.name;
				const resolve = (node: FormSyntax) =>
					resolveContextPath(node, path, root, {
						leadingParentsOnly: true,
						allowRelative: true,
					})?.join("/");
				if (source && output) {
					const sourcePath = resolve(source);
					const producerScope =
						sourcePath === undefined ? undefined : createIds.get(sourcePath);
					if (producerScope !== undefined && resolve(output) === sourcePath) {
						// Core contextualizes an absolute path to the active row
						// along its common prefix with this calculate's context.
						// All repeats enclosing the producer must supply that row.
						if (producerScope.every((step, index) => path[index] === step))
							return true;
						const fromSource = relativeContextPathSteps(source);
						const fromOutput = relativeContextPathSteps(output);
						if (fromSource && fromOutput && sameJson(fromSource, fromOutput))
							return true;
					}
				}
			}
			const earlier = EARLIER_ROWS.get(stored);
			if (earlier === undefined) return false;
			const value = leafValues(
				emitted,
				earlier.rowPath,
				emittedClockNodes(emittedForm, earlier.blockName),
			);
			return sameXPathText(earlier.value, value, { ruleSet: "form" });
		},
		emittedOnly: (path) => {
			const name = path[path.length - 1];
			if (name === undefined || xform.nodes.has(path.join("/"))) return false;
			for (const blockName of blockNames)
				if (isClockNodeName(name, blockName, xform.parsed.binds.length + 1))
					return true;
			return false;
		},
	};
}

/**
 * Nova's print over `doc` of the tree the expression stage held for each text
 * a block's bind holds whole, by the stored bind and attribute it was read
 * from: a block whose source spells a held slot otherwise than Nova prints it
 * (the form builder's absolute `/data/r/k` for an answer of the block's own
 * repeat, which Nova prints from `current()`) is the block Nova prints, since
 * the expression stage compared the slot with the source and reported what
 * the print changes. A text the attribute holds only part of (a name inside
 * its trim) is compared as written.
 */
function heldSlotPrints(
	ctx: ReadContext,
	doc: BlueprintDoc,
	reading: FormBlocks,
): HeldSlotPrint {
	const bySite = new Map<Element, Map<string, number>>();
	for (const { index } of reading.registrations.values()) {
		const at = ctx.pending.site(index).at;
		if (!("element" in at) || at.attribute === undefined) continue;
		const registration = ctx.pending.list()[index];
		if (registration?.text !== at.element.attribs[at.attribute]) continue;
		const attributes = bySite.get(at.element) ?? new Map<string, number>();
		attributes.set(at.attribute, index);
		bySite.set(at.element, attributes);
	}
	let env: ReturnType<typeof expressionEnvOf> | undefined;
	return (element, attribute) => {
		const index = bySite.get(element)?.get(attribute);
		if (index === undefined) return undefined;
		const tree = ctx.pending.outcome(index).expression;
		const registration = ctx.pending.list()[index];
		if (tree === undefined || registration === undefined) return undefined;
		env ??= expressionEnvOf(ctx);
		try {
			return printSlot(doc, registration.ref, tree, env);
		} catch (error) {
			rethrowWorkStop(error);
			return undefined;
		}
	};
}

/** Whether every accepted block of `form` holds tests 2 and 4 over `doc`. */
function blocksHold(
	ctx: ReadContext,
	doc: BlueprintDoc,
	form: DraftForm,
	reading: FormBlocks,
): ProposedBlock[] {
	const xform = form.xform;
	if (xform === null) return [...reading.proposals];
	const emitted = emittedForm(ctx, doc, form);
	const stored = storedFormSource(xform.parsed);
	const apart = judgedApart(reading);
	const held = heldSlotPrints(ctx, doc, reading);
	const leftOut = leftOutPaths(reading, apart);
	const earlier = earlierSpelling(xform, reading);
	const failing: ProposedBlock[] = [];
	for (const one of reading.proposals) {
		let shape: readonly SaveToCaseBlockSegment[] | undefined;
		try {
			shape =
				one.block.authoredScopeLength !== undefined
					? ["block"]
					: saveToCaseBlockShape(doc, form.uuid, {
							kind: "operation",
							operationUuid: one.uuid,
						});
		} catch (error) {
			rethrowWorkStop(error);
			shape = undefined;
		}
		if (
			shape === undefined ||
			shape.join("/") !== one.segments.join("/") ||
			emitted === undefined ||
			!blockTreesEqual(
				{
					block: one.block,
					form: stored,
					guards: reading.guards.get(one.block),
				},
				emitted,
				apart,
				held,
				leftOut,
				earlier,
			)
		)
			failing.push(one);
	}
	return failing;
}

/**
 * `doc` with `formUuid`'s Save to Case operations ordered so that each one
 * whose target or link names an earlier operation stands directly after it
 * (after any already placed there), every other operation keeping its place;
 * `doc` itself where that is the order it holds.
 */
function withTargetOrder(doc: BlueprintDoc, formUuid: Uuid): BlueprintDoc {
	const operations = doc.forms[formUuid]?.caseOperations ?? [];
	const named = (one: CaseOperation): Uuid | undefined => {
		if (one.placement?.kind !== "save-to-case" || one.action === "own")
			return undefined;
		if (one.target.kind === "op") return one.target.opUuid;
		const links = (one as { links?: readonly CaseOperationLink[] }).links;
		for (const link of links ?? [])
			if (link.target !== null && link.target.kind === "op")
				return link.target.opUuid;
		return undefined;
	};
	const ordered: CaseOperation[] = [];
	const followers = new Map<Uuid, number>();
	for (const one of operations) {
		const target = named(one);
		const at =
			target === undefined
				? -1
				: ordered.findIndex((candidate) => candidate.uuid === target);
		if (at < 0) {
			ordered.push(one);
			continue;
		}
		const after = at + (followers.get(target as Uuid) ?? 0) + 1;
		ordered.splice(after, 0, one);
		followers.set(target as Uuid, (followers.get(target as Uuid) ?? 0) + 1);
	}
	if (ordered.every((one, i) => one === operations[i])) return doc;
	return withCandidate(doc, (draft) => {
		const form = draft.forms[formUuid];
		if (form !== undefined)
			form.caseOperations = ordered as typeof form.caseOperations;
	});
}

/** An `and`'s clauses at every depth, left to right; any other tree alone. */
function clausesOf(expression: Expression): Expression[] {
	return expression.kind === "and"
		? expression.clauses.flatMap(clausesOf)
		: [expression];
}

/**
 * `doc` with each of `ops`' conditions read apart from what it inherits. The
 * emitter conjoins the condition of every operation a block's operation
 * stands under (`caseOperationConditionalGuardUuids`: an earlier conditional
 * create it reads, an earlier conditional retype whose type it needs) ahead
 * of the operation's own, so the stored condition leads with those
 * producers' conditions, once each, in that order; what follows is the
 * operation's own. A condition that leads with anything else is kept whole,
 * and test 4 judges it. `doc` itself where nothing is inherited.
 */
function withoutInheritedConditions(
	doc: BlueprintDoc,
	formUuid: Uuid,
	ops: readonly ProposedBlock[],
): BlueprintDoc {
	let current = doc;
	const read = new Set(ops.map((one) => one.uuid));
	for (const uuid of (doc.forms[formUuid]?.caseOperations ?? []).map(
		(one) => one.uuid,
	)) {
		if (!read.has(uuid)) continue;
		const operations = current.forms[formUuid]?.caseOperations ?? [];
		const operation = operations.find((one) => one.uuid === uuid);
		if (operation === undefined || operation.action === "own") continue;
		const condition = operation.condition;
		if (condition === undefined) continue;
		let guards: ReadonlySet<Uuid> | undefined;
		try {
			guards = caseOperationConditionalGuardUuids(current, formUuid).get(uuid);
		} catch (error) {
			rethrowWorkStop(error);
			guards = undefined;
		}
		const inherited = [...(guards ?? [])].flatMap((producer) => {
			const stated = operations.find((one) => one.uuid === producer)?.condition;
			return stated === undefined ? [] : clausesOf(stated);
		});
		if (inherited.length === 0) continue;
		const clauses = clausesOf(condition);
		if (
			clauses.length < inherited.length ||
			!inherited.every((clause, i) => sameJson(clause, clauses[i]))
		)
			continue;
		const rest = clauses.slice(inherited.length);
		current = withCandidate(current, (draft) => {
			const held = draft.forms[formUuid]?.caseOperations?.find(
				(one) => one.uuid === uuid,
			) as { condition?: Expression } | undefined;
			if (held === undefined) return;
			const [first, second, ...more] = rest;
			if (first === undefined) delete held.condition;
			else
				held.condition =
					second === undefined ? first : and(first, second, ...more);
		});
	}
	return current;
}

/**
 * `doc` with the own arm of a follow-up or close form whose menu selects
 * several cases, where the arm writes nothing. Its change is a Save to Case
 * block of each selected case, and one that writes nothing is no block at
 * all, so a reading finds none; the form holds it all the same, at the place
 * the plan gives it, under the key that place spells. `doc` itself where the
 * form is no such form or already holds its own arm.
 */
function withSeveralCaseOwn(
	ctx: ReadContext,
	doc: BlueprintDoc,
	form: DraftForm,
): BlueprintDoc {
	const stored = doc.forms[form.uuid];
	const module = ctx.draft.modules.find((one) => one.forms.includes(form));
	const held = module === undefined ? undefined : doc.modules[module.uuid];
	const caseType = held?.caseType;
	if (
		stored === undefined ||
		held === undefined ||
		caseType === undefined ||
		(stored.type !== "followup" && stored.type !== "close") ||
		caseSelectionCardinality(held) !== "multiple" ||
		(stored.caseOperations ?? []).some((one) => one.action === "own")
	)
		return doc;
	const takenIds = new Set<string>([
		...(stored.caseOperations ?? []).map((one) => one.id),
		...(doc.fieldOrder[form.uuid] ?? []).flatMap((uuid) => {
			const field = doc.fields[uuid];
			return field === undefined ? [] : [field.id];
		}),
	]);
	const id = ownCaseOperationId(caseType, takenIds);
	const own = (uuid: Uuid): CaseOperation => ({ uuid, id, action: "own" });
	// The plan places the arm by what it holds, never by its identity, so a
	// stand-in identity finds the place the minted one is keyed by.
	const planned = (() => {
		try {
			return planPlacements(
				withCandidate(doc, (draft) => {
					const one = draft.forms[form.uuid];
					if (one !== undefined)
						one.caseOperations = [
							own(form.uuid),
							...(one.caseOperations ?? []),
						] as typeof one.caseOperations;
				}),
				form.uuid,
			).placements.get(form.uuid)?.placement;
		} catch (error) {
			rethrowWorkStop(error);
			return undefined;
		}
	})();
	if (planned?.kind !== "save-to-case" || planned.repeat !== undefined)
		return doc;
	const uuid = ctx.accounting.identity(
		ctx.identities.claim(
			externalKey.caseOperation(
				form.xmlns,
				["save-to-case", [], planned.path],
				"own",
				0,
			),
			whereText(form.place),
		),
		form.place,
		"schema:Form.actions",
	);
	if (uuid === undefined) return doc;
	return withCandidate(doc, (draft) => {
		const one = draft.forms[form.uuid];
		if (one !== undefined)
			one.caseOperations = [
				{ ...own(uuid), placement: planned },
				...(one.caseOperations ?? []),
			] as typeof one.caseOperations;
	});
}

/**
 * `doc` with each target and link the reading took for the session's case
 * that reads the id a create of the form's Case Management has from its entry
 * (the case a registration opens, a basic subcase outside a repeat) naming
 * that create: the emitter prints such a create's id as its entry's datum
 * (`casePlacementPlan.ts::planFormCaseWire`'s `datums`), and the session's
 * case as the selected case's. `doc` itself where none does.
 */
function withBasicCreateTargets(
	doc: BlueprintDoc,
	formUuid: Uuid,
	ops: readonly ProposedBlock[],
): BlueprintDoc {
	let datums: readonly { readonly operationUuid: Uuid; readonly id: string }[];
	try {
		datums = planFormCaseWire(doc, formUuid).datums;
	} catch (error) {
		rethrowWorkStop(error);
		return doc;
	}
	if (datums.length === 0) return doc;
	const createOf = (text: string): Uuid | undefined =>
		datums.find((datum) =>
			sameXPathText(text, serializeForm(sessionDataRef(datum.id)), {
				ruleSet: "form",
			}),
		)?.operationUuid;
	const named = new Map<Uuid, { target?: Uuid; links: Map<string, Uuid> }>();
	for (const one of ops) {
		const target =
			one.target.kind === "session" ? createOf(one.target.text) : undefined;
		const links = new Map<string, Uuid>();
		for (const link of one.links)
			if (link.target?.kind === "session") {
				const create = createOf(link.target.text);
				if (create !== undefined) links.set(link.identifier, create);
			}
		if (target !== undefined || links.size > 0)
			named.set(one.uuid, { ...(target !== undefined && { target }), links });
	}
	if (named.size === 0) return doc;
	return withCandidate(doc, (draft) => {
		for (const operation of draft.forms[formUuid]?.caseOperations ?? []) {
			const read = named.get(operation.uuid);
			if (read === undefined) continue;
			const held = operation as {
				target?: { kind: string };
				links?: { identifier: string; target: unknown }[];
			};
			if (read.target !== undefined && held.target?.kind === "session")
				held.target = { kind: "op", opUuid: read.target } as { kind: string };
			for (const link of held.links ?? []) {
				const create = read.links.get(link.identifier);
				if (create !== undefined) link.target = { kind: "op", opUuid: create };
			}
		}
	});
}

/** The owner a new case holds (a create's, or a registration's own) where the stored one is the acting user's id. */
function withOwner(
	doc: BlueprintDoc,
	formUuid: Uuid,
	ops: readonly ProposedBlock[],
	choice: "acting-user",
): BlueprintDoc {
	return withCandidate(doc, (draft) => {
		const operations = draft.forms[formUuid]?.caseOperations ?? [];
		for (const one of ops) {
			if (one.target.kind !== "new" || one.owner?.kind !== "meta-user")
				continue;
			const operation = operations.find(
				(candidate) => candidate.uuid === one.uuid,
			);
			if (operation !== undefined)
				(operation as { owner?: Expression }).owner =
					choice === "acting-user" ? actingUser() : undefined;
		}
	});
}

/**
 * Pass 2 for one form: each accepted block's shape over the bound document
 * (test 2) and the emitter's block equal to the stored one (test 4), with
 * the reader's second candidate for an owner the stored block gives as the
 * acting user's id; then the own close read from a block of its own, over the
 * document those settled on. A block that fails is one finding at the block,
 * and an own close that fails the finding its reading names.
 */
export function settleSaveToCase(ctx: ReadContext, form: DraftForm): void {
	const reading = READINGS.get(form);
	if (ctx.doc !== undefined) {
		const several = withSeveralCaseOwn(ctx, ctx.doc, form);
		if (several !== ctx.doc) ctx.doc = several;
	}
	const doc = ctx.doc;
	if (reading === undefined) {
		judgeSaveReferences(ctx, form, []);
		return;
	}
	if (doc === undefined || doc.forms[form.uuid] === undefined) {
		judgeSaveReferences(ctx, form, reading.failed);
		return;
	}
	const failing =
		reading.proposals.length === 0
			? []
			: settleProposals(ctx, doc, form, reading);
	// A block a finding already stands at (a slot of it the expression stage
	// could not hold, which the emitter then prints otherwise) is that one
	// finding: the source's one cause.
	const claim = SAVE_TO_CASE_CLAIMS.outsideShape;
	for (const one of failing) {
		if (ctx.accounting.hasFindingAt(one.place)) continue;
		ctx.accounting.finding(claim, one.place);
		const xform = form.xform;
		if (xform !== null)
			for (const bind of laterBindsUnder(xform, one.block.path))
				xform.cursor.refuseSubtree(bind, claim, one.place);
	}
	const failed = [
		...reading.failed,
		...failing.map((one) => ({
			block: one.block,
			place: one.place,
			claim,
		})),
	];
	// The own close, over the document the blocks settled on. One whose
	// condition the expression stage could not hold has that slot's finding,
	// and the emitter would print it without the condition.
	const ownClose = reading.ownClose;
	const condition = reading.registrations.get("own-close");
	if (
		ownClose !== undefined &&
		(condition === undefined ||
			ctx.pending.outcome(condition.index).expression !== undefined) &&
		!ownCloseHolds(ctx, ctx.doc ?? doc, form, reading)
	) {
		// Where the form's case management is refused, the own case's close belongs to that
		// refusal: its one finding at the form is the cause, and no own close is read.
		const refused = refusedCaseManagement(form);
		if (refused === undefined)
			ctx.accounting.finding(SAVE_TO_CASE_CLAIMS.outsideShape, ownClose.place);
		failed.push({
			block: ownClose.block,
			place: refused === undefined ? ownClose.place : form.place,
			claim: refused ?? SAVE_TO_CASE_CLAIMS.outsideShape,
		});
	}
	const xform = form.xform;
	const settled = ctx.doc ?? doc;
	if (xform !== null) {
		const operations = settled.forms[form.uuid]?.caseOperations ?? [];
		const rootFields = fieldsOutsideRepeats(settled, form.uuid);
		for (const [index, operation] of operations.entries()) {
			const block = reading.proposals.find(
				(one) => one.uuid === operation.uuid,
			)?.block;
			if (block === undefined || failed.some((one) => one.block === block))
				continue;
			if (
				operation.placement?.kind === "save-to-case" &&
				(operation.placement.rawRename || operation.placement.noRenameGuard)
			)
				xform.cursor.within(
					{ element: block.element },
					SAVE_TO_CASE_CLAIMS.nativeRename,
					[MUG],
				);
			if (operation.action !== "update" && operation.action !== "create")
				continue;
			if (operation.action === "create") {
				if (
					operations
						.slice(0, index)
						.some(
							(close) =>
								close.action === "close" &&
								close.forEach === undefined &&
								close.target.kind === "expression" &&
								closeCommutesWithKeyedRepeat(close, operation, rootFields),
						)
				)
					xform.cursor.within(
						{ element: block.element },
						SAVE_TO_CASE_CLAIMS.keyedRepeatBesideClose,
						[MUG],
					);
				if (
					operation.typeExpression !== undefined ||
					operation.typeCalculation !== undefined
				)
					xform.cursor.within(
						{ element: block.element },
						SAVE_TO_CASE_CLAIMS.calculatedCreateType,
						[MUG],
					);
				if (operation.typeChoice?.keepPrimaryGuardLabel)
					xform.cursor.within(
						{ element: block.element },
						SAVE_TO_CASE_CLAIMS.chosenTypeWithPrimaryLabel,
						[MUG],
					);
				if (operation.target.kind !== "new") continue;
				const key = operation.target.idFrom;
				if (key !== undefined && operation.target.shareKeyAcrossRows)
					xform.cursor.within(
						{ element: block.element },
						settled.fields[key]?.kind === "int"
							? SAVE_TO_CASE_CLAIMS.sharedWholeNumberKey
							: SAVE_TO_CASE_CLAIMS.sharedOuterAnswerKey,
						[MUG],
					);
				continue;
			}
			if (
				operation.target.kind === "op" &&
				operation.placement?.kind === "save-to-case" &&
				operation.placement.editorCaseType !== undefined
			) {
				const editorType = operation.placement.editorCaseType;
				const producer = operation.target.opUuid;
				const precedingRetype = operations
					.slice(0, index)
					.find(
						(previous) =>
							previous.action === "update" &&
							previous.target.kind === "op" &&
							previous.target.opUuid === producer &&
							previous.caseType === editorType &&
							previous.retype === operation.caseType &&
							previous.condition === undefined &&
							previous.retypeCondition === undefined,
					);
				const plainRootWrite =
					precedingRetype !== undefined &&
					operation.action === "update" &&
					operation.forEach === undefined &&
					operation.condition === undefined &&
					operation.retype === undefined &&
					operation.retypeExpression === undefined &&
					operation.rename === undefined &&
					operation.owner === undefined &&
					operation.closeAfter !== true &&
					!operation.links?.length &&
					operation.writes?.length === 1 &&
					operation.writes[0].condition === undefined;
				xform.cursor.within(
					{ element: block.element },
					plainRootWrite
						? SAVE_TO_CASE_CLAIMS.retypedEditorLabel
						: SAVE_TO_CASE_CLAIMS.earlierCreateEditorLabel,
					[MUG],
				);
			}
			if (operation.retype === undefined) continue;
			const plan = planCaseRetype(
				settled,
				operation.caseType,
				operation.retype,
			);
			if (plan.wirePortable && plan.textChoiceInterchanges.length > 0)
				xform.cursor.within(
					{ element: block.element },
					SAVE_TO_CASE_CLAIMS.textOrChoiceRetype,
					[MUG],
				);
			if (plan.wirePortable && plan.textKeptOnNumbers.length > 0)
				xform.cursor.within(
					{ element: block.element },
					SAVE_TO_CASE_CLAIMS.retainedNumericText,
					[MUG],
				);
			if (plan.wirePortable && plan.textKeptOnDates.length > 0)
				xform.cursor.within(
					{ element: block.element },
					SAVE_TO_CASE_CLAIMS.retainedDateText,
					[MUG],
				);
			if (plan.wirePortable && plan.datesKeptAsText.length > 0)
				xform.cursor.within(
					{ element: block.element },
					SAVE_TO_CASE_CLAIMS.dateRetype,
					[MUG],
				);
			else if (operation.target.kind === "op") {
				const producerUuid = operation.target.opUuid;
				const producer = operations.find((one) => one.uuid === producerUuid);
				const overwrite = dateRetypeOverwrite(
					settled,
					form.uuid,
					operation,
					producer,
					plan,
				);
				if (overwrite !== undefined)
					xform.cursor.within(
						{ element: block.element },
						overwrite.mayBeEmpty
							? SAVE_TO_CASE_CLAIMS.optionalDateRetype
							: SAVE_TO_CASE_CLAIMS.requiredDateRetype,
						[MUG],
					);
				else if (plan.conversions.length > 0)
					xform.cursor.within(
						{ element: block.element },
						SAVE_TO_CASE_CLAIMS.retypeAcrossDeclarations,
						[MUG],
					);
			} else if (plan.conversions.length > 0) {
				xform.cursor.within(
					{ element: block.element },
					SAVE_TO_CASE_CLAIMS.retypeAcrossDeclarations,
					[MUG],
				);
			}
		}
	}
	REFUSED_BLOCKS.set(
		form,
		failed.map((one) => one.block),
	);
	// The stored `save` map is judged once every block is: a form whose block
	// is outside Nova's shape has that finding alone.
	judgeSaveReferences(ctx, form, failed);
}

/** The blocks of each form the reading refuses, once `settleSaveToCase` has
 *  judged them. */
const REFUSED_BLOCKS = new WeakMap<DraftForm, readonly ReadSaveToCaseBlock[]>();

/** The case name and fixed text column rows of a block, by their key under it. */
const SCALAR_ROW_KEYS = [
	"case/create/case_name",
	"case/update/case_name",
	"case/update/external_id",
	"case/update/location_id",
	"case/update/hq_user_id",
] as const;

/**
 * The questions whose answer a block of `form` the reading refuses saves as a
 * case's name or external id. Each such question carries that block's scalar
 * check in its constraint where Nova printed the block
 * (`caseScalarTextGuard.ts::caseScalarTextGuards`), which the document the
 * reading proposes leaves out with the block: the check stands under the
 * block's finding (`index.ts::settleScalarChecks`).
 */
export function scalarFieldsOfRefusedBlocks(
	form: DraftForm,
): ReadonlySet<DraftField> {
	const xform = form.xform;
	const out = new Set<DraftField>();
	if (xform === null) return out;
	const root = xform.parsed.dataRoot.name;
	for (const block of REFUSED_BLOCKS.get(form) ?? []) {
		const binds = bindsUnder(xform, block.path);
		for (const key of SCALAR_ROW_KEYS) {
			const text = binds.get(key)?.attribs.calculate;
			if (text === undefined) continue;
			const context = [...block.path, ...key.split("/")];
			// The question itself, or the one whose trimmed value it reads.
			const sibling = generatedSiblingOf(xform, text, context);
			const node = parse(untrimmed(text).text);
			const path =
				node === undefined
					? undefined
					: resolveContextPath(node, context, root);
			const field =
				sibling?.purpose === "trimmed"
					? sibling.field
					: path === undefined
						? undefined
						: fieldAt(xform, path);
			if (field !== undefined) out.add(field);
		}
	}
	return out;
}

/**
 * Tests 2 and 4 for `form`'s proposals over `doc`, with the reader's second
 * candidate for an owner the stored block gives as the acting user's id and
 * its second order; the proposals that fail on the candidate kept, which
 * `ctx.doc` becomes.
 */
function settleProposals(
	ctx: ReadContext,
	doc: BlueprintDoc,
	form: DraftForm,
	reading: FormBlocks,
): ProposedBlock[] {
	// Each id the session holds for a create of the form's Case Management
	// read as that create, then each condition apart from those it inherits.
	const own = withoutInheritedConditions(
		withBasicCreateTargets(doc, form.uuid, reading.proposals),
		form.uuid,
		reading.proposals,
	);
	if (own !== doc) ctx.doc = own;
	let failing = blocksHold(ctx, own, form, reading);
	const owners = failing.filter(
		(one) => one.target.kind === "new" && one.owner?.kind === "meta-user",
	);
	if (owners.length > 0) {
		const candidate = withOwner(own, form.uuid, owners, "acting-user");
		const second = blocksHold(ctx, candidate, form, reading);
		if (second.length < failing.length) {
			ctx.doc = candidate;
			failing = second;
		}
	}
	// The second order: each block's operation directly after the operation
	// its target names, where document order is not the one the emitter takes.
	if (failing.length > 0 && ctx.doc !== undefined) {
		const candidate = withTargetOrder(ctx.doc, form.uuid);
		if (candidate !== ctx.doc) {
			const second = blocksHold(ctx, candidate, form, reading);
			if (second.length < failing.length) {
				ctx.doc = candidate;
				failing = second;
			}
		}
	}
	return failing;
}

/** Whether a write's value is a question's answer as it is, which the own
 *  arm's row leads with the question's presence and an update's does not. */
function writesAnswerAsIs(
	doc: BlueprintDoc,
	write: CaseOperationWrite,
): boolean {
	const value = caseWriteCalendarDayRead(doc, write.value) ?? write.value;
	return (
		value.kind === "term" &&
		((value.term.kind === "field" &&
			value.term.filters === undefined &&
			value.term.role === undefined) ||
			value.term.kind === "capture-link")
	);
}

/** The facts of an update of the session's case the own arm built from it
 *  holds (`updateBesideBareOwnAsOwnArm`): its identity, the case it changes,
 *  its rename as the arm's name, its owner, attribution, writes, links and
 *  place; and in a follow-up, its close and the close's condition, which
 *  make the form a close form. An update stating any other fact (a
 *  condition, a type change, a rename's condition or its only-if-changed rule, a repeat) is
 *  no member of the row, whatever guards it prints. */
const UPDATE_FACTS_AN_OWN_ARM_HOLDS: ReadonlySet<string> = new Set([
	"uuid",
	"id",
	"action",
	"caseType",
	"target",
	"rename",
	"owner",
	"modifiedAt",
	"modifiedBy",
	"writes",
	"links",
	"placement",
]);

/**
 * The reader's canonical choice between an update of the session's case
 * beside a form's own arm that changes nothing, and that form's own arm in a
 * block. In a follow-up or close form of a menu that chooses one case, the
 * update prints the block `nova_operations/<id>` beside the basic block of
 * the own arm, which writes nothing; where the update's id is the one a
 * reading gives that bare own arm (its menu's case type's), it writes no
 * answer as it is, and it takes the guards the own arm would, the own arm
 * in a block of that name prints the same bytes, and the reader reads it
 * (`readSaveToCaseBlocks`, `ownCandidate`). `doc` with each such update made
 * the form's own arm, in its place and under the UUID a reading of that place
 * mints for it (an operation's external key spells its action, so the key the
 * update held is no key of the reading), a follow-up whose update closes its
 * case made the close form the reading gives; `doc` itself where no form holds
 * one.
 */
export function updateBesideBareOwnAsOwnArm(doc: BlueprintDoc): BlueprintDoc {
	const changes: {
		formUuid: Uuid;
		own: Uuid;
		update: CaseOperation & { action: "update" };
	}[] = [];
	for (const [formUuid, form] of Object.entries(doc.forms) as [
		Uuid,
		BlueprintDoc["forms"][Uuid],
	][]) {
		if (form.type !== "followup" && form.type !== "close") continue;
		const moduleUuid = moduleUuidOfForm(doc, formUuid);
		const held = moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
		const caseType = held?.caseType;
		if (
			held === undefined ||
			caseType === undefined ||
			caseSelectionCardinality(held) === "multiple"
		)
			continue;
		const operations = form.caseOperations ?? [];
		const own = operations.find((one) => one.action === "own");
		if (
			own === undefined ||
			(own.writes ?? []).length > 0 ||
			own.name !== undefined ||
			own.owner !== undefined ||
			(own.links ?? []).length > 0
		)
			continue;
		const { placements } = planPlacements(doc, formUuid);
		if (placements.get(own.uuid)?.placement.kind !== "basic") continue;
		const bareOwnId = ownCaseOperationId(caseType, new Set());
		const update = operations.find(
			(one): one is CaseOperation & { action: "update" } => {
				if (
					one.action !== "update" ||
					one.id !== bareOwnId ||
					one.target.kind !== "session" ||
					one.caseType !== caseType ||
					Object.entries(one).some(
						([key, value]) =>
							value !== undefined &&
							!UPDATE_FACTS_AN_OWN_ARM_HOLDS.has(key) &&
							// A follow-up's own arm in a block that closes its case is a
							// close form's (`readSaveToCaseBlocks`).
							!(
								form.type === "followup" &&
								(key === "closeAfter" ||
									(key === "closeCondition" && one.closeAfter === true))
							),
					) ||
					(one.writes ?? []).some((write) => writesAnswerAsIs(doc, write))
				)
					return false;
				const placement = placements.get(one.uuid)?.placement;
				if (
					placement?.kind !== "save-to-case" ||
					hasIndependentGuardType(placement) ||
					placement.repeat !== undefined ||
					placement.path.join("/") !== `nova_operations/${one.id}`
				)
					return false;
				const asOwn = {
					uuid: one.uuid,
					id: one.id,
					action: "own",
					...(one.rename !== undefined && { name: one.rename }),
					...(one.owner !== undefined && { owner: one.owner }),
					...(one.modifiedAt !== undefined && { modifiedAt: one.modifiedAt }),
					...(one.modifiedBy !== undefined && { modifiedBy: one.modifiedBy }),
					...(one.writes !== undefined && { writes: one.writes }),
					...(one.links !== undefined && { links: one.links }),
				} as CaseOperation;
				return sameKinds(operationGuardKinds(one), operationGuardKinds(asOwn));
			},
		);
		if (update !== undefined) changes.push({ formUuid, own: own.uuid, update });
	}
	if (changes.length === 0) return doc;
	const converted = withCandidate(doc, (draft) => {
		for (const { formUuid, own, update } of changes) {
			const form = draft.forms[formUuid];
			if (form?.caseOperations === undefined) continue;
			const arm = {
				uuid: update.uuid,
				id: update.id,
				action: "own",
				...(update.rename !== undefined && { name: update.rename }),
				...(update.owner !== undefined && { owner: update.owner }),
				...(update.modifiedAt !== undefined && {
					modifiedAt: update.modifiedAt,
				}),
				...(update.modifiedBy !== undefined && {
					modifiedBy: update.modifiedBy,
				}),
				...(update.writes !== undefined && { writes: update.writes }),
				...(update.links !== undefined && { links: update.links }),
				...(update.placement !== undefined && { placement: update.placement }),
			} as CaseOperation;
			form.caseOperations = [
				arm,
				...form.caseOperations.filter(
					(one) => one.uuid !== own && one.uuid !== update.uuid,
				),
			] as typeof form.caseOperations;
			if (update.closeAfter === true) {
				form.type = "close";
				if (update.closeCondition !== undefined)
					form.closeCondition = update.closeCondition;
			}
		}
	});
	// The own arm takes the UUID a reading gives its block's key, which `doc`
	// does not hold (`identityMap.ts::reReadUuidOf`).
	const reRead = reReadUuidOf(doc, DERIVED_WIRE_IDENTITY);
	const keyOf = new Map(
		externalIdentityMap(converted, DERIVED_WIRE_IDENTITY).map((entry) => [
			entry.uuid,
			entry,
		]),
	);
	return withCandidate(converted, (draft) => {
		for (const { formUuid, update } of changes) {
			const arm = draft.forms[formUuid]?.caseOperations?.find(
				(one) => one.uuid === update.uuid,
			);
			const entry = keyOf.get(update.uuid);
			if (arm === undefined || entry === undefined) continue;
			arm.uuid = reRead(entry);
		}
	});
}
