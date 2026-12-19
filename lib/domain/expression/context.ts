import {
	advancedEntryActions,
	advancedUpdateSources,
	entryOperationCaseType,
	formCaseSelections,
	menuEntriesAreAdvanced,
	usesBasicOwnSlot,
} from "../advancedEntryDatums";
import { ancestorWalk } from "../advancedModule";
import {
	answerOver,
	answerOverBy,
	documentAnswer,
	documentAnswerBy,
	isKeptAnswer,
	partAnswer,
	partAnswerBy,
	partsAnswer,
} from "../answers";
import {
	basicCaseSlots,
	basicCreatedNameCalendarDay,
	basicOwnNameCalendarDay,
	basicWorkerAction,
	caseSlotFacts,
	needsCaseBlock,
	registrationMintsOwnCaseId,
} from "../basicCaseSlots";
import type { BlueprintDoc, CaseType } from "../blueprint";
import { caseListLookupCountSource } from "../caseListLookupCount";
import type { CasePropertyDataType } from "../casePropertyTypes";
import { caseScalarTextSiblings } from "../caseScalarTextGuard";
import {
	possibleCaseOperationWriteTypes,
	severalTypesOfBlockWrites,
	textHeldBesideNumber,
	textHoldDeclaration,
} from "../caseTypeFormula";
import {
	caseDataTypeForFieldKind,
	casePropertyIn,
	caseRefAcceptMap,
	reachableCaseTypes,
	toReachableIndex,
} from "../caseTypes";
import {
	basicOwnUpdate,
	caseNameCalendarDayRead,
	caseWriteCalendarDayRead,
	caseWriteValueField,
	type FieldCaseWriteView,
	formCaseWriteViews,
	isViewAt,
	rawCaseFacetSlot,
	savesFormattedInstant,
} from "../caseWriteViews";
import { detailConditionFixtures, detailTabForColumn } from "../detailTabs";
import {
	detailEntrySupplies,
	type EntryDatumSupplies,
	entryDatumSupplies,
	formLinkTargetSupplies,
	loadedSearchModules,
	sharedFormDatumSupplies,
} from "../entryDatumSupplies";
import { formOfField } from "../fieldForm";
import type { SelectOption } from "../fields";
import { fieldValueType, writesMoment } from "../fieldValueType";
import { resolveFormLinkTarget } from "../formLinkTargets";
import {
	CASE_LOADING_FORM_TYPES,
	type CaseOperation,
	type CaseOperationWrite,
	caseOperationRunsPerSelectedCase,
	caseWriteKeyOf,
	type Form,
	loadUpdateKey,
	operationCaseType,
	orderedCaseOperations,
	sameCaseWriteKey,
	writesFixedTextColumn,
} from "../forms";
import { menuWithInheritedCaseSettings } from "../listedForms";
import type { TranslationUnitId } from "../localization";
import type {
	LookupColumnId,
	LookupMemberId,
	LookupTableId,
} from "../lookupIds";
import { readColumnId } from "../lookupRead";
import {
	afterEmptySearchRegistrationFormOf,
	caseListsOffering,
} from "../menuForms";
import { formRouteBeforeCase } from "../menuScreens";
import {
	caseSelectionCardinality,
	effectiveCaseSearchConfig,
	moduleFormsReadSearch,
	moduleOwnFormsReadSearch,
	parentPathSearchRequestKey,
	projectSearchOf,
	requestedRecordTypes,
	SEARCH_INPUT_TYPE_DEFAULT_EXPECTED_TYPES,
	type SearchInputDef,
	searchInputRequestKey,
	searchInputRuntimeValueType,
	searchPromptStartingExpression,
} from "../modules";
import {
	type LocationProperty,
	locationPropertiesOf,
	type OrganizationLevel,
	organizationLevelsOf,
} from "../organization";
import { declaredPlatforms, type Platform } from "../platforms";
import { proseText } from "../prose";
import { searchSupplierAddresses } from "../referenceNames";
import {
	expressionSlotKey,
	expressionSlotValues,
	FIELD_REFERENCE_SLOTS,
	type FieldReferenceSlot,
	FORM_REFERENCE_SLOTS,
	type FormReferenceSlot,
} from "../referenceSlots";
import {
	CASE_DEVICE_NAME_PROPERTY,
	CASE_OPENED_DAY_PROPERTY,
	isFacetWriteThroughIndex,
	isSavedCaseMetadataWrite,
	STANDARD_CASE_LIST_PROPERTY_DATA_TYPES,
	standardCasePropertyDisplayLabel,
} from "../standardCaseProperties";
import { formTranslationUnits } from "../translationUnits";
import { userPropertySlugsByUuid } from "../users";
import type { Uuid } from "../uuid";
import { formField, term } from "./builders";
import { expressionChildren } from "./children";
import { fixedChoiceText } from "./choiceValue";
import type { FormNodeGraph } from "./formNodes";
import {
	type FormStructure,
	type FormStructureField,
	formStructure,
} from "./formStructure";
import { type ExpressionInference, inferExpressionTypes } from "./inference";
import { EMPTY_LOOKUP_TYPES, isLookupTypeSnapshot } from "./lookupTypes";
import {
	type RuleSet,
	readsCurrentSearchAnswers,
	type SlotProfile,
	slotProfile,
} from "./profiles";
import { resolveRelationDestination } from "./relationDestination";
import { simplifyForEmission } from "./simplify";
import type { Held, ScalarHeld, ScalarType } from "./typeChecker";
import { expressionRowScope } from "./typeChecker";
import {
	datumRefKey,
	type Expression,
	type FieldExpressionSlotRef,
	type FormCaseEffectRef,
	type FormExpressionSlotRef,
	type FormFieldRef,
	type FormNodeRef,
	formReadNode,
	isExpression,
	isQueriedChoiceSlot,
	isSearchChoiceSlot,
	type SlotContextRef,
} from "./types";

export type LookupTypeIndex = ReadonlyMap<
	LookupTableId,
	ReadonlyMap<string, CasePropertyDataType>
>;
/** Names for parsing and wire projection; no table rows or persistence layer. */
export type LookupDefinitionIndex = ReadonlyMap<
	LookupTableId,
	{
		readonly id: LookupTableId;
		readonly name: string;
		readonly tag: string;
		readonly attributes?: readonly {
			readonly id: LookupMemberId;
			readonly wireName: string;
			readonly label: string;
		}[];
		readonly columns: readonly {
			readonly repeated?: true;
			readonly properties?: readonly {
				readonly id: LookupMemberId;
				readonly wireName: string;
				readonly label: string;
			}[];
			readonly id: LookupColumnId;
			readonly wireName: string;
			readonly label: string;
			readonly dataType: CasePropertyDataType;
		}[];
	}
>;
export interface SearchInputDecl {
	readonly matchingOnly?: true;
	readonly supplier?: Uuid;
	readonly supplierId?: string;
	readonly uuid: Uuid;
	readonly name: string;
	readonly wireName?: string;
	readonly data_type?: CasePropertyDataType;
}

type CaseListMember = { readonly uuid?: Uuid };

/** Slot addresses name the member by identity. Keep the first occurrence,
 * including while the reader is still judging a menu's declarations.
 * Ask only about the collection the slot actually reads. */
const memberPositions = partAnswer(
	"case list member positions",
	(members: readonly CaseListMember[]) => {
		const positions = new Map<Uuid, number>();
		for (const [index, { uuid }] of members.entries())
			if (uuid !== undefined && !positions.has(uuid))
				positions.set(uuid, index);
		return positions;
	},
	{ heldWhileDeriving: true },
);

export function caseListMemberPosition(
	members: readonly CaseListMember[] | undefined,
	uuid: Uuid,
) {
	if (!members?.length) return undefined;
	if (members.length === 1) return members[0].uuid === uuid ? 0 : undefined;
	return memberPositions(members).get(uuid);
}

export function caseListMemberOf<T extends CaseListMember>(
	members: readonly T[] | undefined,
	uuid: Uuid,
) {
	const index = caseListMemberPosition(members, uuid);
	return index === undefined ? undefined : members?.[index];
}

const savedDetailRows = partAnswerBy(
	"Records tab row scope",
	(context: ExpressionContext) => context,
	(rows: Expression, context: ExpressionContext) =>
		expressionRowScope(rows, context),
);

/** All the columns of a data tab ask about the same query. Its answer
 * depends on the tab's supplies as well as the actual expression, which
 * a proposed column layout can provide separately from the saved menu. */
export function detailRecordsScope(
	rows: Expression,
	context: ExpressionContext,
) {
	return isKeptAnswer(context)
		? savedDetailRows(rows, context)
		: expressionRowScope(rows, context);
}

/** Search Results and companion lookups address a submitted prompt by
 * its request key. Ordinary Search expressions have their own catalog. */
const submittedSearchInputs = partAnswer(
	"submitted Search fields",
	(inputs: readonly SearchInputDef[]) =>
		inputs.map((input) => ({
			uuid: input.uuid,
			name: input.name,
			wireName: searchInputRequestKey(input),
			data_type: searchInputRuntimeValueType(input),
		})),
	{ heldWhileDeriving: true },
);

/** A completed inline query has its own answer instance. Only the names
 * present on every route to this Search remain addressable. The current
 * query replaces a prior instance with the same storage name. */
export const earlierSearchInputs = documentAnswerBy(
	"earlier Search inputs",
	(moduleUuid: Uuid) => moduleUuid,
	(doc: BlueprintDoc, moduleUuid: Uuid) => {
		const module = doc.modules[moduleUuid];
		if (!module) return undefined;
		const supplies = entryDatumSupplies(doc, {
			kind: "search",
			module: moduleUuid,
		});
		const loaded = loadedSearchModules(supplies);
		if (!loaded.length) return undefined;
		const ownName = moduleFormsReadSearch(module)
			? (module.searchResultsName ?? "inline")
			: undefined;
		const suppliers = new Map(
			loaded.flatMap((supplier) => {
				const name = doc.modules[supplier].searchResultsName ?? "inline";
				return name === ownName ? [] : [[supplier, name] as const];
			}),
		);
		if (!suppliers.size) return undefined;
		const addresses = searchSupplierAddresses(doc.modules);
		const inputs = [...suppliers.keys()].flatMap((supplier) =>
			(doc.modules[supplier].caseListConfig?.searchInputs ?? []).map(
				(input): SearchInputDecl => ({
					uuid: input.uuid,
					name: input.name,
					supplier,
					supplierId: addresses.get(supplier),
					data_type: searchInputRuntimeValueType(input),
					...(parentPathSearchRequestKey(input) !== undefined && {
						matchingOnly: true as const,
					}),
				}),
			),
		);
		return { suppliers, inputs };
	},
);

const suppliedInputs = partAnswerBy(
	"inputs available during Search",
	(earlier: readonly SearchInputDecl[]) => [earlier],
	(
		current: readonly SearchInputDecl[],
		earlier: readonly SearchInputDecl[],
	) => [...current, ...earlier],
	{ heldWhileDeriving: true },
);

export function searchInputsInScope(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	current: readonly SearchInputDecl[],
): readonly SearchInputDecl[] {
	const earlier = earlierSearchInputs(doc, moduleUuid);
	return earlier?.inputs.length
		? suppliedInputs(current, earlier.inputs)
		: current;
}

/** Whether the question can evaluate any of its three projection paths.
 * A row ruled out by a predicate never supplies a label, code or sort key. */
export function choiceRowsAlwaysEmpty(ctx: ExpressionContext): boolean {
	if (
		ctx.slot.entity !== "field" ||
		ctx.slot.slot === "choice_rows" ||
		!isQueriedChoiceSlot(ctx.slot.slot)
	)
		return false;
	const source = ctx.form?.expressionAt({
		entity: "field",
		uuid: ctx.slot.uuid,
		slot: "choice_rows",
	});
	if (
		source?.kind !== "cases" &&
		source?.kind !== "locations" &&
		source?.kind !== "table-rows" &&
		source?.kind !== "worker-groups" &&
		source?.kind !== "filtered-nodes"
	)
		return false;
	return source.where.some((p) => {
		const simplified = simplifyForEmission(p);
		return (
			simplified.kind === "match-none" ||
			(simplified.kind === "term" &&
				simplified.term.kind === "literal" &&
				(simplified.term.value === false ||
					(typeof simplified.term.value === "number" &&
						simplified.term.value < 1)))
		);
	});
}
/** Predicates select a subset of the same XML nodes, including their attributes. */
export function projectedNodeKind(
	source: Expression,
):
	| "link"
	| "group-detail"
	| "value"
	| "lookup-count"
	| "lookup-value"
	| "search-field"
	| "session-context" {
	while (source.kind === "filtered-nodes") source = source.of;
	if (source.kind === "case-list-lookup-counts")
		return source.includesOpeningValue ? "lookup-value" : "lookup-count";
	const leaf =
		source.kind === "project"
			? source.value
			: source.kind === "term"
				? source.term
				: undefined;
	if (
		leaf?.kind === "case-index" ||
		(leaf?.kind === "restored-links" && !leaf.detail)
	)
		return "link";
	if (
		leaf?.kind === "worker-group-field" &&
		typeof leaf.field === "object" &&
		leaf.field.detail === "value"
	)
		return "group-detail";
	if (leaf?.kind === "input" || leaf?.kind === "search-field-nodes")
		return "search-field";
	if (leaf?.kind === "session-context-nodes") return "session-context";
	return "value";
}
/** The lookup row and value that supplied a projected node. A table
 * attribute has no value details of its own, but still has a parent row. */
function projectedTableColumn(source: Expression) {
	while (source.kind === "filtered-nodes") source = source.of;
	const leaf =
		source.kind === "project"
			? source.value
			: source.kind === "term"
				? source.term
				: undefined;
	if (leaf?.kind !== "table-column") return undefined;
	const read = leaf.columnId;
	const valueDetail =
		typeof read !== "string" &&
		"propertyId" in read &&
		read.propertyId !== undefined;
	return {
		tableId: leaf.tableId,
		columnId: valueDetail ? undefined : readColumnId(read),
		parentRowDepth: valueDetail ? (2 as const) : (1 as const),
	};
}

function projectedRestoredCase(source: Expression): boolean {
	while (source.kind === "filtered-nodes") source = source.of;
	return (
		source.kind === "project" &&
		source.of.kind === "cases" &&
		source.of.source === "casedb" &&
		(source.value.kind === "restored-property" ||
			source.value.kind === "case-row-type" ||
			(source.value.kind === "prop" && source.value.via === undefined))
	);
}

export function isOpeningValueRead(expression: Expression): boolean {
	while (expression.kind === "filtered-nodes") expression = expression.of;
	return (
		expression.kind === "term" &&
		expression.term.kind === "session-datum" &&
		expression.term.datum.kind === "entry-value"
	);
}

export function withProjectedNode(
	ctx: ExpressionContext,
	source: Expression,
): ExpressionContext {
	return {
		...ctx,
		rows: [],
		contextNode: undefined,
		inRecordPredicate: true,
		projectedNode: projectedNodeKind(source),
		projectedLookupColumn: projectedTableColumn(source),
		projectedRestoredCase: projectedRestoredCase(source),
	};
}

export interface CaseRowScope {
	readonly kind: "case";
	readonly root: "casedb" | "results" | "results:inline";
	readonly caseType?: string;
}
export type RowScope =
	| CaseRowScope
	| {
			readonly kind: "table";
			readonly root: "table";
			readonly tableId: LookupTableId;
			readonly capturedCase?: CaseRowScope;
	  }
	| { readonly kind: "location"; readonly root: "locations" }
	| { readonly kind: "worker-group"; readonly root: "worker-groups" }
	| { readonly kind: "repeat"; readonly root: "form"; readonly repeat: Uuid };
/** The per-document facts the checker reads. Inference supplies `caseTypes`,
 * `writerOpinions`, `hiddenTypes`, `submittedOutputs`, `hiddenHeld` and
 * `clockLost`. The rest are read from the document as authored. */
export interface ExpressionFacts {
	/** The effective catalog, standard properties included. */
	readonly caseTypes: readonly CaseType[];
	/** Absent while resolving the writers themselves. */
	readonly writerOpinions?: ExpressionInference["writerOpinions"];
	/** A Hidden Value's data type; absent is unknown. */
	readonly hiddenTypes: ReadonlyMap<Uuid, CasePropertyDataType>;
	/** Each Hidden Value's individual results, available after inference settles.
	 * A subsequent assignment cannot rely on the first destination's type. */
	readonly submittedOutputs?: ExpressionInference["submittedOutputs"];
	/** What Core holds for a Hidden Value, from its bind, its source slot and
	 * its result (`Recalculate.java::wrapData`, `SetValueAction.java::processAction`). */
	readonly hiddenHeld: ReadonlyMap<Uuid, ScalarHeld>;
	/** Hidden Values whose date and time may have lost its clock. */
	readonly clockLost: ReadonlySet<Uuid>;
	readonly options: ReadonlyMap<Uuid, readonly SelectOption[]>;
	readonly userPropertySlugs: ReadonlyMap<Uuid, string>;
	readonly organizationLevels: Readonly<Record<string, OrganizationLevel>>;
	readonly locationProperties: ReadonlyMap<Uuid, LocationProperty>;
	readonly moduleCaseTypes: ReadonlyMap<Uuid, string>;
	readonly moduleSearchRecordTypes?: ReadonlyMap<Uuid, readonly string[]>;
	readonly projectSearchMenus?: ReadonlySet<Uuid>;
	readonly moduleUuids: ReadonlySet<Uuid>;
	readonly operationCaseTypes: ReadonlyMap<Uuid, string>;
	readonly moduleSearchInputs: ReadonlyMap<Uuid, readonly SearchInputDecl[]>;
}
export interface FormExpressionFacts extends FormStructure {
	/** The expression that supplies the node's value before it is read by
	 * another calculation, checked with the producer's own slot rules. */
	calculatedSource?(
		node: FormNodeRef,
		lookupTables: LookupTypeIndex,
	):
		| {
				value: Expression;
				context: ExpressionContext;
				formatsInstant?: boolean;
				castsDateToText?: boolean;
		  }
		| undefined;
	readonly fields: ReadonlyMap<
		Uuid,
		FormStructureField & {
			readonly type: CasePropertyDataType | undefined;
			readonly held: Held;
			readonly repeats: readonly Uuid[];
		}
	>;
	readonly readableCaseTypes: ReadonlyMap<string, ReadonlySet<string>>;
	/** A form may load several cases of the same type or choose from the
	 * same menu twice. Each ID belongs to its particular entry step. */
	readonly selectionCaseType: (selection: Uuid) => string | undefined;
	/** Each ancestor type the form reads across a hop no one index name
	 * walks for every case the app links (`advancedModule.ts::ancestorWalk`),
	 * with the first such hop: a read of that type walks one name and reads
	 * blank for the cases linked under another, or a case other than the one
	 * a worker chose. */
	readonly ancestorHopsUnresolved: ReadonlyMap<string, AncestorHopUnresolved>;
	/** False on a registration whose entry gives the case it creates no
	 * session value (its change is a Save to Case block,
	 * `basicCaseSlots.ts::registrationMintsOwnCaseId`): no read of that case
	 * or the cases above it has an id to start from. True on every other
	 * form. */
	readonly ownCaseIdMinted: boolean;
	readonly searchInputs: readonly SearchInputDecl[];
	/** Whether the form is its module's `after-empty-search` registration form
	 * (`menuForms.ts::afterEmptySearchRegistrationFormOf`), which opens from
	 * Results after a search found nothing and carries the Search answers. */
	readonly caseListRegistrationForm: boolean;
	/** A second list can open the same hidden form without running its owning menu's search. */
	readonly opensFromAnotherList?: boolean;
	/** Whether the form's menu has its forms read the search, so its forms
	 * open after the inline query that keeps the Search answers
	 * (`search-input:results:inline`). */
	readonly formsReadSearchModule: boolean;
	readonly searchResultsName?: string;
	/** The menus whose query steps are in this form's entry, by their current authored names. */
	readonly searchSuppliers?: readonly { module: Uuid; resultsName?: string }[];
	/** Whether a translation unit this form's questions or choices own shows
	 * an answer in some language (`translationUnits.ts::formTranslationUnits`).
	 * Asked only by a `jr:itext` or `jr:choice-name` read, so a form with none
	 * never builds the document's translation-unit snapshot. */
	readonly unitShowsAnswer: (unitId: TranslationUnitId) => boolean;
}
/** A hop from `childType` to its catalog parent `parentType` that the app
 * links under `identifiers`, with no one of them on every case it links
 * (`no-name`), or with `child-name`'s `identifier`, the one name its child
 * links use and so the one a parent selection lists a case under, missing
 * from some (`advancedModule.ts::ancestorWalk`). */
export interface AncestorHopUnresolved {
	readonly childType: string;
	readonly parentType: string;
	readonly identifiers: readonly string[];
	readonly why:
		| { readonly kind: "different-choices" }
		| { readonly kind: "no-name" }
		| { readonly kind: "child-name"; readonly identifier: string };
}
/** The ancestor types a form of `moduleCaseType` reads across a hop no one
 * index name walks, each with the first such hop below it. */
function ancestorHopsUnresolvedOf(
	doc: BlueprintDoc,
	moduleCaseType: string | undefined,
	caseTypes: readonly CaseType[],
): ReadonlyMap<string, AncestorHopUnresolved> {
	const result = new Map<string, AncestorHopUnresolved>();
	let below: string | undefined;
	let unresolved: AncestorHopUnresolved | undefined;
	for (const type of reachableCaseTypes(moduleCaseType, caseTypes)) {
		if (below !== undefined && unresolved === undefined) {
			const walk = ancestorWalk(doc, below, type.name);
			if (walk.kind === "several")
				unresolved = {
					childType: below,
					parentType: type.name,
					identifiers: walk.identifiers,
					why: walk.why,
				};
		}
		if (unresolved !== undefined) result.set(type.name, unresolved);
		below = type.name;
	}
	return result;
}
/** Children of one parent in the running form. A generated sibling with
 * no expression identity still occupies a position in a wildcard read. */
export interface FormChild {
	readonly name: string;
	readonly node?: FormNodeRef;
	/** A generated leaf without an addressable identity can still have
	 * a typed bind, such as the count behind a question's validation. */
	readonly held?: "number" | "date" | "boolean";
	readonly attribute?: boolean;
	readonly repeated?: boolean;
}

/** The actual slot stays fixed while rows and the lexical form node rebind. */
export interface ExpressionContext {
	/** A visible inline control reached on every Web Apps opening. */
	readonly alwaysPresentedStartingChoice?: true;
	/** The form initializes this choice at entry, including if it is invisible. */
	readonly initializesChoiceOnEntry?: true;
	/** A list-owned expression reads this menu’s named inline query. */
	readonly searchResultsName?: string;
	/** Completed inline queries whose answers remain visible on this Search. */
	readonly searchChoiceSuppliers?: ReadonlyMap<Uuid, string>;
	/** Core can evaluate this validation while initializing the Search. */
	readonly validatesOnSearchOpening?: true;
	/** The query instance a companion formula can read when its result list is open. */
	readonly companionSearchStorage?: "results" | `results:${string}`;
	readonly projectedNode?: ReturnType<typeof projectedNodeKind>;
	readonly projectedLookupColumn?: ReturnType<typeof projectedTableColumn>;
	readonly projectedRestoredCase?: boolean;
	readonly slot: SlotContextRef;
	readonly ruleSet: RuleSet;
	readonly profile: SlotProfile;
	readonly facts: ExpressionFacts;
	readonly form?: FormExpressionFacts;
	/** The supplied form projection, for nodes present only in a native build. */
	readonly formNodeGraph?: FormNodeGraph;
	/** The ordered children behind a wildcard, resolved only if a selection
	 * reads them. Separate siblings can have the same generated path. */
	readonly formChildren?: (
		parent: FormNodeRef,
	) => readonly (readonly FormChild[])[];
	readonly sourceNode?: FormNodeRef;
	readonly contextNode?: FormNodeRef;
	/** A property calculation with a saved Save to Case bind of its own. */
	readonly savedCaseWrite?: true;
	readonly inFormStepTest?: true;
	/** A relative path starts at a candidate record here. A predicate can
	 * be explicit or generated for a case ID or related property test. */
	readonly inRecordPredicate?: true;
	readonly rows: readonly RowScope[];
	readonly lookupTables: LookupTypeIndex;
	readonly supplies: EntryDatumSupplies;
	readonly targetSupplies?: EntryDatumSupplies;
	readonly caseListLookupCountSource?: Uuid;
	/** A guard established these bounds on the unfiltered companion sequence. */
	readonly companionCountBounds?: readonly [minimum: number, maximum: number];
	readonly detailConditionFixtures?: ReadonlySet<LookupTableId | "places">;
	/** A value of a server search condition that a device works out before
	 * the search runs (`searchRuntimeValues.ts`): the slot names no device
	 * target, yet Core evaluates this expression. */
	readonly runsOnDevice?: true;
	/** The list condition can also read a result row supplied by Search. */
	readonly runsOnSearchResults?: true;
	/** The translated pieces this calculated field owns. */
	readonly caseTexts?: readonly {
		readonly uuid: Uuid;
		readonly label: string;
	}[];
	/** The platforms the app declares (`declaredPlatforms`): what an
	 * expression leaf one platform lacks is refused against. */
	readonly platforms: readonly Platform[];
}
export type RecordQueryRowScope =
	| CaseRowScope
	| { readonly kind: "case"; readonly caseType?: string }
	| {
			readonly kind: "table";
			readonly tableId: LookupTableId;
			readonly capturedCase?: Extract<RecordQueryRowScope, { kind: "case" }>;
	  }
	| { readonly kind: "location" }
	| { readonly kind: "worker-group" };
/** A SQL query has no authored slot, device target, or form evaluation node. */
export interface RecordQueryContext {
	readonly kind: "record-query";
	readonly ruleSet: "record";
	/** SQL reads an indexed Results instance through Core's case storage. */
	readonly indexedSearchDates?: true;
	/** A device row test can select branches of different scalar types. */
	readonly operandPosition?: "case-node-test";
	/** Use the branch type the printer sees before SQL chooses a
	 * common numeric representation for the selected value. */
	readonly branchReading?: "wire";
	readonly facts: Pick<
		ExpressionFacts,
		"caseTypes" | "userPropertySlugs" | "organizationLevels"
	>;
	readonly rows: readonly RecordQueryRowScope[];
	readonly lookupTables: LookupTypeIndex;
	readonly bindings: {
		/** `_any` is a form answer whose type is unknown; absent from the map is
		 * no answer of this form. */
		readonly formFieldTypes: ReadonlyMap<
			Uuid,
			CasePropertyDataType | Extract<ScalarType, "_any"> | undefined
		>;
		/** What CommCare holds a form answer as, where its type alone does
		 * not say: a Hidden Value's settled held class (inference's
		 * `hiddenHeld`), the one the gate reads, so a yes or no Hidden Value
		 * stands as a condition here as it does there. Absent is the class
		 * its type gives. */
		readonly calculationOf?: (id: Uuid) => Expression | undefined;
		readonly formFieldHeld: ReadonlyMap<Uuid, ScalarHeld>;
		/** Inside a form bracket, current() keeps the original row's classes. */
		readonly originFormFieldHeld?: ReadonlyMap<Uuid, ScalarHeld>;
		readonly knownInputs: readonly SearchInputDecl[];
		readonly operationIds: ReadonlySet<Uuid>;
	};
}

/** One field can have different classes in the two rows of a single test. */
export function recordFieldHeld(
	field: FormFieldRef,
	bindings: {
		readonly formFieldHeld?: ReadonlyMap<Uuid, ScalarHeld>;
		readonly originFormFieldHeld?: ReadonlyMap<Uuid, ScalarHeld>;
	},
): ScalarHeld | undefined {
	const classes =
		field.spelling === "current" && bindings.originFormFieldHeld !== undefined
			? bindings.originFormFieldHeld
			: bindings.formFieldHeld;
	return classes?.get(field.uuid);
}

export type TypingContext = ExpressionContext | RecordQueryContext;
export function activeRowScope(ctx: ExpressionContext): RowScope | undefined;
export function activeRowScope(
	ctx: RecordQueryContext,
): RecordQueryRowScope | undefined;
export function activeRowScope(
	ctx: TypingContext,
): RowScope | RecordQueryRowScope | undefined;
export function activeRowScope(
	ctx: TypingContext,
): RowScope | RecordQueryRowScope | undefined {
	return ctx.rows.at(-1);
}
export function pushRowScope(
	ctx: ExpressionContext,
	row: RowScope,
): ExpressionContext;
export function pushRowScope(
	ctx: RecordQueryContext,
	row: RecordQueryRowScope,
): RecordQueryContext;
export function pushRowScope(
	ctx: TypingContext,
	row: RowScope | RecordQueryRowScope,
): TypingContext {
	if ("kind" in ctx) {
		if (row.kind === "repeat")
			throw new Error("A record query cannot bind a form repeat row.");
		return { ...ctx, rows: [...ctx.rows, row] };
	}
	if (!("root" in row))
		throw new Error("An authored expression row is missing its instance root.");
	return {
		...ctx,
		rows: [...ctx.rows, row],
		inRecordPredicate: row.root === "form" ? undefined : true,
	};
}
export function withFormContextNode(
	ctx: ExpressionContext,
	node: FormNodeRef,
): ExpressionContext {
	return { ...ctx, contextNode: node, inRecordPredicate: undefined };
}

/** The facts no inference decides. */
export type UntypedExpressionFacts = Omit<
	ExpressionFacts,
	| "caseTypes"
	| "hiddenTypes"
	| "submittedOutputs"
	| "hiddenHeld"
	| "clockLost"
	| "writerOpinions"
>;

/** A field edit changes the options index independently of the menus,
 * operations, worker properties and places used to check every expression. */
const inlineOptions = partAnswer(
	"expression inline options",
	(fields: BlueprintDoc["fields"]) => {
		const options = new Map<Uuid, readonly SelectOption[]>();
		for (const field of Object.values(fields))
			if ("optionsSource" in field && field.optionsSource.kind === "inline")
				options.set(field.uuid, field.optionsSource.options);
		return options;
	},
);

type Catalogs = Pick<
	BlueprintDoc,
	| "modules"
	| "forms"
	| "userProperties"
	| "organizationLevels"
	| "locationProperties"
>;

const catalogs = partsAnswer(
	"expression catalogs",
	{
		modules: true,
		forms: true,
		userProperties: true,
		organizationLevels: true,
		locationProperties: true,
	},
	deriveCatalogs,
);

function deriveCatalogs(
	doc: Catalogs,
): Omit<UntypedExpressionFacts, "options"> {
	return {
		moduleUuids: new Set(
			Object.values(doc.modules).map((module) => module.uuid),
		),
		operationCaseTypes: new Map(
			Object.values(doc.forms).flatMap((form) =>
				orderedCaseOperations(form).flatMap((operation) =>
					operation.action === "create"
						? [[operation.uuid, operation.caseType] as const]
						: [],
				),
			),
		),
		moduleSearchInputs: new Map(
			Object.values(doc.modules).map((module) => [
				module.uuid,
				(module.caseListConfig?.searchInputs ?? []).map((input) => ({
					uuid: input.uuid,
					name: input.name,
					...(parentPathSearchRequestKey(input) !== undefined && {
						matchingOnly: true as const,
					}),
					data_type: searchInputRuntimeValueType(input),
				})),
			]),
		),
		userPropertySlugs: userPropertySlugsByUuid(doc),
		organizationLevels: organizationLevelsOf(doc),
		locationProperties: new Map(
			Object.values(locationPropertiesOf(doc)).map((property) => [
				property.uuid,
				property,
			]),
		),
		projectSearchMenus: new Set(
			Object.values(doc.modules)
				.filter((module) => projectSearchOf(module) !== undefined)
				.map((module) => module.uuid),
		),
		moduleSearchRecordTypes: new Map(
			Object.values(doc.modules).flatMap((module) => {
				const menu = menuWithInheritedCaseSettings(doc, module.uuid);
				if (menu?.caseType === undefined) return [];
				return [
					[
						module.uuid,
						menu.caseListConfig?.searchFilters?.some(
							(filter) =>
								"target" in filter && filter.target.kind === "requested-type",
						)
							? []
							: requestedRecordTypes(menu.caseType, menu.caseListConfig),
					] as const,
				];
			}),
		),
		moduleCaseTypes: new Map(
			Object.values(doc.modules).flatMap((module) => {
				const value = menuWithInheritedCaseSettings(doc, module.uuid)?.caseType;
				return value === undefined ? [] : [[module.uuid, value] as const];
			}),
		),
	};
}

export const untypedExpressionFacts = documentAnswer(
	"untyped expression facts",
	(doc: BlueprintDoc): UntypedExpressionFacts => ({
		options: inlineOptions(doc.fields),
		...catalogs(doc),
	}),
);

/** A project service returns its own rows rather than a declared type roster. */
export function readsProjectSearchResults(
	ctx: ExpressionContext,
	supplier?: Uuid,
): boolean {
	const source = supplier ?? ctx.supplies.searchResults?.module;
	return (
		source !== undefined && ctx.facts.projectSearchMenus?.has(source) === true
	);
}

/** Types of the records requested by the supplying Search. Related-only
 * records can have other types and are handled by the caller. */
export function searchResultTypesFor(ctx: ExpressionContext, supplier?: Uuid) {
	const source = supplier ?? ctx.supplies.searchResults?.module;
	if (source === undefined || readsProjectSearchResults(ctx, source)) return [];
	const primary = ctx.facts.moduleCaseTypes.get(source);
	return (
		ctx.facts.moduleSearchRecordTypes?.get(source) ??
		(primary === undefined ? [] : [primary])
	);
}

/** Every fact an expression of the document is typed over, kept for the
 * document (`answers.ts::documentAnswer`). */
export const expressionFacts = documentAnswer(
	"expression facts",
	(doc: BlueprintDoc): ExpressionFacts => {
		const inference = inferExpressionTypes(doc);
		return {
			...untypedExpressionFacts(doc),
			caseTypes: inference.caseTypes,
			writerOpinions: inference.writerOpinions,
			hiddenTypes: inference.hiddenTypes,
			submittedOutputs: inference.submittedOutputs,
			hiddenHeld: inference.hiddenHeld,
			clockLost: inference.clockLost,
		};
	},
);

/** Every operation in an inference pass reads one provisional catalog. Its
 * properties stay fixed for the pass, even before the answer is settled. */
export const withStandardCaseProperties = partAnswer(
	"record query case properties",
	addStandardCaseProperties,
	{ heldWhileDeriving: true },
);

function addStandardCaseProperties(
	caseTypes: readonly CaseType[],
): readonly CaseType[] {
	return caseTypes.map((type) => {
		const named = new Set(type.properties.map((property) => property.name));
		return {
			...type,
			properties: [
				...type.properties,
				...Object.entries(STANDARD_CASE_LIST_PROPERTY_DATA_TYPES).flatMap(
					([name, data_type]) =>
						named.has(name)
							? []
							: [
									{
										name,
										data_type,
										label: proseText(standardCasePropertyDisplayLabel(name)),
									},
								],
				),
			],
		};
	});
}

export function recordQueryContext(input: {
	readonly caseTypes: readonly CaseType[];
	readonly currentCaseType?: string;
	readonly operandPosition?: RecordQueryContext["operandPosition"];
	/** A device row can hold a calendar day where HQ compares instants. */
	readonly caseRoot?: CaseRowScope["root"];
	readonly indexedSearchDates?: true;
	readonly lookupTables?: LookupTypeIndex;
	readonly lookupTableId?: LookupTableId;
	readonly locationRow?: boolean;
	readonly formFieldTypes?: RecordQueryContext["bindings"]["formFieldTypes"];
	readonly calculationOf?: RecordQueryContext["bindings"]["calculationOf"];
	readonly formFieldHeld?: RecordQueryContext["bindings"]["formFieldHeld"];
	readonly originFormFieldHeld?: RecordQueryContext["bindings"]["originFormFieldHeld"];
	readonly knownInputs?: readonly SearchInputDecl[];
	readonly organizationLevels?: Readonly<Record<string, OrganizationLevel>>;
	readonly userPropertySlugs?: ReadonlyMap<Uuid, string>;
	readonly operationIds?: ReadonlySet<Uuid>;
}): RecordQueryContext {
	const row: RecordQueryRowScope = {
		kind: "case",
		...(input.caseRoot === undefined ? {} : { root: input.caseRoot }),
		...(input.currentCaseType === undefined
			? {}
			: { caseType: input.currentCaseType }),
	};
	return {
		kind: "record-query",
		ruleSet: "record",
		...(input.indexedSearchDates && { indexedSearchDates: true }),
		operandPosition: input.operandPosition,
		facts: {
			caseTypes: withStandardCaseProperties(input.caseTypes),
			userPropertySlugs: input.userPropertySlugs ?? new Map(),
			organizationLevels: input.organizationLevels ?? {},
		},
		rows: input.locationRow
			? [row, { kind: "location" }]
			: input.lookupTableId === undefined
				? [row]
				: [{ kind: "table", tableId: input.lookupTableId, capturedCase: row }],
		lookupTables: input.lookupTables ?? EMPTY_LOOKUP_TYPES,
		bindings: {
			formFieldTypes: input.formFieldTypes ?? new Map(),
			calculationOf: input.calculationOf,
			formFieldHeld: input.formFieldHeld ?? new Map(),
			originFormFieldHeld: input.originFormFieldHeld,
			knownInputs: input.knownInputs ?? [],
			operationIds: input.operationIds ?? new Set(),
		},
	};
}

/** What a visible question's answer unpacks to
 * (`XPathPathExpr.java::unpackValue`): a time has no TimeData arm, so its text. */
function visibleHeld(type: CasePropertyDataType | undefined): ScalarHeld {
	return type === "int" || type === "decimal"
		? "number"
		: type === "date" || type === "datetime"
			? "date"
			: "string";
}
/** Each field's enclosing repeats, outermost first: structure alone, so
 * kept for a structure the table gave out (`answers.ts::answerOver`) while
 * inference's passes rebuild the typed facts. */
const repeatsOf = answerOver(
	"enclosing repeats",
	(structure: FormStructure): ReadonlyMap<Uuid, readonly Uuid[]> => {
		const result = new Map<Uuid, readonly Uuid[]>();
		for (const [uuid, field] of structure.fields) {
			const repeats: Uuid[] = [];
			const seen = new Set<Uuid>();
			let parent = field.parent;
			while (!seen.has(parent)) {
				seen.add(parent);
				const ancestor = structure.fields.get(parent);
				if (ancestor === undefined) break;
				if (ancestor.kind === "repeat") repeats.unshift(parent);
				parent = ancestor.parent;
			}
			result.set(uuid, repeats);
		}
		return result;
	},
	{ heldWhileDeriving: true },
);
/** The case types a form reads, kept for the document, the catalog, the
 * module's case type and the form's type (`answers.ts::documentAnswerBy`):
 * one catalog serves many passes of inference and every form of a module.
 * The catalog is an identity its maker (the document's facts, or one pass of
 * inference) never writes after making it. */
const readableCaseTypesOf = documentAnswerBy(
	"readable case types",
	(
		caseTypes: readonly CaseType[],
		moduleCaseType: string | undefined,
		formType: FormStructure["type"],
	) => [caseTypes, moduleCaseType, formType],
	(
		doc: BlueprintDoc,
		caseTypes: readonly CaseType[],
		moduleCaseType: string | undefined,
		formType: FormStructure["type"],
	): ReadonlyMap<string, ReadonlySet<string>> =>
		caseRefAcceptMap(
			toReachableIndex(reachableCaseTypes(moduleCaseType, [...caseTypes]), doc),
			formType,
		),
);
/** Before first publish, use the same action eligibility as the planner. */
function managedCaseAction(
	doc: BlueprintDoc,
	formUuid: Uuid,
	moduleUuid: Uuid,
	operation: CaseOperation,
): boolean {
	if (needsCaseBlock(operation)) return false;
	const id = formUuid;
	const facts = caseSlotFacts(doc, id);
	if (facts.positionedOperations.has(operation.uuid)) return false;
	if (operation.placement) return operation.placement.kind !== "save-to-case";
	if (menuEntriesAreAdvanced(doc, moduleUuid)) {
		return (
			advancedUpdateSources(doc, id, operation.uuid) !== undefined ||
			advancedEntryActions(doc, id).opens.some(
				(open) => open.operationUuid === operation.uuid,
			)
		);
	}
	if (operation.action === "own") return basicCaseSlots(doc, id).ownBasic;
	if (operation.action === "update")
		return basicWorkerAction(facts)?.uuid === operation.uuid;
	return (
		operation.action === "create" &&
		basicCaseSlots(doc, id).creates.get(operation.uuid)?.kind === "basic"
	);
}

/** A form's slots all read the same ordered operations. Keep the first
 * occurrence even when checking duplicate IDs. A write and its condition
 * see only the creates preceding their operation. */
const operationOrder = partAnswer("case operation order", (form: Form) => {
	const byId = new Map<Uuid, { operation: CaseOperation; before: number }>();
	const creates: Uuid[] = [];
	for (const operation of orderedCaseOperations(form)) {
		if (!byId.has(operation.uuid))
			byId.set(operation.uuid, { operation, before: creates.length });
		if (operation.action === "create") creates.push(operation.uuid);
	}
	return { byId, creates };
});

export function caseOperationIn(form: Form | undefined, operationUuid: Uuid) {
	return form && operationOrder(form).byId.get(operationUuid)?.operation;
}

const earlierCreates = answerOverBy(
	"earlier case creates",
	(before: number) => before,
	(order: ReturnType<typeof operationOrder>, before) =>
		new Set(order.creates.slice(0, before)),
);

/** One property can be written through several different case links. */
const writesByProperty = partAnswer(
	"operation writes by property",
	(operation: CaseOperation) => {
		const byName = new Map<string, CaseOperationWrite[]>();
		for (const write of operation.writes ?? []) {
			const candidates = byName.get(write.property) ?? [];
			candidates.push(write);
			byName.set(write.property, candidates);
		}
		return byName;
	},
);

/** A case node can be read by a later calculation in the same form.
 * Follow the original expression only where the writer leaves its
 * result on that node. A text guard or timestamp formatter takes over
 * otherwise, even if the first expression returned a number or a Date. */
function caseCalculationSlot(
	doc: BlueprintDoc,
	form: FormStructure,
	facts: ExpressionFacts,
	node: FormCaseEffectRef,
	hasTrimmedSibling: (field: Uuid) => boolean,
):
	| {
			slot: FormExpressionSlotRef;
			answer?: Expression;
			formatsInstant?: boolean;
	  }
	| undefined {
	const { facet, via = [] } = node;
	const uuid = form.formUuid;
	const sources =
		facet.role === "property" && menuEntriesAreAdvanced(doc, form.moduleUuid)
			? advancedUpdateSources(doc, uuid, node.operation)
			: undefined;
	const operation =
		facet.role === "property" && sources
			? (sources.get(loadUpdateKey(facet.name, via)) ?? node.operation)
			: node.operation;
	const source = caseOperationIn(doc.forms[uuid], operation);
	if (!source) return;
	const placement =
		source.placement?.kind === "save-to-case" ? source.placement : undefined;
	const base = {
		entity: "form" as const,
		uuid,
		member: { operationUuid: operation },
	};
	// HQ names the question itself for a calendar day. The untyped case
	// node holds a Date even though the authored name formats it as text.
	if (
		source.name?.kind === "format-date" &&
		(facet.role === "case-name" ||
			(facet.role === "property" &&
				!via.length &&
				facet.name === "case_name")) &&
		managedCaseAction(doc, form.formUuid, form.moduleUuid, source)
	) {
		const slots = caseSlotFacts(doc, uuid);
		const answer =
			facet.role === "property"
				? basicOwnNameCalendarDay(slots, source)
				: menuEntriesAreAdvanced(doc, form.moduleUuid)
					? caseNameCalendarDayRead(doc, source.name)
					: basicCreatedNameCalendarDay(slots, source);
		if (answer)
			return { slot: { ...base, slot: "case_operation_name" }, answer };
	}
	if (facet.role === "link-relationship") {
		// An Advanced open copies the answer directly onto the index's
		// relationship attribute. A fixed relationship has no calculation.
		const question = source.links?.find(
			(link) => link.identifier === facet.name,
		)?.relationshipQuestion;
		if (!question) return;
		return {
			slot: {
				...base,
				slot: "case_operation_link_target_expression",
				member: { ...base.member, identifier: facet.name },
			},
			answer: term(formField(question)),
		};
	}
	if (facet.role !== "property") {
		const slot = rawCaseFacetSlot(doc, uuid, source, facet);
		return slot ? { slot } : undefined;
	}

	const module = doc.modules[form.moduleUuid];
	const shared =
		source.action === "own" &&
		CASE_LOADING_FORM_TYPES.has(form.type) &&
		module !== undefined &&
		caseSelectionCardinality(module) === "multiple";
	// A Basic update stores text. The calculation on the case node
	// can still hold the question's number or date.
	const readsDirectAnswer = (view: FieldCaseWriteView | undefined) =>
		view?.basicScalar === "direct" &&
		(source.placement !== undefined || usesBasicOwnSlot(doc, uuid));
	if (via.length === 0) {
		if (
			facet.name === "case_name" &&
			(source.rename || source.action === "own")
		) {
			const name = caseWriteValueField(source.name);
			const view =
				name &&
				formCaseWriteViews(doc, uuid)
					.get(name.field)
					?.find((one) =>
						isViewAt(one, { ...base.member, slot: "name" }, facet.name),
					);
			if ((shared && !name) || readsDirectAnswer(view))
				return { slot: { ...base, slot: "case_operation_name" } };
			if (
				source.rename &&
				managedCaseAction(doc, form.formUuid, form.moduleUuid, source)
			) {
				const answer = caseWriteValueField(source.rename);
				if (!answer || answer.link || hasTrimmedSibling(answer.field)) return;
				const field = doc.fields[answer.field];
				const views = formCaseWriteViews(doc, uuid).get(answer.field) ?? [];
				return {
					slot: { ...base, slot: "case_operation_rename" },
					formatsInstant:
						!!field &&
						fieldValueType(field, facts.caseTypes, views) === "datetime",
				};
			}
			if (placement?.rawRename)
				return {
					slot: {
						...base,
						slot:
							source.action === "own"
								? "case_operation_name"
								: "case_operation_rename",
					},
				};
			return;
		}
		if (facet.name === "owner_id") {
			const later = source.ownerAfterCreate;
			if (later?.keepOwnerTextAfterWrites || later?.nativeUpdate?.raw)
				return { slot: { ...base, slot: "case_operation_later_owner" } };
			if (
				placement?.nativeOwnerUpdate?.raw ||
				shared ||
				(source.owner &&
					managedCaseAction(doc, form.formUuid, form.moduleUuid, source))
			)
				return { slot: { ...base, slot: "case_operation_owner" } };
		}
		if (facet.name === "case_type" && source.retypeExpression)
			return { slot: { ...base, slot: "case_operation_retype_expression" } };
	}
	const write = writesByProperty(source)
		.get(facet.name)
		?.find(
			(row) =>
				(row.via?.length ?? 0) === via.length &&
				via.every((name, index) => row.via?.[index]?.identifier === name),
		);
	if (!write) return;
	const slot: FormExpressionSlotRef = {
		entity: "form",
		uuid,
		slot: "case_operation_write_value",
		member: { operationUuid: operation, ...caseWriteKeyOf(write) },
	};
	const managed = managedCaseAction(
		doc,
		form.formUuid,
		form.moduleUuid,
		source,
	);
	const day = caseWriteCalendarDayRead(doc, write.value);
	if (day && managed) return { slot, answer: day };
	const answer = caseWriteValueField(write.value);
	if (answer?.link) return;
	const field = answer && doc.fields[answer.field];
	const views = field
		? (formCaseWriteViews(doc, uuid).get(field.uuid) ?? [])
		: [];
	const view = views.find((one) =>
		isViewAt(
			one,
			{ operationUuid: operation, slot: "write", via: write.via },
			write.property,
		),
	);
	if (
		writesFixedTextColumn(write) ||
		(isFacetWriteThroughIndex(write) && write.property === "case_name")
	) {
		if (shared) {
			if (answer) return;
		} else if (managed) {
			// Another action can trim the same question's answer.
			if (answer && !readsDirectAnswer(view) && hasTrimmedSibling(answer.field))
				return;
		} else if (write.nativeScalar !== "raw") return;
	}
	if (managed || shared || via.length) {
		// A managed update reads the sibling of a date and time answer,
		// including when the update belongs to the selected case's parent.
		return {
			slot,
			formatsInstant: !!(
				field &&
				view &&
				writesMoment(field, facts.caseTypes, views, view)
			),
		};
	}
	const target = source.retype ?? operationCaseType(doc, uuid, source);
	const destination =
		target === undefined
			? undefined
			: casePropertyIn(facts.caseTypes, target, write.property);
	return {
		slot,
		formatsInstant: savesFormattedInstant(
			write,
			day,
			destination?.data_type,
			field && fieldValueType(field, facts.caseTypes, views),
		),
	};
}

/** The untyped Connect nodes whose values come from authored calculations. */
export function connectCalculationSlot(
	node: FormNodeRef,
): FieldExpressionSlotRef | undefined {
	if (node.kind === "connect-assessment" && node.role === "score")
		return {
			entity: "field",
			uuid: node.activity,
			slot: "assessment_user_score",
		};
	if (node.kind === "connect-delivery") {
		const slot = {
			"entity-id": "deliver_entity_id",
			"entity-name": "deliver_entity_name",
			"work-area-id": "deliver_work_area_id",
		} as const;
		const role = node.role;
		if (
			role === "entity-id" ||
			role === "entity-name" ||
			role === "work-area-id"
		)
			return { entity: "field", uuid: node.activity, slot: slot[role] };
	}
}

/** A changed writer in another form can change the type or the held value
 * of a Hidden Value here. Only those two columns of inference enter this
 * map. Producer contexts below still close over the current document. */
const hiddenFieldsOf = answerOver(
	"hidden fields of a form",
	(structure: FormStructure) =>
		[...structure.fields].flatMap(([uuid, field]) =>
			field.kind === "hidden" ? [uuid] : [],
		),
);

interface HiddenFieldType {
	readonly type: CasePropertyDataType | undefined;
	readonly held: ScalarHeld;
}

const typedFieldsOf = answerOverBy(
	"typed fields of a form",
	(hidden: readonly HiddenFieldType[]) =>
		hidden.flatMap(({ type, held }) => [type, held]),
	(
		structure: FormStructure,
		hidden: readonly HiddenFieldType[],
	): FormExpressionFacts["fields"] => {
		let index = 0;
		const fields = new Map<
			Uuid,
			FormExpressionFacts["fields"] extends ReadonlyMap<Uuid, infer F>
				? F
				: never
		>();
		const repeatsByField = repeatsOf(structure);
		for (const [uuid, field] of structure.fields) {
			const inferred = field.kind === "hidden" ? hidden[index++] : undefined;
			const type =
				inferred !== undefined
					? inferred.type
					: caseDataTypeForFieldKind(field.kind);
			const held: Held =
				inferred !== undefined ? inferred.held : visibleHeld(type);
			fields.set(uuid, {
				...field,
				type,
				held,
				repeats: repeatsByField.get(uuid) ?? [],
			});
		}
		return fields;
	},
);

function buildFormFacts(
	doc: BlueprintDoc,
	structure: FormStructure,
	facts: ExpressionFacts,
): FormExpressionFacts {
	const module = doc.modules[structure.moduleUuid];
	const fields = typedFieldsOf(
		structure,
		hiddenFieldsOf(structure).map((uuid) => ({
			type: facts.hiddenTypes.get(uuid),
			held: facts.hiddenHeld.get(uuid) ?? "string",
		})),
	);
	const supplied = loadedSearchModules(
		entryDatumSupplies(
			doc,
			{ kind: "form", module: structure.moduleUuid, form: structure.formUuid },
			structure,
		),
	);
	const menuNames = supplied.some((uuid) => uuid !== structure.moduleUuid)
		? searchSupplierAddresses(doc.modules)
		: undefined;
	const searchInputs = [
		...new Set([structure.moduleUuid, ...supplied]),
	].flatMap((uuid) => {
		const owner = doc.modules[uuid];
		return (owner?.caseListConfig?.searchInputs ?? []).map((input) => ({
			uuid: input.uuid,
			name: input.name,
			...(parentPathSearchRequestKey(input) !== undefined && {
				matchingOnly: true as const,
			}),
			data_type: searchInputRuntimeValueType(input),
			...(uuid !== structure.moduleUuid && {
				supplier: uuid,
				supplierId: menuNames?.get(uuid),
			}),
		}));
	});
	const hasTrimmedSibling = (field: Uuid): boolean =>
		trimmedCaseTextSiblings(doc, structure.formUuid, structure.moduleUuid).has(
			field,
		);
	const result: FormExpressionFacts = {
		...structure,
		fields,
		calculatedSource(node, lookupTables) {
			let slot: FieldExpressionSlotRef | FormExpressionSlotRef | undefined;
			let answer: Expression | undefined;
			let formatsInstant: boolean | undefined;
			let castsDateToText: boolean | undefined;
			if (
				node.kind === "field" &&
				fields.get(node.uuid)?.hiddenValueSource === "calculate"
			) {
				const field = doc.fields[node.uuid];
				castsDateToText =
					field?.kind === "hidden" &&
					(field.answerType === "time" ||
						field.answerType === "single_select" ||
						field.answerType === "multi_select");
				slot = { entity: "field", uuid: node.uuid, slot: "calculate" };
			} else if (node.kind === "form-case-effect") {
				const calculated = caseCalculationSlot(
					doc,
					structure,
					facts,
					node,
					hasTrimmedSibling,
				);
				slot = calculated?.slot;
				answer = calculated?.answer;
				formatsInstant = calculated?.formatsInstant;
			} else slot = connectCalculationSlot(node);
			if (!slot) return;
			const value = answer ?? structure.expressionAt(slot);
			if (!isExpression(value)) return;
			let producers = producerContexts.get(result);
			if (!producers) {
				producers = new WeakMap();
				producerContexts.set(result, producers);
			}
			let contexts = producers.get(lookupTables);
			if (!contexts) {
				contexts = new Map();
				producers.set(lookupTables, contexts);
			}
			const key = expressionSlotKey(slot);
			let context = contexts.get(key);
			if (!context) {
				context = resolveSlotContext(
					doc,
					slot,
					lookupTables,
					{ form: structure, facts },
					result,
				);
				if (!context) return;
				contexts.set(key, context);
			}
			return { value, context, formatsInstant, castsDateToText };
		},
		selectionCaseType: (selection) =>
			selectionCaseTypes(doc, structure.formUuid).get(selection),
		searchResultsName: module?.searchResultsName,
		searchSuppliers: supplied.map((uuid) => ({
			module: uuid,
			resultsName: doc.modules[uuid].searchResultsName,
		})),
		searchInputs,
		caseListRegistrationForm:
			afterEmptySearchRegistrationFormOf(doc, structure.moduleUuid) ===
			structure.formUuid,
		...(afterEmptySearchRegistrationFormOf(doc, structure.moduleUuid) ===
			structure.formUuid &&
			caseListsOffering(doc, structure.formUuid).length > 0 && {
				opensFromAnotherList: true,
			}),
		formsReadSearchModule:
			module !== undefined && moduleOwnFormsReadSearch(module),
		unitShowsAnswer: (unitId) =>
			formTranslationUnits(doc, structure.formUuid).get(unitId)?.showsAnswer ===
			true,
		readableCaseTypes: readableCaseTypesOf(
			doc,
			facts.caseTypes,
			module?.caseType,
			structure.type,
		),
		ancestorHopsUnresolved: ancestorHopsUnresolvedOf(
			doc,
			module?.caseType,
			facts.caseTypes,
		),
		ownCaseIdMinted:
			structure.type !== "registration" ||
			doc.forms[structure.formUuid]?.type !== "registration" ||
			registrationMintsOwnCaseId(doc, structure.formUuid),
	};
	return result;
}
/**
 * The case text siblings a form's case writes hold trimmed: a worker update
 * can read a name or fixed column from the answer itself, and another action
 * can supply a trimmed sibling for both. Kept for the document, the form and
 * its menu (`answers.ts::documentAnswerBy`).
 */
const trimmedCaseTextSiblings = documentAnswerBy(
	"trimmed case text siblings",
	(formUuid: Uuid, moduleUuid: Uuid) => [formUuid, moduleUuid],
	(doc: BlueprintDoc, formUuid: Uuid, moduleUuid: Uuid): ReadonlySet<Uuid> => {
		const operations = new Map(
			caseSlotFacts(doc, formUuid).operations.map((op) => [op.uuid, op]),
		);
		return caseScalarTextSiblings(doc, formUuid, {
			placedBasic(id) {
				const op = operations.get(id);
				return !!op && managedCaseAction(doc, formUuid, moduleUuid, op);
			},
		});
	},
);

/** The case type of each case a form selects, by selection, kept for the
 * document and the form (`answers.ts::documentAnswerBy`). */
const selectionCaseTypes = documentAnswerBy(
	"form selection case types",
	(formUuid: Uuid) => formUuid,
	(doc: BlueprintDoc, formUuid: Uuid): ReadonlyMap<Uuid, string> =>
		new Map(
			formCaseSelections(doc, formUuid).map((row) => [row.uuid, row.caseType]),
		),
);

/**
 * The context each calculated slot of a form's facts is typed in, by the
 * form facts and the lookup index the asker types against. A producer always
 * uses its own slot, and its context keeps one identity, so a cycle reaches
 * the type checker's in-progress answer (`typeChecker.ts::infer`), even
 * through another selection. This is no answer of the table: a context holds
 * the asker's own lookup index, which an answer would freeze under its owner,
 * so it is kept here, by the identities it is made for, and goes with them.
 */
const producerContexts = new WeakMap<
	FormExpressionFacts,
	WeakMap<LookupTypeIndex, Map<string, ExpressionContext>>
>();

/** A saved form's typed facts, kept for the document and the form
 * (`answers.ts::documentAnswerBy`). */
export const formExpressionFacts = documentAnswerBy(
	"form expression facts",
	(formUuid: Uuid) => formUuid,
	(doc: BlueprintDoc, formUuid: Uuid): FormExpressionFacts | undefined => {
		const structure = formStructure(doc, formUuid);
		if (structure === undefined) return undefined;
		return buildFormFacts(doc, structure, expressionFacts(doc));
	},
);

/** A move keeps the declarations but supplies another immutable tree.
 * Its readers and printer share one typed form, including its node graph.
 * A parser's live view and provisional inference never use this answer. */
const proposedFormFacts = documentAnswerBy(
	"proposed form expression facts",
	(structure: FormStructure) => structure,
	(doc, structure) => buildFormFacts(doc, structure, expressionFacts(doc)),
);

/** A saved form's facts over provisional facts (inference's passes), kept
 * for the document, the form and the facts (`answers.ts::documentAnswerBy`),
 * so the document's own form facts are never replaced. The facts are an
 * identity one inference pass makes and never writes after. */
const provisionalFormExpressionFacts = documentAnswerBy(
	"provisional form expression facts",
	(formUuid: Uuid, facts: ExpressionFacts) => [formUuid, facts],
	(
		doc: BlueprintDoc,
		formUuid: Uuid,
		facts: ExpressionFacts,
	): FormExpressionFacts | undefined => {
		const structure = formStructure(doc, formUuid);
		if (structure === undefined) return undefined;
		return buildFormFacts(doc, structure, facts);
	},
);

/** Only the final immutable document is scanned. A pending parser never needs
 * count carrier materialization to bind its potential coordinate. Kept for
 * the document and the form (`answers.ts::documentAnswerBy`). */
export const referencedCountResults = documentAnswerBy(
	"referenced count results",
	(formUuid: Uuid) => formUuid,
	(doc: BlueprintDoc, formUuid: Uuid): ReadonlySet<Uuid> => {
		const result = new Set<Uuid>();
		const visit = (
			node: import("./types").Expression | import("./types").Term,
		): void => {
			if (
				node.kind === "form-node" &&
				node.node.kind === "repeat" &&
				node.node.role === "count-result"
			)
				result.add(node.node.repeat);
			if ("filters" in node)
				for (const filter of node.filters ?? [])
					if (
						filter.step.kind === "repeat" &&
						filter.step.role === "count-result"
					)
						result.add(filter.step.repeat);
			for (const child of expressionChildren(node))
				if (child.kind !== "relation") visit(child.value);
		};
		const structure = formStructure(doc, formUuid);
		if (structure !== undefined) {
			for (const value of expressionSlotValues(doc, {
				entity: "form",
				uuid: formUuid,
			}))
				visit(value.expression);
			for (const uuid of structure.fields.keys())
				for (const value of expressionSlotValues(doc, {
					entity: "field",
					uuid,
				}))
					visit(value.expression);
		}
		return result;
	},
);

function ownerForm(doc: BlueprintDoc, slot: SlotContextRef): Uuid | undefined {
	if (slot.entity === "form")
		return doc.forms[slot.uuid] === undefined ? undefined : slot.uuid;
	if (slot.entity !== "field" || doc.fields[slot.uuid] === undefined)
		return undefined;
	return formOfField(doc, slot.uuid);
}

interface SlotContextOptions {
	readonly form?: FormStructure;
	readonly facts?: ExpressionFacts;
	/** A shared entry can replace the selection receiving a parent write. */
	readonly sharedEntryUuid?: Uuid;
}

/**
 * Resolve an actual owning slot, including an absent optional expression.
 * `options.facts` replaces the document's facts: inference types each Hidden
 * Value in its real slot over its provisional facts, which never reach the
 * document's caches.
 */
export function slotContext(
	doc: BlueprintDoc,
	slot: SlotContextRef,
	lookupTables: LookupTypeIndex = EMPTY_LOOKUP_TYPES,
	options: SlotContextOptions = {},
): ExpressionContext | undefined {
	const form = options.form;
	if (
		options.facts !== undefined ||
		!isLookupTypeSnapshot(lookupTables) ||
		(form !== undefined &&
			(form.formUuid !== ownerForm(doc, slot) || !isKeptAnswer(form)))
	)
		return resolveSlotContext(doc, slot, lookupTables, options);
	const proposed =
		form && form !== formStructure(doc, form.formUuid) ? form : undefined;
	return savedSlotContext(
		doc,
		slot,
		lookupTables,
		proposed,
		options.sharedEntryUuid,
	);
}

/** The registry key identifies a slot, including its nested member.
 * Own the address before the table freezes it. Different proposed trees
 * or shared entry selections can give different answers for the same address. */
const savedSlotContext = documentAnswerBy(
	"expression slot context",
	(
		slot: SlotContextRef,
		types: LookupTypeIndex,
		proposed: FormStructure | undefined,
		sharedEntryUuid: Uuid | undefined,
	) => [types, proposed, expressionSlotKey(slot), sharedEntryUuid],
	(doc, slot, types, proposed, sharedEntryUuid) =>
		resolveSlotContext(
			doc,
			"member" in slot ? structuredClone(slot) : { ...slot },
			types,
			{ form: proposed, sharedEntryUuid },
			proposed && proposedFormFacts(doc, proposed),
		),
);

/** Answer types change during inference, but each form's entry stays
 * fixed. Share its projection for one run, even on an unfinished edit. */
export function inferenceFieldContext(
	doc: BlueprintDoc,
	lookupTables: LookupTypeIndex = EMPTY_LOOKUP_TYPES,
) {
	const inferenceEntries = new Map<Uuid, EntryDatumSupplies>();
	return (slot: FieldExpressionSlotRef, facts: ExpressionFacts) =>
		resolveSlotContext(doc, slot, lookupTables, {
			facts,
			inferenceEntries,
		});
}

function resolveSlotContext(
	doc: BlueprintDoc,
	slot: SlotContextRef,
	lookupTables: LookupTypeIndex,
	options: SlotContextOptions & {
		readonly inferenceEntries?: Map<Uuid, EntryDatumSupplies>;
	},
	producerForm?: FormExpressionFacts,
): ExpressionContext | undefined {
	const facts = options.facts ?? expressionFacts(doc);
	const formUuid = options.form?.formUuid ?? ownerForm(doc, slot);
	// The emitter passes the saved structure to every printed slot. A
	// pending structure needs its own facts and entry. The identical saved
	// structure on a frozen document can share both across all slots.
	const prepared =
		options.form &&
		!options.facts &&
		options.form === formStructure(doc, options.form.formUuid)
			? undefined
			: options.form;
	let form =
		prepared === undefined
			? formUuid === undefined
				? undefined
				: options.facts === undefined
					? formExpressionFacts(doc, formUuid)
					: provisionalFormExpressionFacts(doc, formUuid, options.facts)
			: (producerForm ?? buildFormFacts(doc, prepared, facts));
	const moduleUuid = slot.entity === "module" ? slot.uuid : form?.moduleUuid;
	const module =
		moduleUuid === undefined
			? undefined
			: menuWithInheritedCaseSettings(doc, moduleUuid);
	if (module === undefined || moduleUuid === undefined) return undefined;
	// Even a menu that lists another menu's forms owns its Search fields.
	// All its ordinary slots share the declarations already in the catalog.
	const searchInputs = facts.moduleSearchInputs.get(moduleUuid) ?? [];
	let profile: SlotProfile;
	let companionSearchStorage: ExpressionContext["companionSearchStorage"];
	let searchChoiceSuppliers: ExpressionContext["searchChoiceSuppliers"];
	let validatesOnSearchOpening = false;
	let caseTexts: ExpressionContext["caseTexts"];
	let rows: RowScope[] = [];
	let projectedNode: ExpressionContext["projectedNode"];
	let projectedLookupColumn: ExpressionContext["projectedLookupColumn"];
	let sourceNode: FormNodeRef | undefined;
	let inCaseSelector = false;
	let savedCaseWrite = false;
	let supplies: EntryDatumSupplies = { refs: [] };
	let targetSupplies: EntryDatumSupplies | undefined;
	if (slot.entity === "field") {
		const field = form?.fields.get(slot.uuid);
		const declaration: FieldReferenceSlot | undefined =
			FIELD_REFERENCE_SLOTS.find((entry) => entry.slot === slot.slot);
		if (
			field === undefined ||
			form === undefined ||
			declaration === undefined ||
			!declaration.appliesTo.includes(field.kind) ||
			(declaration.repeatModes !== undefined &&
				!declaration.repeatModes.includes(field.repeatMode as never))
		)
			return undefined;
		if (
			(slot.slot === "option_label" || slot.slot === "option_extended_text") &&
			(field.choices?.kind !== "inline" ||
				!field.choices.options.some(
					(option) => option.uuid === slot.member.optionUuid,
				))
		)
			return undefined;
		// A query repeat's `relevant` evaluates at its row, in both placements.
		sourceNode = { kind: "field", uuid: slot.uuid };
		if (slot.slot === "assessment_user_score") {
			if (field.activityKind !== "assessment") return undefined;
			sourceNode = {
				kind: "connect-assessment",
				activity: slot.uuid,
				role: "score",
			};
		} else if (
			slot.slot === "deliver_entity_id" ||
			slot.slot === "deliver_entity_name" ||
			slot.slot === "deliver_work_area_id"
		) {
			if (field.activityKind !== "delivery") return undefined;
			const role = {
				deliver_entity_id: "entity-id",
				deliver_entity_name: "entity-name",
				deliver_work_area_id: "work-area-id",
			} as const;
			sourceNode = {
				kind: "connect-delivery",
				activity: slot.uuid,
				role: role[slot.slot],
			};
		}
		if (slot.slot === "repeat_count")
			sourceNode = { kind: "repeat", repeat: slot.uuid, role: "count-result" };
		if (slot.slot === "ids_query")
			sourceNode = { kind: "repeat", repeat: slot.uuid, role: "query-ids" };
		const condition = ["relevant", "validate", "required"].includes(slot.slot);
		profile = slotProfile(
			"form",
			"form",
			["XF", "PV"],
			condition
				? { kind: "condition" }
				: // A query-bound repeat's ids query is the node-set of its rows.
					slot.slot === "ids_query"
					? { kind: "value", many: true }
					: slot.slot === "repeat_count"
						? { kind: "repeat-count" }
						: { kind: "value" },
			{ searchInputs: form.searchInputs },
		);
		if (isQueriedChoiceSlot(slot.slot)) {
			if (field.choices?.kind !== "query") return undefined;
			profile = slotProfile(
				"form",
				"form",
				["XF", "PV"],
				slot.slot === "choice_rows"
					? { kind: "value", many: true }
					: { kind: "value" },
				{ searchInputs: form.searchInputs },
			);
			if (slot.slot !== "choice_rows") {
				const base = slotContext(
					doc,
					{ entity: "field", uuid: slot.uuid, slot: "choice_rows" },
					lookupTables,
					options,
				);
				const source = form.expressionAt({
					entity: "field",
					uuid: slot.uuid,
					slot: "choice_rows",
				});
				if (!source || !base) return undefined;
				projectedNode = projectedNodeKind(source);
				projectedLookupColumn = projectedTableColumn(source);
				let nodes = source;
				while (nodes.kind === "filtered-nodes") nodes = nodes.of;
				// A projection selects the leaf. Filters retain that leaf's identity.
				const row =
					nodes.kind === "project"
						? undefined
						: expressionRowScope(nodes, base);
				rows = row ? [row] : [];
				const leaf =
					nodes.kind === "project"
						? nodes.value
						: nodes.kind === "term"
							? nodes.term
							: undefined;
				sourceNode =
					leaf?.kind === "field" ||
					leaf?.kind === "repeat-row" ||
					leaf?.kind === "form-node"
						? formReadNode(leaf)
						: undefined;
			}
		}
		if (slot.slot === "lookup_options_source") {
			const choices = field.choices;
			if (choices?.kind !== "lookup" && choices?.kind !== "cases")
				return undefined;
			profile = slotProfile(
				"record",
				choices.kind === "cases" ? "case" : "table",
				["XF", "PV"],
				{ kind: "condition" },
				{ formAnswers: true },
			);
			rows =
				choices.kind === "cases"
					? [
							{
								kind: "case",
								root: "casedb",
								caseType: choices.caseType,
							},
						]
					: [
							{
								kind: "table",
								root: "table",
								tableId: choices.tableId,
							},
						];
		}
		const entries = options.inferenceEntries;
		supplies =
			entries?.get(form.formUuid) ??
			sharedFormDatumSupplies(
				doc,
				{ kind: "form", module: moduleUuid, form: form.formUuid },
				prepared,
			);
		entries?.set(form.formUuid, supplies);
	} else if (slot.entity === "form") {
		const saved = doc.forms[slot.uuid];
		const declaration: FormReferenceSlot | undefined =
			FORM_REFERENCE_SLOTS.find((entry) => entry.slot === slot.slot);
		if (
			form === undefined ||
			declaration === undefined ||
			!declaration.formTypes.includes(form.type)
		)
			return undefined;
		supplies = sharedFormDatumSupplies(
			doc,
			{
				kind: "form",
				module: moduleUuid,
				form: slot.uuid,
			},
			prepared,
		);
		if (
			slot.slot === "form_selection_source" ||
			slot.slot === "form_entry_value"
		) {
			if (!saved) return undefined;
			const choices = formCaseSelections(doc, slot.uuid);
			const values = saved.computedDatums ?? [];
			const rows = slot.slot === "form_selection_source" ? choices : values;
			const index = rows.findIndex(
				(row) => row.uuid === slot.member.supplyUuid,
			);
			if (index < 0) return undefined;
			const prefix =
				slot.slot === "form_selection_source"
					? choices.slice(0, index)
					: choices;
			const earlierValues =
				slot.slot === "form_entry_value" ? values.slice(0, index) : [];
			supplies = {
				refs: supplies.refs.filter(({ ref }) => {
					if (ref.kind === "form-selection")
						return prefix.some((row) => row.uuid === ref.selection);
					if (ref.kind === "entry-value")
						return earlierValues.some((row) => row.uuid === ref.datum);
					if (ref.kind === "worker-record")
						return prefix.some((row) => row.source.kind === "worker-record");
					if (ref.kind === "selected-case")
						return (
							prefix.filter(
								(row) =>
									row.source.kind === "choose" &&
									row.source.module === ref.module,
							).length === 1
						);
					return false;
				}),
			};
			profile = slotProfile("form", "session", ["SU", "HQ", "PV"], {
				kind: "value",
			});
		} else if (
			slot.slot === "form_display_condition" ||
			slot.slot === "form_badge"
		) {
			if (saved === undefined) return undefined;
			const caseFirst =
				formRouteBeforeCase(doc, moduleUuid, slot.uuid, prepared) === undefined;
			profile = slotProfile(
				"record",
				"session",
				["SU", "HQ", "PV"],
				slot.slot === "form_badge" ? { kind: "value" } : { kind: "condition" },
				{ caseData: caseFirst || slot.slot === "form_badge" },
			);
			if (caseFirst)
				rows = [{ kind: "case", root: "casedb", caseType: module.caseType }];
			supplies = sharedFormDatumSupplies(
				doc,
				{
					kind: "form-menu",
					module: moduleUuid,
					form: slot.uuid,
				},
				prepared,
			);
		} else if (
			slot.slot === "form_open_condition" ||
			slot.slot === "form_close_condition"
		) {
			// Form logic over the form's answers, read once as the form is
			// submitted: the own case's Case Management condition or the
			// relevance of its Save to Case block.
			profile = slotProfile(
				"form",
				"form",
				["XF", "HQ", "PV"],
				{ kind: "condition" },
				{ searchInputs: form.searchInputs },
			);
		} else if (
			slot.slot === "form_link_condition" ||
			slot.slot === "form_link_datum_xpath"
		) {
			const link = form.links.get(slot.member.linkUuid);
			if (link === undefined) return undefined;
			// The otherwise link has no condition slot.
			if (slot.slot === "form_link_condition" && link.role === "otherwise")
				return undefined;
			// `this-form` is the form this structure reads, in its own menu,
			// which a prepared form may not hold in the saved document yet.
			const target = resolveFormLinkTarget(
				{ formOrder: { [form.moduleUuid]: [form.formUuid] } },
				form.formUuid,
				link.target,
			);
			if (target === undefined) return undefined;
			if (
				slot.slot === "form_link_datum_xpath" &&
				!link.datums.some(
					(datum) => datumRefKey(datum) === datumRefKey(slot.member.datum),
				)
			)
				return undefined;
			profile = slotProfile(
				"form",
				"session",
				["SU", "HQ", "PV"],
				slot.slot === "form_link_condition"
					? { kind: "condition" }
					: { kind: "value" },
				{ searchInputs: form.searchInputs },
			);
			form = {
				...form,
				readableCaseTypes: caseRefAcceptMap(
					toReachableIndex(
						reachableCaseTypes(module.caseType, facts.caseTypes),
						doc,
					),
					form.type,
					"session",
				),
			};
			targetSupplies = formLinkTargetSupplies(doc, target);
		} else if ("member" in slot && "operationUuid" in slot.member) {
			if (saved === undefined) return undefined;
			const member = slot.member;
			const order = operationOrder(saved);
			const found = order.byId.get(member.operationUuid);
			if (found === undefined) return undefined;
			const { operation, before } = found;
			const write =
				"property" in member
					? writesByProperty(operation)
							.get(member.property)
							?.find((candidate) =>
								sameCaseWriteKey(candidate, {
									property: member.property,
									...(member.via === undefined ? {} : { via: [...member.via] }),
								}),
							)
					: undefined;
			if ("property" in member && write === undefined) return undefined;
			savedCaseWrite =
				slot.slot === "case_operation_write_value" &&
				operation.placement?.kind === "save-to-case";
			if (
				"identifier" in member &&
				!operation.links?.some((link) => link.identifier === member.identifier)
			)
				return undefined;
			const condition =
				slot.slot === "case_operation_condition" ||
				slot.slot === "case_operation_close_condition" ||
				slot.slot === "case_operation_owner_condition" ||
				slot.slot === "case_operation_later_owner_condition" ||
				slot.slot === "case_operation_type_condition" ||
				slot.slot === "case_operation_retype_condition" ||
				slot.slot === "case_operation_rename_condition" ||
				slot.slot === "case_operation_write_condition";
			const target =
				(slot.slot === "case_operation_target_expression" &&
					operation.target?.kind !== "new") ||
				slot.slot === "case_operation_link_target_expression";
			// A case selected by its type and ID evaluates the ID inside
			// a candidate predicate. A retained direct ID stays at the bind.
			if (slot.slot === "case_operation_link_target_expression")
				inCaseSelector = !operation.links?.some(
					(link) =>
						link.identifier === slot.member.identifier && link.keepTargetId,
				);
			else if (target)
				inCaseSelector = !(
					operation.placement?.kind === "save-to-case" &&
					(operation.placement.directSelectionId ||
						operation.placement.keepTargetId)
				);
			// The parent owns the expression and its answers. The entry selects
			// the starting case, before any retype or step through a link.
			const entry = options.sharedEntryUuid;
			if (entry !== undefined && doc.forms[entry]?.shadowOf?.form !== slot.uuid)
				return undefined;
			const startingType =
				entry === undefined
					? operationCaseType(doc, slot.uuid, operation)
					: entryOperationCaseType(doc, entry, operation);
			const operationType = operation.retype ?? startingType;
			const viaDestination =
				write?.via === undefined || operationType === undefined
					? undefined
					: resolveRelationDestination(
							{ kind: "ancestor", via: write.via },
							operationType,
							doc.caseTypes ?? [],
						);
			// A facet, and the name or owner of a case above saved through
			// `via`, take an identifier's text.
			const property = "property" in member ? member.property : undefined;
			const facetText =
				property === undefined ||
				(write !== undefined && isFacetWriteThroughIndex(write));
			const destinationTypes =
				write?.via === undefined
					? possibleCaseOperationWriteTypes(operation, startingType)
					: viaDestination?.ok
						? new Set([viaDestination.caseType])
						: new Set<string>();
			const calculatesType =
				(operation.action === "create" &&
					operation.typeExpression !== undefined) ||
				operation.retypeExpression !== undefined;
			const destinations = new Set<CasePropertyDataType>();
			const openingDate =
				property === CASE_OPENED_DAY_PROPERTY && write !== undefined;
			const savedNameLeaf =
				property === CASE_DEVICE_NAME_PROPERTY && write !== undefined;
			// A name or metadata leaf the reading of a Save to Case block
			// marked holds its value as the block saves it
			// (`CaseOperationWrite.reservedName`). The mark is the document's own
			// fact, so a publish recording where the change is kept leaves the
			// slot as it was.
			const savedScalar = savedNameLeaf && write?.reservedName === true;
			const savedMetadata =
				write !== undefined && isSavedCaseMetadataWrite(write);
			if (facetText || savedNameLeaf) destinations.add("text");
			else if (openingDate) destinations.add("date");
			else if (destinationTypes === undefined && calculatesType)
				destinations.add("text");
			else if (property !== undefined) {
				for (const type of destinationTypes ?? []) {
					const declared = casePropertyIn(doc.caseTypes, type, property);
					const inferred = facts.writerOpinions?.get(type)?.get(property);
					if (declared?.data_type !== undefined)
						destinations.add(declared.data_type);
					for (const opinion of inferred ?? []) destinations.add(opinion);
					if (calculatesType && declared === undefined && !inferred?.size)
						destinations.add("text");
				}
			}
			// A block whose own type change, or whose create's chosen type, may
			// leave its case under a type that declares the property a number
			// beside one that holds it as text: its text keeps its text on each.
			const severalTypes =
				write?.via === undefined && property !== undefined
					? severalTypesOfBlockWrites(operation, startingType)
					: undefined;
			const textBesideNumber =
				severalTypes !== undefined &&
				property !== undefined &&
				textHeldBesideNumber(
					[...severalTypes].map((type) => {
						const declared = casePropertyIn(doc.caseTypes, type, property);
						const inferred = [
							...(facts.writerOpinions?.get(type)?.get(property) ?? []),
						];
						const opinion = inferred.length === 1 ? inferred[0] : undefined;
						return declared === undefined
							? opinion
							: declared.data_type === undefined &&
									(declared.options?.length ?? 0) === 0 &&
									opinion !== undefined
								? opinion
								: textHoldDeclaration(declared);
					}),
				);
			profile = slotProfile(
				"record",
				"submission",
				["XF", "PG"],
				condition
					? { kind: "condition" }
					: slot.slot === "case_operation_modified_at" || savedScalar
						? { kind: "value" }
						: slot.slot === "case_operation_type_expression" ||
								slot.slot === "case_operation_retype_expression" ||
								slot.slot === "case_operation_guard_type_expression"
							? { kind: "value", type: "text" }
							: slot.slot === "case_operation_target_expression" &&
									operation.placement?.kind === "save-to-case" &&
									operation.placement.keepTargetId
								? { kind: "value" }
								: {
										kind: "assignment",
										destinations: savedMetadata ? [] : [...destinations],
										...(savedMetadata && { submittedText: true as const }),
										...(facetText && {
											identifierText: true as const,
											...((slot.slot === "case_operation_name" ||
												slot.slot === "case_operation_owner") &&
												saved.type !== "registration" &&
												basicOwnUpdate(saved.type, operation) &&
												(operation.placement !== undefined ||
													usesBasicOwnSlot(doc, slot.uuid)) && {
													basicAnswer: true as const,
												}),
										}),
										...(textBesideNumber && {
											textBesideNumber: true as const,
										}),
									},
				{
					...(CASE_LOADING_FORM_TYPES.has(saved.type) &&
						caseSelectionCardinality(module) === "multiple" &&
						caseOperationRunsPerSelectedCase(operation) && {
							selectedCaseRowType: module.caseType,
						}),
					operationIds: earlierCreates(order, target ? 0 : before),
					ownerValues:
						slot.slot === "case_operation_owner" ||
						slot.slot === "case_operation_later_owner",
					actingUser:
						slot.slot === "case_operation_owner" ||
						slot.slot === "case_operation_later_owner" ||
						slot.slot === "case_operation_modified_by",
					captureLinkWholeValue: slot.slot === "case_operation_write_value",
				},
			);
			rows = [{ kind: "case", root: "casedb", caseType: module.caseType }];
			// A repeated operation's case block sits in each entry of its repeat,
			// so its expressions read that entry's answers (Core contextualizes
			// a bind against its own node, `TreeReference.java::contextualize`).
			if (
				operation.forEach !== undefined &&
				form.fields.get(operation.forEach.repeat)?.kind === "repeat"
			)
				sourceNode = { kind: "field", uuid: operation.forEach.repeat };
		} else return undefined;
	} else {
		const searchInputUuid =
			"member" in slot && "searchInputUuid" in slot.member
				? slot.member.searchInputUuid
				: undefined;
		const input =
			searchInputUuid !== undefined
				? caseListMemberOf(module.caseListConfig?.searchInputs, searchInputUuid)
				: undefined;
		if (slot.slot === "search_input_validation_rule" && input) {
			const start = searchPromptStartingExpression(input);
			validatesOnSearchOpening =
				start !== undefined &&
				fixedChoiceText(start) !== "" &&
				!(
					start.kind === "term" &&
					start.term.kind === "literal" &&
					start.term.value === null
				);
		}
		if (
			"member" in slot &&
			"searchInputUuid" in slot.member &&
			input === undefined
		)
			return undefined;
		if (slot.slot === "case_list_mapping_condition") {
			const column = caseListMemberOf(
				module.caseListConfig?.columns,
				slot.member.columnUuid,
			);
			if (
				(column?.kind !== "id-mapping" && column?.kind !== "image-map") ||
				caseListMemberPosition(column.mapping, slot.member.rowUuid) ===
					undefined
			)
				return undefined;
		}
		if (
			slot.slot === "search_filter_value" &&
			!module.caseListConfig?.searchFilters?.some(
				(filter) =>
					"target" in filter && filter.uuid === slot.member.filterUuid,
			)
		)
			return undefined;
		if (
			slot.slot === "project_search_parameter" &&
			!projectSearchOf(module)?.defaults.some(
				(parameter) => parameter.uuid === slot.member.parameterUuid,
			)
		)
			return undefined;
		if (slot.slot === "case_list_column_expression") {
			const column = caseListMemberOf(
				module.caseListConfig?.columns,
				slot.member.columnUuid,
			);
			if (column?.kind !== "calculated") return undefined;
			caseTexts = column.texts;
		}
		if (
			slot.slot === "case_list_sort_expression" &&
			caseListMemberPosition(
				module.caseListConfig?.calculatedSorts,
				slot.member.sortUuid,
			) === undefined
		)
			return undefined;
		const searchResultCalculation =
			slot.slot === "case_list_column_expression" &&
			slot.member.branch === "search-result";
		const orderValue =
			slot.slot === "case_list_sort_expression" ||
			slot.slot === "case_list_mapping_condition" ||
			slot.slot === "case_list_column_expression";
		const tabUuid =
			"member" in slot && "tabUuid" in slot.member
				? slot.member.tabUuid
				: undefined;
		const tab =
			tabUuid && caseListMemberOf(module.caseListConfig?.detailTabs, tabUuid);
		if ("member" in slot && "tabUuid" in slot.member && !tab) return undefined;
		const caseSlot = [
			"case_list_mapping_condition",
			"case_form_context_line",
			"case_detail_tab_filter",
			"case_detail_tab_rows",
			"case_detail_tab_condition",
			"case_list_filter",
			"case_search_filter",
			"case_list_column_expression",
			"case_list_sort_expression",
			"device_lookup_result_key",
			"search_input_predicate",
		].includes(slot.slot);
		if (caseSlot && module.caseType === undefined) return undefined;
		const condition = [
			"case_list_mapping_condition",
			"case_detail_tab_filter",
			"case_detail_tab_condition",
			"module_display_condition",
			"case_list_action_condition",
			"case_list_filter",
			"case_search_filter",
			"search_button_display_condition",
			"search_input_predicate",
			"search_input_options",
			"search_input_required_when",
			"search_input_validation_rule",
		].includes(slot.slot);
		const admitsInputs = [
			"case_list_mapping_condition",
			"search_filter_value",
			"case_list_filter",
			"case_search_filter",
			"case_list_column_expression",
			"case_list_sort_expression",
			"search_input_predicate",
			"search_input_options",
			"excluded_owner_ids",
			"project_search_parameter",
			"search_input_required_when",
			"search_input_validation_rule",
		].includes(slot.slot);
		const searchable = effectiveCaseSearchConfig(module) !== undefined;
		const deviceLookup =
			slot.slot === "device_lookup_result_key" ||
			slot.slot === "device_lookup_extra_value";
		if ((deviceLookup || searchResultCalculation) && searchable)
			companionSearchStorage = moduleFormsReadSearch(module)
				? `results:${module.searchResultsName ?? "inline"}`
				: "results";
		const targets: readonly import("./profiles").ExpressionTarget[] =
			deviceLookup
				? ["HQ", "SU"]
				: slot.slot === "case_list_mapping_condition" || searchResultCalculation
					? ["SU", "HQ", "PG", "PV"]
					: slot.slot === "case_detail_tab_rows" ||
							slot.slot === "case_detail_tab_filter" ||
							slot.slot === "case_detail_tab_condition" ||
							slot.slot === "case_form_context_line"
						? ["HQ", "SU", "PV", "PG"]
						: slot.slot === "search_input_predicate" ||
								slot.slot === "case_search_filter"
							? ["CS", "PG"]
							: slot.slot === "case_list_filter"
								? searchable &&
									module.caseListConfig?.searchCondition === undefined
									? ["SU", "HQ", "CS", "PG"]
									: ["SU", "HQ", "PG"]
								: orderValue
									? searchable
										? ["SU", "HQ", "CS", "PG", "PV"]
										: ["SU", "HQ", "PG", "PV"]
									: slot.slot === "excluded_owner_ids"
										? ["SU", "CS", "PG"]
										: ["SU", "HQ", "PV"];
		// The companion's two formulas run directly in JavaRosa. They
		// have no form answers. The result key alone has a current case row.
		profile = slotProfile(
			deviceLookup ? "form" : "record",
			caseSlot ? "case" : "global",
			targets,
			condition ? { kind: "condition" } : { kind: "value" },
			{
				...(slot.slot === "module_badge" ||
				slot.slot === "module_display_condition"
					? { caseData: true }
					: deviceLookup
						? { formAnswers: false, caseData: true }
						: {}),
				detailLanguage:
					slot.slot === "case_list_column_expression" ||
					slot.slot === "case_list_sort_expression",
				searchInputs:
					companionSearchStorage !== undefined
						? submittedSearchInputs(module.caseListConfig?.searchInputs ?? [])
						: admitsInputs
							? searchInputs
							: [],
			},
		);
		if (slot.slot === "excluded_owner_ids")
			profile = { ...profile, expectation: { kind: "value", type: "text" } };
		if (caseSlot)
			rows = [
				{
					kind: "case",
					root:
						slot.slot === "search_input_predicate" ||
						slot.slot === "case_search_filter" ||
						searchResultCalculation
							? "results"
							: "casedb",
					caseType: module.caseType,
				},
			];
		if (slot.slot === "case_detail_tab_rows")
			profile = { ...profile, expectation: { kind: "value", many: true } };
		if (slot.slot === "case_detail_tab_filter") {
			if (tab?.rowSource?.kind !== "children") return undefined;
			rows = [
				{ kind: "case", root: "casedb", caseType: tab.rowSource.caseType },
			];
		}
		// A menu that lists another menu's forms still owns its tabs. The
		// inherited view is rebuilt for each slot, so index the stored layout.
		const columnTab =
			slot.slot === "case_list_column_expression" && !searchResultCalculation
				? detailTabForColumn(
						doc.modules[moduleUuid].caseListConfig,
						slot.member.columnUuid,
					)
				: undefined;
		if (columnTab) {
			const source = columnTab.rowSource;
			if (source?.kind === "children")
				rows = [{ kind: "case", root: "casedb", caseType: source.caseType }];
			if (source?.kind === "records") {
				const context = slotContext(
					doc,
					{
						entity: "module",
						uuid: moduleUuid,
						slot: "case_detail_tab_rows",
						member: {
							tabUuid: columnTab.uuid,
						},
					},
					lookupTables,
					options,
				);
				const row = context && detailRecordsScope(source.rows, context);
				if (row) {
					rows = [row];
					profile = {
						...profile,
						...(row.kind !== "case" && {
							targets: new Set<import("./profiles").ExpressionTarget>([
								"HQ",
								"SU",
								"PV",
							]),
						}),
						scope:
							row.kind === "table"
								? "table"
								: row.kind === "location"
									? "global"
									: "case",
					};
				}
			}
		}
		// The case list filter and an advanced search input's condition run at
		// the module's case list step, after the selections before its own
		// (`lib/domain/entryDatumSupplies.ts`).
		if (
			slot.slot === "case_list_filter" ||
			slot.slot === "case_list_action_condition"
		)
			supplies = entryDatumSupplies(doc, {
				kind: "case-list",
				module: moduleUuid,
			});
		if (
			searchResultCalculation ||
			slot.slot === "device_lookup_extra_value" ||
			slot.slot === "device_lookup_result_key" ||
			slot.slot === "case_detail_tab_rows" ||
			slot.slot === "case_detail_tab_filter" ||
			slot.slot === "case_detail_tab_condition" ||
			slot.slot === "case_form_context_line" ||
			columnTab
		) {
			// The earlier selections are available on every path into this
			// selector. An inline search also supplies the rows from which its
			// worker just chose a case on every path into its detail.
			supplies = detailEntrySupplies(doc, moduleUuid);
			if (companionSearchStorage !== undefined)
				supplies = {
					...supplies,
					searchResults: { module: moduleUuid },
				};
		}
		if (
			slot.slot === "search_input_predicate" ||
			slot.slot === "search_filter_value" ||
			slot.slot === "case_search_filter" ||
			slot.slot === "project_search_parameter"
		)
			supplies = entryDatumSupplies(doc, {
				kind: "search",
				module: moduleUuid,
			});
		if (isSearchChoiceSlot(slot.slot) || readsCurrentSearchAnswers(slot.slot)) {
			searchChoiceSuppliers = earlierSearchInputs(doc, moduleUuid)?.suppliers;
			if (searchChoiceSuppliers)
				profile = {
					...profile,
					searchInputs: searchInputsInScope(doc, moduleUuid, searchInputs),
				};
		}
		if (isSearchChoiceSlot(slot.slot)) {
			if (
				input === undefined ||
				!("options" in input) ||
				input.options?.kind !== "query"
			)
				return undefined;
			supplies = entryDatumSupplies(doc, {
				kind: "search",
				module: moduleUuid,
			});
			profile = slotProfile(
				"form",
				"global",
				["SU", "HQ", "PV"],
				slot.slot === "search_choice_rows"
					? { kind: "value", many: true }
					: { kind: "value" },
				{
					formAnswers: false,
					caseData: true,
					searchInputs: searchChoiceSuppliers
						? profile.searchInputs
						: searchInputs,
				},
			);
			if (
				slot.slot !== "search_choice_rows" &&
				"member" in slot &&
				"searchInputUuid" in slot.member
			) {
				const source = input.options.rows;
				const base = slotContext(
					doc,
					{ ...slot, slot: "search_choice_rows", member: slot.member },
					lookupTables,
					options,
				);
				if (!base) return undefined;
				projectedNode = projectedNodeKind(source);
				projectedLookupColumn = projectedTableColumn(source);
				let selected = source;
				while (selected.kind === "filtered-nodes") selected = selected.of;
				const row =
					selected.kind === "project"
						? undefined
						: expressionRowScope(selected, base);
				rows = row ? [row] : [];
			}
		}
		if (slot.slot === "search_input_options") {
			if (
				input === undefined ||
				!("options" in input) ||
				input.options.kind !== "lookup"
			)
				return undefined;
			rows = [{ kind: "table", root: "table", tableId: input.options.tableId }];
			profile = { ...profile, scope: "table" };
		}
		if (input !== undefined) {
			if (slot.slot === "search_input_predicate" && input.kind !== "advanced")
				return undefined;
			if (slot.slot === "search_input_hidden_value" && input.kind !== "hidden")
				return undefined;
			if (
				[
					"search_input_default",
					"search_input_required_when",
					"search_input_validation_rule",
				].includes(slot.slot) &&
				(input.kind === "hidden" ||
					(input.kind === "address" && slot.slot !== "search_input_default"))
			)
				return undefined;
			if (
				slot.slot === "search_input_default" &&
				"type" in input &&
				input.kind !== "address"
			)
				profile = {
					...profile,
					expectation: {
						kind: "value",
						type: SEARCH_INPUT_TYPE_DEFAULT_EXPECTED_TYPES[input.type],
					},
				};
		}
	}
	profile = {
		...profile,
		// The case list's search text is session data a form's questions and
		// Connect settings read; a record slot has no spelling of it.
		caseListSearchText: profile.ruleSet === "form" && profile.scope === "form",
		// The companion lookup counts are nodes of the session instance Core
		// builds from the entry's frame (`SessionInstanceBuilder.addUserQueryData`),
		// so every expression evaluated on that frame reads them: the form's own
		// logic, its opening values as the session computes them
		// (`CommCareSession.setComputedDatum`) and its links after it submits
		// (`CommCareSession.finishExecuteAndPop`).
		caseListLookupCounts:
			profile.ruleSet === "form" &&
			(profile.scope === "form" ||
				(slot.entity === "form" &&
					(slot.slot === "form_entry_value" ||
						slot.slot === "form_link_condition" ||
						slot.slot === "form_link_datum_xpath"))),
		// The window width reaches only a request that loads a menu or a list:
		// every module slot and a form's display condition, never a slot a form
		// evaluates (questions, Connect, case operations, links, choice filters).
		windowWidth:
			slot.entity === "module" ||
			(slot.entity === "form" &&
				(slot.slot === "form_display_condition" || slot.slot === "form_badge")),
	};
	const lookupCountSource =
		profile.caseListSearchText && formUuid !== undefined
			? caseListLookupCountSource(doc, formUuid)
			: undefined;
	let alwaysPresentedStartingChoice = false;
	let initializesChoiceOnEntry = false;
	if (
		slot.entity === "field" &&
		slot.slot === "default_value" &&
		form !== undefined
	) {
		const start = form.fields.get(slot.uuid);
		if (start?.choices !== undefined) {
			let visible =
				start.choices.kind === "inline" &&
				!start.receivesOpeningAssignment &&
				form.controlOrder === undefined;
			let current: FormStructureField | undefined = start;
			const seen = new Set<Uuid>();
			while (current && !seen.has(current.uuid)) {
				seen.add(current.uuid);
				const field = doc.fields[current.uuid];
				if (!field || field.kind === "repeat") break;
				if (
					"relevant" in field &&
					field.relevant !== undefined &&
					field.relevant.kind !== "match-all"
				)
					visible = false;
				if (current.parent === form.formUuid) {
					alwaysPresentedStartingChoice = visible;
					initializesChoiceOnEntry = true;
					break;
				}
				current = form.fields.get(current.parent);
			}
		}
	}
	return {
		slot,
		...(alwaysPresentedStartingChoice && {
			alwaysPresentedStartingChoice: true,
		}),
		...(initializesChoiceOnEntry && { initializesChoiceOnEntry: true }),
		...(slot.entity === "module" &&
			module.searchResultsName !== undefined && {
				searchResultsName: module.searchResultsName,
			}),
		...(companionSearchStorage !== undefined && { companionSearchStorage }),
		...(searchChoiceSuppliers?.size && { searchChoiceSuppliers }),
		...(validatesOnSearchOpening && {
			validatesOnSearchOpening: true as const,
		}),
		...(lookupCountSource && { caseListLookupCountSource: lookupCountSource }),
		...(slot.entity === "module" &&
			slot.slot === "case_detail_tab_condition" &&
			module.caseListConfig && {
				detailConditionFixtures: detailConditionFixtures(doc, module),
			}),
		ruleSet: profile.ruleSet,
		...(caseTexts !== undefined && { caseTexts }),
		...((slot.slot === "case_list_mapping_condition" ||
			slot.slot === "case_list_filter") &&
			effectiveCaseSearchConfig(module) !== undefined && {
				runsOnSearchResults: true,
			}),
		profile,
		...(projectedNode && { projectedNode }),
		...(projectedLookupColumn && { projectedLookupColumn }),
		facts,
		...(form === undefined ? {} : { form }),
		...(sourceNode === undefined
			? {}
			: { sourceNode, contextNode: sourceNode }),
		...(inCaseSelector && { inRecordPredicate: true as const }),
		...(savedCaseWrite && { savedCaseWrite: true as const }),
		rows,
		lookupTables,
		supplies,
		...(targetSupplies === undefined ? {} : { targetSupplies }),
		platforms: declaredPlatforms(doc),
	};
}
