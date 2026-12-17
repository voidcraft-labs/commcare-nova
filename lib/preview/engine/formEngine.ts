import { PREVIEW_CAPTURE_NAME_ATTRIBUTE } from "@/lib/commcare/xform/captureUrlNode";
import { moduleUuidOfForm } from "@/lib/domain";
import {
	repeatRowCaseId,
	selectedCaseEffectId,
	selectedCaseEffectTargets,
} from "@/lib/domain/entryCaseIdentity";
import { androidAppInputMember } from "@/lib/domain/fields/androidApp";
import {
	capturesDeviceLocation,
	type DeviceLocation,
} from "@/lib/domain/locationCapture";
import { settledEditOf } from "@/lib/domain/settled";
import { usesWebCaseChoices } from "../choiceWidgetAnswer";
import { workerChoiceProse, workerFieldProseSlot } from "../workerProse";
import { type ChoiceProjection, projectChoices } from "../xpath/choiceRows";
import type {
	AuthoredReadyAction,
	DeviceSelectedCaseScope,
} from "./deviceInstanceTemplate";
import {
	decodeWorkerAnswer,
	encodeWorkerAnswer,
	type FormWorkerAction,
	type FormWorkerAnswer,
	type FormWorkerHistory,
} from "./formWorkerHistory";
import { formatGeopoint } from "./geopointValue";
import type { CompletedFormSearch } from "./xpathInstances";
/**
 * FormEngine — reactive form engine backed by a Zustand store.
 *
 * The engine manages two layers:
 * 1. **DataInstance + TriggerDag** — internal computation infrastructure for
 *    XPath evaluation and dependency tracking. Not reactive.
 * 2. **Zustand store** (`engine.store`) — flat map of path → FieldState.
 *    Components subscribe via `useStore(engine.store, s => s[path])` and get
 *    the same per-path reactivity as the builder store's entity selectors.
 *
 * On `setValue`, the engine updates the DataInstance, evaluates affected
 * expressions, and writes only the changed paths to the Zustand store in a
 * single `setState` call. Zustand's shallow merge ensures unchanged paths
 * keep their old references — subscribers for those paths don't re-render.
 *
 * No custom subscription system, no notification code, no change detection
 * abstractions. Zustand handles all of it.
 *
 * ## Domain types
 *
 * The engine consumes domain `Form` + `Field[]` entities (via the normalized
 * doc's `fields`/`fieldOrder` maps). Internally it walks the fields as a
 * `FieldTreeNode` rose tree built at construction / schema refresh.
 */

import { v4 as uuidv4 } from "uuid";
import { createStore, type StoreApi } from "zustand/vanilla";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import { androidAppRequest } from "@/lib/commcare";
import {
	availableCasesNodeset,
	caseOptionsNodeset,
} from "@/lib/commcare/caseOptions";
import { formSharingPlan } from "@/lib/commcare/casePlacementPlan";
import { emitCasePropertyWirePath } from "@/lib/commcare/casePropertyWire";
import { lookupOptionsNodeset } from "@/lib/commcare/lookupOptions";
import { queriedChoicePaths } from "@/lib/commcare/queriedChoices";
import { fieldBindType } from "@/lib/commcare/xform/bindType";
import {
	activityWireContent,
	CONNECT_BLOCK_SHAPES,
} from "@/lib/commcare/xform/connectActivity";
import { bindCarriesConstraint } from "@/lib/commcare/xform/constraintMessage";
import {
	type XFormDataRootRuntimeAttributes,
	xformDataRootRuntimeAttributes,
} from "@/lib/commcare/xform/dataRootAttributes";
import { repeatCountBaseName } from "@/lib/commcare/xform/generatedNodes";
import {
	itextIdFor,
	itextProseSlot,
	itextTranslationUnitId,
} from "@/lib/commcare/xform/itextIds";
import { w } from "@/lib/commcare/xpath/wire/builders";
import type { WireTermBindings } from "@/lib/commcare/xpath/wire/fromExpression";
import { caseById, casePropertyStep } from "@/lib/commcare/xpath/wire/rowScope";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import type {
	BlueprintDoc,
	CaseSelectionCardinality,
	CaseType,
	DeviceCaseOptionsSource,
	Field,
	FieldProseSlot,
	Form,
	FormType,
	LabelTextSlot,
	LanguageTag,
	LookupOptionsSource,
	ProseAtomPart,
	QueriedOptionsSource,
	Uuid,
} from "@/lib/domain";
import {
	type ContainerField,
	caseScalarTextGuardIsChecked,
	caseWriteValueField,
	effectiveAppLocalization,
	fieldPreload,
	fieldProseTemplate,
	formCaseWriteViews,
	instantDatetimeValue,
	isCaptureFieldKind,
	isContainer,
	isReadableTemporalValue,
	LABEL_TEXT_SLOTS,
	orderedCaseOperations,
	prepareCaseScalarTextValue,
	proseSource,
} from "@/lib/domain";
import type { SubmittedActivity } from "@/lib/domain/connectSubmissionFacts";
import { isMatchAll, isMatchNone } from "@/lib/domain/expression/builders";
import { selectAnswerTokens } from "@/lib/domain/expression/choiceValue";
import {
	compilerBugMessage,
	unhandledKindMessage,
} from "@/lib/domain/expression/errors";
import type {
	FieldExpressionSlotRef,
	ProseSlotRef,
} from "@/lib/domain/expression/types";
import { fieldHasWorkerControl } from "@/lib/domain/fieldForm";
import { choiceSourceExpressions } from "@/lib/domain/fields";
import { choiceTableColumns } from "@/lib/domain/fields/selectOptionsSource";
import { formRootName } from "@/lib/domain/formAnswerRoot";
import type { FormBehaviorRole } from "@/lib/domain/forms";
import { resolveAppLanguage } from "@/lib/domain/localization";
import {
	effectiveQueryRepeatPlacement,
	type QueryRepeatPlacement,
} from "@/lib/domain/queryRepeatPlacement";
import {
	choiceLayoutForPlatform,
	usesNumberKeypad,
} from "@/lib/domain/questionDisplay";
import { directRepeatCountReference } from "@/lib/domain/repeatCount";
import { wireTimeOfDay } from "@/lib/domain/temporalValues";
import { filledProse } from "@/lib/domain/translationFill";
import {
	itextUnitTranslationId,
	snapshotTranslationUnits,
} from "@/lib/domain/translationUnits";
import { normalizeJavaIntegerLexical } from "@/lib/preview/xpath/javaInteger";
import {
	type QuestionMessage,
	questionChannelScope,
	receivedAnswer,
} from "../displayMessages";
import {
	JAVA_INT_MAX,
	JAVA_INT_MIN,
	readNumericAnswer,
} from "../numericAnswer";
import { type PreviewPlatformRules, previewPlatformRules } from "../platform";
import { runtimeMessage } from "../runtimeMessages";
import {
	androidCalendarCanBeEmpty,
	androidDatetimePickerValue,
} from "../workerCalendar";
import { toBoolean, xpathToString } from "../xpath/coerce";
import {
	type CaseBlank,
	type CaseBlanks,
	cacheBlank,
	casePropertyBlanks,
	evaluate,
	evaluateRuntime,
	setCasePropertyBlanks,
} from "../xpath/evaluator";
import { invokeGeneratedJavaRosaFunction } from "../xpath/generatedJavaRosaFunctions";
import {
	initializationContextNode,
	type XPathInitializationContext,
} from "../xpath/initializationContext";
import { javaRosaSplitOnSpaces } from "../xpath/javaString";
import type { XPathNode } from "../xpath/runtimeValues";
import {
	isXPathNodeSet,
	unpackXPathRuntimeValue,
	type XPathInstance,
} from "../xpath/runtimeValues";
import {
	type EvalContext,
	isXPathDate,
	type XPathFormText,
	type XPathValue,
} from "../xpath/types";
import type { VolatileObservation } from "../xpath/volatileValues";
import {
	serializeXPathWorkerValue,
	snapshotXPathWorkerInstance,
} from "../xpath/workerProjection";
import type { XPathWorkerInstances } from "../xpath/workerProtocol";
import { type AndroidAppReturn, androidAppWrites } from "./androidAppReturn";
import {
	type CoreAnswerType,
	castAnswerText,
	coreAnswerType,
	isRefusingAnswerType,
	realmTimeZone,
	SetvalueRefusal,
	type SetvalueRefusalCause,
	type SetvalueRefusalDetails,
	setvalueText,
} from "./answerCast";
import { calculatedAnswer, calculatedScalar } from "./calculatedAnswer";
import type {
	SubmissionAnswerEntry,
	SubmissionAttachmentReference,
	SubmissionMutation,
	SubmissionOperationAnswers,
} from "./caseDataBindingTypes";
import {
	androidInlineWidgetAnswer,
	type ChoiceAnswerDiagnostic,
	choiceAnswerDiagnostic,
} from "./choiceAnswerDiagnostic";
import { DataInstance, type DataInstanceSnapshot } from "./dataInstance";
import {
	caseBlocksReadAbsentWorkerKey,
	ownerMovesToNoPlace,
	PreviewDataRefusal,
	type PreviewDataRefusalReason,
	WORKER_INFORMATION_REFUSAL,
} from "./dataRefusal";
import { expressionReadsCaseDatabase } from "./expressionCaseReads";
import {
	controlValuePath,
	type FieldTreeNode,
	formFieldTrees,
} from "./fieldTree";
import {
	type FormExpressionRuntime,
	formExpressionRuntime,
	formSessionBindings,
} from "./formExpressionRuntime";
import { formReadsFormText, previewFormText } from "./formText";
import {
	previewSessionValues,
	previewUserPropertySlugMap,
	type ResolvedPreviewIdentity,
} from "./identity";
import {
	rebaseOntoContext,
	remapInstancePath,
	repeatRowsAtPath,
	stripIndices,
} from "./instancePaths";
import {
	resolveConstraintMessage,
	resolveConstraintMessageAsync,
	resolveLabel,
	resolveLabelAsync,
} from "./labelRefs";
import {
	checkedChoiceColumns,
	expressionLookupsCovered,
	formLogicLookupsCovered,
	lookupChoicesFromNodeset,
	lookupOptionsSourceCovered,
	type PreviewLookupData,
	predicateLookupsCovered,
} from "./lookupEvaluation";
import {
	numberKeypadStores,
	numberKeypadTyped,
	withKeypadRefused,
} from "./numberKeypad";
import { defaultPreviewDevice, type PreviewDevice } from "./previewDevice";
import { sessionInstancePathValue } from "./searchExpressionEvaluation";
import {
	availablePages,
	repeatPromptsBetween,
	resolveCurrentPage,
} from "./sectionPaging";
import {
	type CascadeChange,
	type ExpressionEvaluationPaths,
	type InitializationExpression,
	TriggerDag,
} from "./triggerDag";
import {
	type FieldState,
	fieldStatesEqual,
	type LookupChoice,
	lookupChoicesEqual,
	stringRecordsEqual,
} from "./types";
import { previewWorkerPropertyBinding } from "./workerExpressionBindings";
import {
	type CaseDatabaseSnapshot,
	INLINE_SEARCH_INPUT_INSTANCE_ID,
	type SearchResultsSnapshot,
	secondaryXPathInstances,
	xpathNodeAtPath,
} from "./xpathInstances";

/** The prose slot a field's own text sits in, which its references print
 * under. */
function fieldProseSlot(
	field: Field,
	slot: FieldProseSlot | "addFirstLabel" | "addLabel",
): ProseSlotRef {
	return { entity: "field", uuid: field.uuid, slot };
}

/** The label's other texts with their refs evaluated, by slot; undefined
 *  where none holds a ref. */
function resolvedLabelTextsOf(
	resolve: (slot: LabelTextSlot) => string | undefined,
): Readonly<Partial<Record<LabelTextSlot, string>>> | undefined {
	const entries = LABEL_TEXT_SLOTS.flatMap((slot) => {
		const value = resolve(slot);
		return value === undefined ? [] : [[slot, value] as const];
	});
	return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

function optionProseSlot(
	field: Field,
	optionUuid: Uuid,
	slot: "option_label" | "option_extended_text",
): ProseSlotRef {
	return {
		entity: "field",
		uuid: field.uuid,
		slot,
		member: { optionUuid },
	};
}

function javaIntegerLexical(
	lexical: string,
	invalidMessage: string,
	rangeMessage: string,
): number {
	const normalized = normalizeJavaIntegerLexical(lexical);
	if (normalized === undefined) throw new Error(invalidMessage);
	let integer: bigint;
	try {
		integer = BigInt(normalized);
	} catch {
		throw new Error(invalidMessage);
	}
	if (integer < JAVA_INT_MIN || integer > JAVA_INT_MAX) {
		throw new Error(rangeMessage);
	}
	return Number(integer);
}

/** Materialize the count through the same carrier JavaRosa receives. A direct
 * node is cast by `IntegerData.cast`, which accepts blank as zero at the repeat
 * boundary and otherwise requires an exact base-10 int lexical value. A
 * expression is first stored by a calculate in Nova's generated
 * `xsd:int` node: blank/NaN becomes null, doubles use Java's narrowing int
 * conversion, booleans round-trip through `BooleanData`'s `1`/`0` lexical,
 * and strings retain `IntegerData.cast`'s exact lexical validation. */
function materializedRepeatCount(
	directReference: boolean,
	value: XPathValue,
): number {
	if (directReference) {
		const lexical = xpathToString(value);
		if (lexical === "") return 0;
		return Math.max(
			0,
			javaIntegerLexical(
				lexical,
				"A direct repeat count must contain an exact base-10 integer.",
				"A direct repeat count is outside Java's integer range.",
			),
		);
	}

	return Math.max(0, repeatCountCarrierValue(value) ?? 0);
}

function repeatCountCarrierValue(value: XPathValue): number | undefined {
	if (typeof value === "number") {
		if (Number.isNaN(value)) return undefined;
		return Math.max(
			Number(JAVA_INT_MIN),
			Math.min(Number(JAVA_INT_MAX), Math.trunc(value)),
		);
	}
	if (typeof value === "boolean") return value ? 1 : 0;
	if (typeof value === "string") {
		if (value === "") return undefined;
		return javaIntegerLexical(
			value,
			"A hoisted repeat count must contain an exact base-10 integer when it evaluates to text.",
			"A hoisted repeat count is outside Java's integer range.",
		);
	}
	throw new Error("A date cannot be stored in an integer repeat count.");
}

export type AttachmentPathDisposition = "active" | "dormant" | "removed";
export interface InvalidFieldTarget {
	readonly fieldUuid: Uuid;
	readonly instancePath: string;
	readonly ancestorUuids: readonly Uuid[];
}

/**
 * One screen of the running form: the whole form (Web Apps draws every
 * question on one screen), one section (a sectioned form on Android), one
 * group shown on one screen (`fieldList`), or one question (an unsectioned form
 * on Android, which pages as Core's `FormEntryController.getQuestionPrompts`
 * collects its prompts).
 */
export interface FormScreenPage {
	readonly kind: "form" | "section" | "field-list" | "question";
	/** The form's, the section's, the group's or the question's uuid. Two
	 *  entries of one repeat share a uuid and never a `path`. */
	readonly uuid: Uuid;
	/** The screen's concrete instance path with repeat indexes, its identity:
	 *  `/data` for a whole-form screen, `/data/<section>` for a section,
	 *  `/data/visits[2]/note` for a question in an entry. */
	readonly path: string;
	/** Whether the page has anything to show: at least one effectively
	 *  visible descendant that is neither a container nor `hidden`. A label
	 *  counts (the device renders a trigger as a prompt). A page with
	 *  nothing to show is skipped, the way Android skips an empty or
	 *  all-irrelevant field-list. */
	readonly hasVisibleQuestions: boolean;
	/** Row insertion can reveal questions that do not exist yet. */
	readonly needsEntry?: boolean;
}

/**
 * Where Android's repeat prompt opens in a form without sections: after the
 * last screen of a repeat the worker adds to (or where the repeat stands,
 * when it has no entry yet), stepping Next asks whether to add an entry
 * (`FormEntryActivityUIController.java::createRepeatDialog`). Only a
 * user-added repeat outside a group shown on one screen has one: inside such
 * a group the screen is a field-list, and Core's `getQuestionPrompts` steps over the
 * new-repeat event while it collects one.
 */
export interface RepeatPromptPoint {
	readonly repeatUuid: Uuid;
	/** The repeat's concrete path, with the indexes of enclosing entries. */
	readonly repeatPath: string;
	readonly entryCount: number;
	/** The index in `formScreens()` of the last screen before the prompt;
	 *  -1 when no screen precedes it. */
	readonly afterScreen: number;
	/** Whether the repeat itself is relevant right now. */
	readonly visible: boolean;
}

/** Stable fallback for paths that don't exist in the engine. Frozen so
 *  Zustand selectors always return the same reference — no spurious re-renders. */
export const DEFAULT_ENGINE_STATE: FieldState = Object.freeze({
	path: "",
	value: "",
	visible: true,
	required: false,
	valid: true,
	touched: false,
});

/** The Zustand store type — flat map of XForm path → immutable FieldState. */
export type EngineStoreState = Record<string, FieldState>;

/**
 * Case data threaded into the engine, keyed by case-type NAME: the
 * loaded case under the module's own type plus one entry per ancestor
 * type in its parent chain (the shallowest row of a type owns the
 * namespace — `caseRowsToFormPreloads` builds the shape). Each inner
 * map is a flattened property bag: JSONB keys plus the canonical
 * scalar names (`case_id`, `date_opened`, …).
 */
export type CaseDataByType = Map<string, Map<string, string>>;

/**
 * The owning document and the active form's localized field view. The engine
 * derives its tree from those flat maps and compiles every expression with the
 * document's actual slot context.
 */
export interface FormEngineInput {
	readonly openingAssignments?: readonly import("./openingCaseAssignments").OpeningCaseAssignment[];
	/** Saved document supplies the owning module, catalogs, and expression slots. */
	doc: BlueprintDoc;
	/** Active form language, used by locale-sensitive JavaRosa functions. */
	language?: LanguageTag;
	/** The form entity (no nested fields). Frozen in place from the input's
	 *  first print (`printableDocOf`): an engine input is never written after
	 *  it is handed over. */
	form: Form;
	/**
	 * The form's name as its XForm carries it (`lib/domain/formWireName.ts`),
	 * which `/data/@name` reads. Absent, it is the stored name, which is the
	 * wire name of an app in one language.
	 */
	wireName?: string;
	/**
	 * The name the form's XForm gives each count-bound repeat's count node, by
	 * repeat uuid, from the form's plan of generated nodes
	 * (`lib/commcare/xform/generatedNodes.ts`); a count's evaluation context
	 * carries it. Absent, a count takes its base name, beside no collision.
	 */
	repeatCountNames?: Readonly<Record<string, string>>;
	/**
	 * The guard each case name and external id question carries, by field
	 * uuid (`lib/domain/caseScalarTextGuard.ts::caseScalarTextGuards`, which
	 * the emitter reads too). Absent, no question is guarded.
	 */
	caseScalarTextGuards?: Readonly<Record<string, CaseScalarTextGuard>>;
	/** The same visible case-name questions whose required bind HQ derives. */
	caseCreateNames?: ReadonlySet<Uuid>;
	/** Root case IDs with an entry datum or a ready action in data order. */
	readonly rootCaseCreates?: readonly {
		readonly uuid: Uuid;
		readonly datum?: string;
		readonly atField?: Uuid;
		readonly atEnd?: true;
		readonly exact?: true;
	}[];
	/** The form's uuid — used as the root key into `fieldOrder`. */
	formUuid: Uuid;
	/** Entry that opened this content. Identifies the receipt and capture scope. */
	entryUuid?: Uuid;
	entryRecordType?: string;
	requiresSelectedRecord?: boolean;
	/** Flat uuid→field map (the `doc.fields` slice). Frozen in place, every
	 *  field included, from the input's first print (`printableDocOf`). */
	fields: Record<string, Field>;
	/** Adjacency list from parent uuid → ordered child uuids (`doc.fieldOrder`).
	 *  Frozen in place, every list included, from the input's first print
	 *  (`printableDocOf`). */
	fieldOrder: Record<string, Uuid[]>;
	/** Complete case-type catalog used to admit own/direct-child writes. */
	caseTypes: readonly CaseType[];
	/**
	 * Cardinality authored on the owning module's case list. The default keeps
	 * direct engine consumers and historical fixtures on Nova's ordinary
	 * one-case behavior.
	 */
	caseSelectionCardinality?: CaseSelectionCardinality;
	/**
	 * The worker-property catalog.
	 *
	 * The whole entry rather than the print surface's `{ slug }` minimum,
	 * because two consumers here need different halves of it: printing
	 * resolves a `#user/*` ref by slug, and case-write admission checks a
	 * usercase destination against the declared entries. Narrowing this to
	 * what printing needs is what once made every declared worker detail read
	 * as undeclared to admission.
	 */
	userProperties?: BlueprintDoc["userProperties"];
	/**
	 * The owning module's Search prompts, so a `search-answer-ref` prints as
	 * `#search/<name>`. Only a no-matches registration form carries one, but
	 * the print surface needs the names wherever the form sits.
	 */
	searchInputs?: readonly { readonly uuid: Uuid; readonly name: string }[];
}

export type FormEngineAsyncResultMode = "scalar" | "nodeset-values-or-scalar";

/** The controller-owned browser runtime seam. FormEngine owns evaluation
 * order and immutable snapshots; the controller owns entry/revision fences. */
export interface FormEngineAsyncEvaluator {
	(
		source: string,
		path: string,
		resultMode: ChoiceProjection,
		stateOverrides?: Readonly<EngineStoreState>,
	): Promise<readonly LookupChoice[]>;

	(
		source: string,
		path: string,
		resultMode?: "scalar",
		stateOverrides?: Readonly<EngineStoreState>,
	): Promise<XPathValue>;
	(
		source: string,
		path: string,
		resultMode: "nodeset-values-or-scalar",
		stateOverrides?: Readonly<EngineStoreState>,
	): Promise<
		| XPathValue
		| { readonly kind: "nodeset-values"; readonly values: readonly string[] }
	>;
}

type InitializationValue =
	| XPathValue
	| { readonly kind: "nodeset-values"; readonly values: readonly string[] };
interface InitializationRead {
	readonly source: string;
	readonly path: string;
	readonly nodeset?: boolean;
	readonly carrier?: XPathInitializationContext;
}

export interface FormEngineRuntimeOptions {
	/** Signed entry namespace for newly created cases in repeat rows. */
	readonly entryKey?: string;
	/** A same-entry context/presentation rebuild, retaining row identity. */
	readonly restoredEntry?: {
		readonly checkpoint: FormEngineEntryCheckpoint;
		readonly preserveAllValues: boolean;
	};

	/** Capture additional ID setvalues on the authoritative opening evaluation. */
	readonly captureOpeningCaseIds?: boolean;
	/** Construct only the immutable form world. `initializeAsync` performs the
	 * structural/default/cascade stages before the controller publishes it. */
	readonly stagedAsync?: boolean;
	/** Browser controls see the controller's last publication while the
	 * worker is still settling an earlier answer. */
	readonly publishedChoices?: (
		path: string,
	) => readonly LookupChoice[] | undefined;
	/** Real browser form entries can carry the steps the worker performed. */
	readonly trackWorkerHistory?: boolean;
	readonly workerWidgetClock?: () => number;
	readonly viewerTimeZone?: string;
	/** The completed search's answers a no-matches registration form reads:
	 * prompt name → value, as the device's
	 * `search-input:results:inline` instance holds them. Absent (every other
	 * form, and a no-matches form previewed without a search) reads blank. */
	readonly searchAnswers?: ReadonlyMap<string, string>;
	/** The entry's session map, `session/data/<id>` → value
	 *  (`entrySessionData.ts`). Absent, no datum is valued and each reads
	 *  blank. */
	readonly sessionData?: Readonly<Record<string, string>>;
	readonly caseListLookupCounts?: readonly number[];
	/** The entry's several-case selections, datum id → case ids in
	 *  selection order, which a batch form reads as the selected-entities
	 *  instance under the datum's id. */
	readonly selectedCases?: Readonly<Record<string, readonly string[]>>;
	/** What the entry's search returned: in a search-first module's form,
	 *  the `results:inline` instance. Absent, the form has no search
	 *  results to read. */
	readonly searchResults?: SearchResultsSnapshot;
	readonly searches?: readonly CompletedFormSearch[];
	/** The device the form runs on (`previewDevice.ts`): the platform whose
	 *  screens, recalculation and day numbers the engine plays, and the
	 *  session context values it supplies. Absent means a Web Apps device with
	 *  a fresh id, never "no platform". */
	readonly device?: PreviewDevice;
	/** The simulated sensor reading available when this entry opens. */
	readonly locationFix?: DeviceLocation;
}

interface RepeatInitializationSnapshot {
	readonly count: number;
	readonly ids?: readonly string[];
}

type ValidationReadMode = "observe" | "answer" | "commit";

interface EvaluationWork extends ExpressionEvaluationPaths {
	/** Formplayer checked these answers before drawing the response tree. */
	readonly checkedWebAnswers?: readonly {
		readonly path: string;
		readonly value: string | undefined;
	}[];
	/** Rebuild the current screen's intent widgets during presentation. */
	readonly drawAndroidApps?: boolean;
	/** QuestionsView probes for a shared hint only on view construction. */
	readonly openingScreen?: boolean;
	/** The old prompts Android checks for reuse after an edit. */
	readonly priorPrompts?: ReadonlyMap<string, AndroidPromptText>;
}

interface AndroidPromptText {
	readonly field: Field;
	readonly slot: FieldProseSlot;
	text?: string;
}

/** Server-owned checkpoint for continuing one pinned form entry. */
export interface FormEngineEntryCheckpoint {
	readonly startedAt?: string;
	/** Null records that the simulated device had no fix at entry. */
	readonly locationFix?: DeviceLocation | null;
	readonly submissionInstanceId?: string;
	readonly instance: DataInstanceSnapshot;
	readonly state: EngineStoreState;
	readonly repeatKeys: readonly (readonly [string, readonly string[]])[];
	readonly pendingSectionRepeats: readonly (readonly [
		string,
		RepeatInitializationSnapshot,
	])[];
	readonly caseCreateIds?: Readonly<Record<string, string>>;
	/** App Test turns and local insertion rollbacks keep the same case snapshot. */
	readonly androidCaseBlanks?: {
		readonly entryKey: string;
		readonly reads: readonly CaseBlank[];
	};
	readonly workerHistory?: FormWorkerHistory;
	readonly activeSectionUuid?: Uuid;
	/** The screen the entry is on (`FormScreenPage.path`). */
	readonly activeScreenPath?: string;
	/** Every section has been entered, as a whole-form screen enters them. */
	readonly allSectionsEntered?: boolean;
}

export interface FormEngineWorkerWorld {
	readonly key: string;
	initialized: boolean;
	caseBlanks?: CaseBlanks;
	/** The form text the worker world holds, sent again when it changes. */
	formText?: XPathFormText;
	deviceTemplate?: NonNullable<
		ReturnType<FormExpressionRuntime["deviceProgram"]>
	>["template"];
	values: Map<string, string | number | boolean>;
	relevance: Map<string, boolean>;
	repeatCounts: Map<string, number>;
}

function isAsyncNodesetValues(
	value:
		| XPathValue
		| { readonly kind: "nodeset-values"; readonly values: readonly string[] },
): value is {
	readonly kind: "nodeset-values";
	readonly values: readonly string[];
} {
	return (
		"kind" in Object(value) &&
		(value as { kind?: string }).kind === "nodeset-values"
	);
}

/** A screen's identity is its path; a section's pager remembers its uuid. */
function pageUuid(page: FormScreenPage): string {
	return page.uuid;
}

/** Whether a group draws as a field-list on Android: Nova writes
 *  `appearance="field-list"` on exactly the groups holding `fieldList`
 *  (`lib/commcare/xform/builder.ts::buildContainer`), labelled or not. Any
 *  other group is transparent, its questions paged one per screen. A
 *  `compact` group is one of those: Core opens a group screen only for the
 *  whole appearance `field-list` (`FormEntryController.isHostWithAppearance`),
 *  and Android reads `compact` only as each widget's layout
 *  (`FormController.indexIsInCompact`). */
function groupDrawsAsFieldList(field: Field & { kind: "group" }): boolean {
	return field.fieldList === true;
}

const printableDocs = new WeakMap<FormEngineInput, BlueprintDoc>();

/** Keep the owning document and replace its active form's localized view.
 *  Runtime expression contexts retain every catalog and sibling identity.
 *  One printable document per input, so the answers remembered for it serve
 *  every reader of that input; where the input carries the document's own
 *  form and fields it is the document itself.
 *
 *  The input's `form`, `fields` and `fieldOrder` become parts of a settled
 *  document here (`settledEditOf`). Printed at the outermost level, Immer
 *  freezes them in place, all the way down, so from the first print they are
 *  frozen on the input too; printed while another recipe runs, they are
 *  copied and the copy frozen. An engine input is never written after it is
 *  handed over. */
function printableDocOf(input: FormEngineInput): BlueprintDoc {
	let printable = printableDocs.get(input);
	if (printable === undefined) {
		printable = settledEditOf(input.doc, (draft) => {
			draft.forms[input.formUuid] = input.form;
			draft.fields = input.fields;
			draft.fieldOrder = input.fieldOrder;
		});
		printableDocs.set(input, printable);
	}
	return printable;
}

/** The count node's name from the form's plan of generated nodes, or, for an
 *  input built without one, the name a count takes beside no collision. */
function repeatCountNameOf(
	planned: Readonly<Record<string, string>> | undefined,
): (repeat: Field) => string {
	return (repeat) =>
		(planned !== undefined && Object.hasOwn(planned, repeat.uuid)
			? planned[repeat.uuid]
			: undefined) ?? repeatCountBaseName(repeat.id);
}

/** A guarded question's case scalar: a case name (`reject`, blank refused)
 *  or an external id (`allow`). */
type CaseScalarTextGuard = Parameters<typeof prepareCaseScalarTextValue>[1];

/**
 * The guard half of a guarded question's constraint, `(<authored>) and
 * (<guard>)` on the device: the answer trimmed as Core trims a case scalar is
 * at most 255 units long, and for a case name not blank.
 */
function scalarTextGuardHolds(
	value: string,
	guard: CaseScalarTextGuard | undefined,
): boolean {
	return guard === undefined || prepareCaseScalarTextValue(value, guard).ok;
}

/**
 * The document surface a field's case writes are read from: the printable
 * document, whose form is the input's, so an edit to the form's case
 * operations is seen as soon as the input is re-supplied
 * (`refreshCaseWriteDoc`).
 */
function caseWriteDocOf(input: FormEngineInput): BlueprintDoc {
	return printableDocOf(input);
}

/**
 * Drop a select's answer tokens that are no longer among its live
 * choices — the device unselects a value its rebuilt choice list no
 * longer offers. Single-select clears wholesale; multi-select keeps
 * the surviving space-joined tokens in their original order.
 */
function retainSelection(
	kind: "single_select" | "multi_select",
	value: string,
	choices: readonly LookupChoice[],
): string {
	if (value === "") return value;
	const offered = new Set(choices.map((c) => c.value));
	if (kind === "single_select") {
		return offered.has(value) ? value : "";
	}
	const kept = value.split(" ").filter((token) => token && offered.has(token));
	const joined = kept.join(" ");
	return joined === value ? value : joined;
}

export class FormEngine {
	/** Zustand store holding per-path FieldState. Components subscribe
	 *  via `useStore(engine.store, s => s[path])` for surgical reactivity. */
	readonly store: StoreApi<EngineStoreState>;

	private instance: DataInstance;
	private dag: TriggerDag;

	private buildTriggerDag(): TriggerDag {
		const dag = new TriggerDag(this.rules.formBindOrder);
		dag.build(this.tree, this.expressions, this.rootPath);
		return dag;
	}
	/** Doc surface AST expression slots print against — the input's
	 *  field slice rooted at its one form. Rebuilt whenever the input
	 *  is re-supplied. */
	private printDoc: BlueprintDoc;

	private validationMessageSlot(field: Field) {
		return workerFieldProseSlot(
			field,
			"validate_msg",
			this.printDoc.forms[this.inputFormUuid] ?? {},
			this.device.platform,
		);
	}

	private inputFormUuid: Uuid;
	private readonly openingAssignments: NonNullable<
		FormEngineInput["openingAssignments"]
	>;
	private readonly entryUuid: Uuid;
	private requiresSelectedRecord: boolean;
	readonly #rootCaseCreates: FormEngineInput["rootCaseCreates"];
	private readonly openingCreateIds = new Map<Uuid, string>();
	private readonly openingOperationIdBindings = new Map<Uuid, WireExpr>();
	private expressions: FormExpressionRuntime;
	/** The document a field's case writes and its bind type are read from. */
	private caseWriteDoc: BlueprintDoc;
	private readonly entryKey?: string;
	private readonly selectedCases: Readonly<Record<string, readonly string[]>>;
	/** The input's case-scalar guards, by field uuid. */
	private scalarTextGuards: Readonly<Record<string, CaseScalarTextGuard>>;
	private caseCreateNames: ReadonlySet<Uuid>;
	/** The name the form's XForm gives a count-bound repeat's count node. */
	private repeatCountName: (repeat: Field) => string;
	/** Rose-tree of the active form's fields. Rebuilt on schema refresh so
	 *  every walker inside the engine agrees on the same snapshot. */
	private tree: FieldTreeNode[];
	private controls: FieldTreeNode[];
	containsControl: (outer: string, inner: string) => boolean;
	private caseData: CaseDataByType;
	/** The resolved identity worker reads see, fixed for the engine's
	 *  lifetime; an identity change rebuilds the engine so every computed
	 *  value agrees on one evaluation world. `null` (signed-out client
	 *  paint) reads every user slice as absent. */
	private previewIdentity: ResolvedPreviewIdentity | null;
	/** Where the form runs, an input beside the identity and never part of
	 * it. The engine reads its platform's rules once, here. */
	private readonly device: PreviewDevice;
	private readonly rules: PreviewPlatformRules;
	/** Every section is entered at once: a form shown on one screen
	 * initializes each section's rows when it opens, as Formplayer does when
	 * it walks the whole form. */
	private allSectionsEntered = false;
	/** Several-case forms never choose one selected row as their preload source. */
	private caseSelectionCardinality: CaseSelectionCardinality;
	private formType: FormType;
	private rootName: string;
	get rootPath(): string {
		return `/${this.rootName}`;
	}

	private formRootAttributes: XFormDataRootRuntimeAttributes;
	/** One Project lookup fixture snapshot captured for the engine's
	 *  LIFETIME — lookup-backed choices stay stable within a form
	 *  session (the wire's install/upgrade fixture semantic); the next
	 *  activation captures the builder session's refreshed cache.
	 *  `null` when the caller supplied none — evaluating a lookup
	 *  carrier then throws the validation-bypass invariant. */
	private lookupData: PreviewLookupData | null;
	/** Immutable secondary-instance world captured with this engine. */
	private secondaryInstances: ReadonlyMap<string, XPathInstance>;
	private readonly workerProperty: ReturnType<
		typeof previewWorkerPropertyBinding
	>;
	/** Secondary instances never change during one form entry. Serialize them
	 * once, then initialize each revision-scoped worker world with that frozen
	 * projection instead of recursively cloning the whole case/lookup database
	 * for every expression. */
	private secondaryWorkerSnapshots?: ReturnType<
		typeof snapshotXPathWorkerInstance
	>[];
	/** uuid → generic path cache for lookup-filter `formFields` bindings,
	 *  keyed by tree identity so every tree rebuild refreshes it lazily. */
	private fieldPathsCache: ReadonlyMap<Uuid, string> = new Map();
	private fieldPathsCacheTree: FieldTreeNode[] | undefined;
	private calendarPathTemplates: { path: string; kind: "date" | "datetime" }[] =
		[];
	private readonly androidAppPaths = new Set<string>();
	private androidAppInputs = new Map<
		string,
		{ signature: string; args: Parameters<typeof androidAppRequest>[0] }
	>();
	/** Live repeat-instance counts for the DAG's generic→concrete
	 *  materialization. Arrow property so it can pass as a bare callback. */
	private repeatCounts = (repeatPath: string): number =>
		this.instance.getRepeatCount(repeatPath);
	/** Render-only identities that survive positional compaction. */
	private repeatInstanceKeys = new Map<string, string[]>();
	private readonly asyncRuntime: boolean;
	private restoredEntry: FormEngineRuntimeOptions["restoredEntry"];
	private startedAt = new Date().toISOString();
	private locationFix: DeviceLocation | null;
	private submissionInstanceId = uuidv4();
	private pendingSectionRepeats = new Map<
		string,
		RepeatInitializationSnapshot
	>();
	private activeSectionUuid: Uuid | undefined;
	/** The screen the entry is on: a section's path, `/data` for a
	 * whole-form screen, a group's or a question's path on Android. */
	private activeScreenPath: string | undefined;
	private initializationStates: EngineStoreState | undefined;
	/** The states the last initialization program left: each condition it
	 * ran, which `publishInitializedSections` publishes. */
	private lastInitializationStates: EngineStoreState | undefined;
	/** Answers a worker-backed entry has shown but not yet applied to the
	 * instance: `settleValueChangesAsync` applies each after its request's
	 * opening pass (`beginRequest`), which reads the instance as it was
	 * before the request. */
	private stagedValues = new Map<string, string>();
	private readonly publishedChoices: FormEngineRuntimeOptions["publishedChoices"];
	private stagedWorkerAnswers = new Map<string, FormWorkerAnswer>();
	private workerHistoryInputs = new Map<string, string>();
	private workerActions = 0;
	private keypadRefusals = 0;
	private workerHistory?: {
		actions: FormWorkerAction[];
		reads: FormWorkerHistory["reads"][number][];
		widgetClocks: NonNullable<FormWorkerHistory["widgetClocks"]>[number][];
	};

	private initializationContext: XPathInitializationContext | undefined;
	private readonly presentationLanguage: LanguageTag | undefined;
	/** The search answers a no-matches form reads; empty outside an admitted
	 * no-matches launch. */
	private readonly searchAnswers: ReadonlyMap<string, string>;
	/** `session/data/<id>` reads: the entry's session map. */
	private readonly sessionData: Readonly<Record<string, string>>;
	/** The form's text table for `jr:itext` / `jr:choice-name`, for the
	 * document it was built from. */
	private formTextCache:
		| {
				readonly doc: BlueprintDoc;
				readonly text: XPathFormText | undefined;
		  }
		| undefined;
	private readonly hasCaseSnapshot: boolean;
	private readonly legacyTimeTags: ReadonlyMap<
		string,
		Readonly<Record<string, string>>
	>;
	private readonly choiceCaseNodes = new Map<string, XPathNode>();
	/** The zone a setvalue's cast reads calendars in: this realm's, the one
	 * every `XPathDate` the evaluator builds is read in. */
	private readonly castZone: string;
	private readonly workerWidgetClock?: () => number;
	/** The last refused insert of each repeat, by concrete repeat path. It
	 * stays until an insert of that repeat succeeds or the entry restarts. */
	private repeatInsertRefusals = new Map<string, SetvalueRefusalDetails>();
	/** The repeats whose rows Core refuses as soon as one exists, each with
	 * why: a case moved to the place of a worker assigned nowhere, or a case
	 * block that reads a worker-data key the worker's device lacks. */
	private readonly refusedRowRepeats: ReadonlyMap<
		Uuid,
		PreviewDataRefusalReason
	>;

	constructor(
		input: FormEngineInput,
		/** The owning module's case type. A case read names its own type, so
		 *  the engine keeps none beside the case data. */
		_moduleCaseType?: string,
		caseData?: CaseDataByType,
		previewIdentity?: ResolvedPreviewIdentity | null,
		lookupData?: PreviewLookupData | null,
		caseDatabase?: CaseDatabaseSnapshot | null,
		runtimeOptions: FormEngineRuntimeOptions = {},
	) {
		this.store = createStore<EngineStoreState>(() => ({}));
		this.entryKey = runtimeOptions.entryKey;
		this.selectedCases = runtimeOptions.selectedCases ?? {};
		if (
			formSharingPlan(input.doc, input.formUuid) &&
			caseDatabase?.workerGroups?.length !== 1
		)
			throw new PreviewDataRefusal({ kind: "group-count" });
		this.hasCaseSnapshot = caseDatabase != null;
		this.legacyTimeTags = new Map(
			caseDatabase?.rows.flatMap((row) =>
				row.legacy_time_tags === undefined
					? []
					: [[row.case_id, row.legacy_time_tags] as const],
			),
		);
		this.lookupData = lookupData ?? null;
		this.previewIdentity = previewIdentity ?? null;
		this.device =
			runtimeOptions.device ?? defaultPreviewDevice(input.doc, input.language);
		this.rules = previewPlatformRules(this.device.platform);
		this.locationFix = runtimeOptions.locationFix ?? null;
		this.workerProperty = previewWorkerPropertyBinding(
			this.previewIdentity?.session.context.userid,
			this.previewIdentity?.usercase,
			caseDatabase,
		);
		this.caseSelectionCardinality = input.caseSelectionCardinality ?? "single";
		this.formType = input.form.type;
		this.requiresSelectedRecord =
			input.requiresSelectedRecord ??
			(this.formType === "followup" || this.formType === "close");
		this.rootName = formRootName(input.form);
		this.formRootAttributes = xformDataRootRuntimeAttributes(
			input.wireName ?? input.form.name,
		);
		this.caseData = caseData ?? new Map();
		this.searchAnswers = runtimeOptions.searchAnswers ?? new Map();
		this.#rootCaseCreates = runtimeOptions.captureOpeningCaseIds
			? input.rootCaseCreates
			: undefined;
		this.sessionData = runtimeOptions.sessionData ?? {};
		const ownerWithoutPlace = ownerMovesToNoPlace(
			input.form.caseOperations,
			caseDatabase?.locations,
		);
		if (ownerWithoutPlace?.form === true)
			throw new PreviewDataRefusal({ kind: "owner-without-place" });
		const absentWorkerKey = caseBlocksReadAbsentWorkerKey(
			printableDocOf(input),
			{ uuid: input.formUuid, caseOperations: input.form.caseOperations },
			previewSessionValues(this.previewIdentity, this.device).user,
		);
		if (absentWorkerKey?.form === true)
			throw new PreviewDataRefusal(WORKER_INFORMATION_REFUSAL);
		const refusedRowRepeats = new Map<Uuid, PreviewDataRefusalReason>();
		for (const repeat of absentWorkerKey?.repeats ?? [])
			refusedRowRepeats.set(repeat, WORKER_INFORMATION_REFUSAL);
		for (const repeat of ownerWithoutPlace?.repeats ?? [])
			refusedRowRepeats.set(repeat, { kind: "owner-without-place" });
		this.refusedRowRepeats = refusedRowRepeats;
		this.secondaryInstances = secondaryXPathInstances({
			session: previewSessionValues(this.previewIdentity, this.device),
			lookupData: this.lookupData,
			caseDatabase: caseDatabase ?? null,
			caseTypes: input.caseTypes,
			sessionData: this.sessionData,
			caseListLookupCounts: runtimeOptions.caseListLookupCounts,
			searchAnswers: this.searchAnswers,
			...(runtimeOptions.selectedCases === undefined
				? {}
				: { selectedCases: runtimeOptions.selectedCases }),
			...(runtimeOptions.searches === undefined
				? {}
				: { searches: runtimeOptions.searches }),
			...(runtimeOptions.searchResults === undefined
				? {}
				: { searchResults: runtimeOptions.searchResults }),
			menus: input.doc.modules,
			searchResultsName:
				input.doc.modules[moduleUuidOfForm(input.doc, input.formUuid) ?? ""]
					?.searchResultsName,
			organization: input.doc,
		});
		for (const node of this.secondaryInstances
			.get("casedb")
			?.root()
			.children("casedb")[0]
			?.children("case") ?? []) {
			this.choiceCaseNodes.set(
				xpathToString(node.attributes("case_id")[0]?.value() ?? ""),
				node,
			);
		}
		({
			submitted: this.tree,
			controls: this.controls,
			contains: this.containsControl,
		} = formFieldTrees(
			input.formUuid,
			input.fields,
			input.fieldOrder,
			this.rootPath,
		));
		this.printDoc = printableDocOf(input);
		this.inputFormUuid = input.formUuid;
		this.openingAssignments = input.openingAssignments ?? [];
		this.entryUuid = input.entryUuid ?? input.formUuid;
		this.expressions = this.expressionRuntime();
		this.caseWriteDoc = caseWriteDocOf(input);
		this.scalarTextGuards = input.caseScalarTextGuards ?? {};
		this.caseCreateNames = input.caseCreateNames ?? new Set();
		this.repeatCountName = repeatCountNameOf(input.repeatCountNames);
		this.asyncRuntime = runtimeOptions.stagedAsync === true;
		this.publishedChoices = runtimeOptions.publishedChoices;
		this.castZone = runtimeOptions.viewerTimeZone ?? realmTimeZone();
		this.workerWidgetClock = runtimeOptions.workerWidgetClock;
		if (this.asyncRuntime && runtimeOptions.trackWorkerHistory) {
			const earlier = runtimeOptions.restoredEntry?.checkpoint.workerHistory;
			this.workerHistory = {
				actions: [...(earlier?.actions ?? [])],
				reads: [...(earlier?.reads ?? [])],
				widgetClocks: [...(earlier?.widgetClocks ?? [])],
			};
			for (const action of this.workerHistory.actions) {
				if (action.kind !== "answers") continue;
				for (const encoded of action.answers) {
					const raw = decodeWorkerAnswer(
						this.workerHistoryInputs.get(encoded.path),
						encoded,
					);
					if (raw) this.workerHistoryInputs.set(raw.path, raw.value);
				}
			}
		}
		this.restoredEntry = runtimeOptions.restoredEntry;
		this.presentationLanguage = input.language;

		this.instance = new DataInstance(this.formRootAttributes, this.rootName);
		this.instance.initFromFields(
			this.tree,
			this.rootPath,
			this.bindTypeOf,
			this.expressions.repeatCountCarriers,
		);
		this.seedFormMetadata();
		this.dag = this.buildTriggerDag();
		if (this.asyncRuntime) return;
		const restored = this.restoredEntry;
		this.restoredEntry = undefined;
		if (restored) {
			this.restoreEntryCheckpoint(restored.checkpoint);
			if (!restored.preserveAllValues) this.healEntryContext();
			else this.evaluateAllInto(true);
			this.rederiveInsertRefusals();
			this.refreshRestoredValidation(restored.checkpoint.state);
			return;
		}
		this.initializeModel(this.tree);
		const states: EngineStoreState = {};
		this.initStatesInto(states, this.tree);
		this.store.setState(states);
		this.commitInitialization();
		this.settleLiveRepeats();
		this.enterFirstScreen();
	}

	// ── Public API ───────────────────────────────────────────────────

	/** Android evaluates the localized descriptor from the whole saved form.
	 * Presence of an empty text is distinct from a missing key on disk. */
	async savedFormDescriptor(
		evaluateAsync?: FormEngineAsyncEvaluator,
	): Promise<string | undefined> {
		const carrier =
			this.printDoc.forms[this.inputFormUuid]?.savedFormDescriptorText?.carrier;
		if (!carrier) return undefined;
		const unit = snapshotTranslationUnits(this.printDoc).get(
			itextTranslationUnitId(carrier),
		);
		if (!unit) return undefined;
		const localization = effectiveAppLocalization(this.printDoc.localization);
		const language =
			this.presentationLanguage &&
			localization.languageOrder.includes(this.presentationLanguage)
				? this.presentationLanguage
				: localization.defaultLanguage;
		const template = filledProse(this.printDoc, unit, language);
		const slot = itextProseSlot(carrier);
		let descriptor = "";
		for (const part of template?.parts ?? []) {
			if (part.kind === "text") {
				descriptor += part.text;
			} else {
				const source = this.expressions.prose(part, slot);
				descriptor += xpathToString(
					evaluateAsync
						? await evaluateAsync(source, "/")
						: evaluate(source, this.createEvalContext("/")),
				);
			}
		}
		return descriptor;
	}

	/** Structured-clone projection for one evaluation: the world's instances
	 * on its first request, then only the values and relevance that changed. */
	/** The server signs this once with the authorized form opening. */
	initialCreateIds(): Readonly<Record<string, string>> | undefined {
		return this.openingCreateIds.size > 0
			? Object.fromEntries(this.openingCreateIds)
			: undefined;
	}

	/** Resolve the text Core reads as a pragma at the initialized form root. */
	async readBehaviorText(
		role: FormBehaviorRole,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<string | null> {
		const carrier = this.printDoc.forms[this.inputFormUuid]?.[role]?.carrier;
		if (!carrier) return null;
		const unitId = itextUnitTranslationId(carrier);
		const unit = snapshotTranslationUnits(this.printDoc).get(unitId);
		if (!unit) return null;
		const language = resolveAppLanguage(
			this.printDoc.localization,
			this.presentationLanguage ?? undefined,
		);
		const template = filledProse(this.printDoc, unit, language);
		const slot = itextProseSlot(carrier);
		const parts: string[] = [];
		for (const part of template.parts)
			parts.push(
				part.kind === "text"
					? part.text
					: xpathToString(
							await evaluateAsync(this.expressions.prose(part, slot), "/"),
						),
			);
		return parts.join("");
	}

	workerInstances(
		path: string,
		world?: FormEngineWorkerWorld,
		stateOverrides?: Readonly<EngineStoreState>,
	): XPathWorkerInstances {
		const context = this.createEvalContext(path, stateOverrides);
		const deviceTemplate = this.expressions.deviceProgram()?.template;
		const address = (node: EvalContext["contextNode"]) =>
			node === undefined
				? undefined
				: { instanceId: node.instanceId, path: node.path };
		const currentRelevance =
			deviceTemplate === undefined
				? this.effectiveRelevanceByPath(stateOverrides)
				: new Map<string, boolean>();
		const physicalNodes = new Map<string, XPathNode>();
		if (deviceTemplate !== undefined && context.mainInstance !== undefined) {
			const visit = (node: XPathNode) => {
				physicalNodes.set(node.path, node);
				currentRelevance.set(node.path, node.isRelevant());
				for (const attribute of node.attributes()) visit(attribute);
				for (const child of node.children()) visit(child);
			};
			visit(context.mainInstance.root());
		}
		const currentValues =
			deviceTemplate === undefined
				? new Map(
						this.instance.xpathValueEntries(
							(relevancePath) => currentRelevance.get(relevancePath) ?? true,
						),
					)
				: new Map(
						[...physicalNodes].map(([path, node]) => {
							const value = node.value();
							return [
								path,
								isXPathDate(value)
									? JSON.stringify(serializeXPathWorkerValue(value))
									: value,
							];
						}),
					);
		const currentRepeatCounts = new Map(
			this.instance.xpathRepeatCountEntries(),
		);
		const topologyChanged =
			world !== undefined &&
			(world.deviceTemplate !== deviceTemplate ||
				world.values.size !== currentValues.size ||
				[...currentValues.keys()].some((key) => !world.values.has(key)) ||
				world.relevance.size !== currentRelevance.size ||
				[...currentRelevance.keys()].some((key) => !world.relevance.has(key)) ||
				world.repeatCounts.size !== currentRepeatCounts.size ||
				[...currentRepeatCounts].some(
					([key, count]) => world.repeatCounts.get(key) !== count,
				));
		const initializeWorld =
			world !== undefined && (!world.initialized || topologyChanged);
		// A Decimal changing from 0 to -0 changes its reciprocal.
		const changedValues =
			world === undefined || initializeWorld
				? []
				: [...currentValues].flatMap(([valuePath, value]) =>
						Object.is(world.values.get(valuePath), value)
							? []
							: [
									{
										path: valuePath,
										value: serializeXPathWorkerValue(
											physicalNodes.get(valuePath)?.value() ??
												(context.mainInstance === undefined
													? undefined
													: xpathNodeAtPath(
															context.mainInstance,
															valuePath,
														)?.value()) ??
												value,
										),
									},
								],
					);
		const changedRelevance =
			world === undefined || initializeWorld
				? []
				: [...currentRelevance].flatMap(([relevancePath, relevant]) =>
						world.relevance.get(relevancePath) === relevant
							? []
							: [{ path: relevancePath, relevant }],
					);
		const formText = this.formText();
		const sendFormText =
			formText !== undefined &&
			(world === undefined || initializeWorld || world.formText !== formText);
		if (world !== undefined) {
			world.initialized = true;
			world.values = currentValues;
			world.relevance = currentRelevance;
			world.repeatCounts = currentRepeatCounts;
			world.formText = formText;
			world.deviceTemplate = deviceTemplate;
		}
		const carrierParent = context.contextNode?.parent();
		const initializationContext =
			this.initializationContext === undefined || deviceTemplate === undefined
				? this.initializationContext
				: {
						...this.initializationContext,
						parentPath:
							(this.initializationContext.attribute === undefined
								? carrierParent
								: carrierParent?.parent()
							)?.path ?? this.initializationContext.parentPath,
					};
		const sendSecondary = world === undefined || initializeWorld;
		const caseRoot = this.secondaryInstances.get("casedb")?.root();
		const caseBlanks = caseRoot && casePropertyBlanks(caseRoot);
		const sendCaseBlanks = sendSecondary || world?.caseBlanks !== caseBlanks;
		if (world) world.caseBlanks = caseBlanks;
		if (sendSecondary)
			this.secondaryWorkerSnapshots ??= [
				...this.secondaryInstances.values(),
			].map(snapshotXPathWorkerInstance);
		return {
			...(world === undefined ? {} : { worldKey: world.key, initializeWorld }),
			...(context.locale === undefined ? {} : { locale: context.locale }),
			...(sendFormText ? { formText } : {}),
			...(context.mainInstance === undefined ||
			(world !== undefined && !initializeWorld)
				? {}
				: { main: snapshotXPathWorkerInstance(context.mainInstance) }),
			...(sendSecondary && { secondary: this.secondaryWorkerSnapshots }),
			...(sendCaseBlanks && caseBlanks && { caseBlanks }),
			...(changedValues.length === 0 ? {} : { pathValues: changedValues }),
			...(changedRelevance.length === 0
				? {}
				: { pathRelevance: changedRelevance }),
			contextPath: context.contextPath,
			...(initializationContext === undefined ? {} : { initializationContext }),
			position: context.position,
			contextNode: address(context.contextNode),
			originalContextNode: address(context.originalContextNode),
		};
	}

	createWorkerWorld(key: string): FormEngineWorkerWorld {
		return {
			key,
			initialized: false,
			values: new Map(),
			relevance: new Map(),
			repeatCounts: new Map(),
		};
	}

	/** Keep a case tree through changes to the main form's topology and
	 * worker revisions. Formplayer reloads that tree on its next request.
	 * Android retains it as long as this form stays open. */
	recordCaseBlanks(reads?: readonly CaseBlank[]): void {
		if (!reads) return;
		const root = this.secondaryInstances.get("casedb")?.root();
		if (root) for (const [row, name] of reads) cacheBlank(root, row, name);
	}

	private resetCaseBlanks(): void {
		const root = this.secondaryInstances.get("casedb")?.root();
		if (root) setCasePropertyBlanks(root, new Map());
	}

	/** Ready values belong to this entry even when its document is reprojected. */
	private seedFormMetadata(): void {
		const session = previewSessionValues(
			this.previewIdentity,
			this.device,
		).context;
		const withLocation = this.hasLocationMetadata();
		const fix = this.submissionLocationFix();
		this.instance.setFormMetadata(withLocation, {
			"device-id": session.deviceid ?? "",
			"started-at": this.startedAt,
			username: session.username ?? "",
			"worker-id": session.userid ?? "",
			"instance-id": this.submissionInstanceId,
			"app-version": session.appversion ?? "",
			...(withLocation && {
				location:
					fix === undefined
						? ""
						: formatGeopoint({
								lat: fix.latitude,
								lon: fix.longitude,
								alt: fix.altitude,
								accuracy: fix.accuracy,
							}),
			}),
		});
	}

	private hasLocationMetadata(): boolean {
		return capturesDeviceLocation(
			this.printDoc,
			this.printDoc.forms[this.inputFormUuid],
		);
	}

	submissionLocationFix(): DeviceLocation | undefined {
		return this.rules.automaticLocation && this.hasLocationMetadata()
			? (this.locationFix ?? undefined)
			: undefined;
	}

	/** HQ updates the final timestamp and drift on full form revalidation. */
	private refreshClosingMetadata(): string[] {
		const finished = this.instance.formMetadataPath("finished-at");
		const drift = this.instance.formMetadataPath("clock-drift");
		this.instance.set(finished, new Date().toISOString());
		this.instance.set(
			drift,
			previewSessionValues(this.previewIdentity, this.device).context.drift ??
				"",
		);
		return [finished, drift];
	}

	/** Lookup fixture revision captured by this form entry. */
	lookupDataSnapshot(): PreviewLookupData | null {
		return this.lookupData;
	}

	get tracksWorkerHistory() {
		return this.workerHistory !== undefined;
	}

	/** How many worker actions this entry has taken, history or not. Every
	 * change a worker makes to what the form holds is one. A typed answer the
	 * number keypad refuses is not, since the instance keeps its earlier
	 * answer, but it still makes the entry invalid; `keypadRefusalCount`
	 * counts those. An unchanged pair of counts means the entry is exactly as
	 * an earlier pass over it left it. */
	get workerActionCount(): number {
		return this.workerActions;
	}

	/** How many typed answers the number keypad has refused in this entry.
	 * Each shows the keypad's message and leaves the entry invalid without a
	 * worker action. */
	get keypadRefusalCount(): number {
		return this.keypadRefusals;
	}

	recordWorkerAction(action: FormWorkerAction): void {
		this.workerActions++;
		if (!this.workerHistory) return;
		if (action.kind === "answers") {
			const answers = action.answers.map((answer) => {
				const encoded = encodeWorkerAnswer(
					this.workerHistoryInputs.get(answer.path),
					answer,
				);
				this.workerHistoryInputs.set(answer.path, answer.value);
				return encoded;
			});
			this.workerHistory.actions.push({ ...action, answers });
		} else {
			this.workerHistory.actions.push(action);
		}
	}

	recordWorkerReading(
		path: string,
		source: string,
		values: readonly VolatileObservation[] | undefined,
	): void {
		const history = this.workerHistory;
		if (history && values?.length)
			history.reads.push({
				step: history.actions.length,
				path,
				source,
				values: [...values],
			});
	}

	private readonly widgetNow = (): number => {
		if (this.workerWidgetClock) return this.workerWidgetClock();
		const value = Date.now();
		const history = this.workerHistory;
		if (history)
			history.widgetClocks.push({ step: history.actions.length, value });
		return value;
	};

	private widgetToday(now: number): string {
		return instantDatetimeValue(now, this.castZone).slice(0, 10);
	}

	hasStagedValue(path: string): boolean {
		return this.stagedValues.has(path);
	}

	/** Keep all initialized values and topology. Replaying just answers would
	 * rerun defaults and query-repeat initialization at the wrong time. */
	entryCheckpoint(continuation?: "same-entry"): FormEngineEntryCheckpoint {
		const root =
			continuation === "same-entry" && this.rules.recalculation === "on-change"
				? this.secondaryInstances.get("casedb")?.root()
				: undefined;
		const blanks = root && casePropertyBlanks(root);
		return structuredClone({
			...(this.entryKey &&
				blanks?.size && {
					androidCaseBlanks: {
						entryKey: this.entryKey,
						reads: Array.from(blanks, ([row, names]) =>
							Array.from(names, (name): CaseBlank => [row, name]),
						).flat(),
					},
				}),
			startedAt: this.startedAt,
			locationFix: this.locationFix,
			submissionInstanceId: this.submissionInstanceId,
			instance: this.instance.checkpoint(),
			state: this.store.getState(),
			repeatKeys: [...this.repeatInstanceKeys],
			pendingSectionRepeats: [...this.pendingSectionRepeats],
			...(this.openingCreateIds.size > 0 && {
				caseCreateIds: this.initialCreateIds(),
			}),
			workerHistory: this.workerHistory,
			activeSectionUuid: this.activeSectionUuid,
			activeScreenPath: this.activeScreenPath,
			allSectionsEntered: this.allSectionsEntered,
		});
	}

	/** Restore the entry before any evaluation. Test journeys require the same
	 * pinned blueprint and identity. Controller-owned context rebuilds explicitly
	 * heal untouched defaults afterward; this is never a client submission input. */
	restoreEntryCheckpoint(checkpoint: FormEngineEntryCheckpoint): void {
		this.resetCaseBlanks();
		const blanks = checkpoint.androidCaseBlanks;
		if (
			blanks &&
			this.rules.recalculation === "on-change" &&
			blanks.entryKey === this.entryKey
		)
			this.recordCaseBlanks(blanks.reads);
		this.startedAt = checkpoint.startedAt ?? this.startedAt;
		if (checkpoint.locationFix !== undefined)
			this.locationFix = checkpoint.locationFix;
		this.submissionInstanceId =
			checkpoint.submissionInstanceId ?? this.submissionInstanceId;
		this.instance.restoreCheckpoint(checkpoint.instance);
		this.seedFormMetadata();
		this.openingCreateIds.clear();
		this.openingOperationIdBindings.clear();
		for (const [uuid, id] of Object.entries(checkpoint.caseCreateIds ?? {})) {
			this.openingCreateIds.set(uuid as Uuid, id);
			this.openingOperationIdBindings.set(uuid as Uuid, w.str(id));
		}
		this.pendingSectionRepeats = new Map(checkpoint.pendingSectionRepeats);
		this.activeSectionUuid = checkpoint.activeSectionUuid;
		this.activeScreenPath = checkpoint.activeScreenPath;
		this.allSectionsEntered = checkpoint.allSectionsEntered === true;
		this.repeatInstanceKeys = new Map(
			checkpoint.repeatKeys.map(([path, keys]) => [path, [...keys]]),
		);
		this.dag = this.buildTriggerDag();
		const state = structuredClone(checkpoint.state);
		for (const [path, saved] of Object.entries(state)) {
			if (this.caseCreateNames.size > 0 || saved.authoredRequired !== undefined)
				state[path] = this.reprojectRequired(this.findField(path), saved);
		}
		this.repeatInsertRefusals = new Map(
			Object.entries(state).flatMap(([path, fieldState]) =>
				fieldState.insertRefusal === undefined
					? []
					: [[path, fieldState.insertRefusal] as const],
			),
		);
		this.store.setState(state, true);
		this.drawAndroidCalendarPickers(this.activeScreenPath);
	}

	/** Local required/type errors have no validation DAG node. Constraint
	 * settlement may clear a restored blank field's required error, so use the
	 * checkpoint's invalid paths as well as current errors. Revalidate current
	 * values in this language without touching previously clean fields. */
	private refreshRestoredValidation(restoredState: EngineStoreState): void {
		const updates: EngineStoreState = {};
		for (const [path, state] of Object.entries(this.store.getState())) {
			if (restoredState[path]?.valid === false || !state.valid)
				this.validateAndCollect(path, state, updates);
		}
		if (Object.keys(updates).length > 0) this.store.setState(updates);
	}

	private async refreshRestoredValidationAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
		restoredState: EngineStoreState,
	): Promise<void> {
		const updates: EngineStoreState = {};
		for (const [path, state] of Object.entries(this.store.getState())) {
			if (restoredState[path]?.valid === false || !state.valid)
				await this.validateAndCollectAsync(path, state, updates, evaluateAsync);
		}
		if (Object.keys(updates).length > 0) this.store.setState(updates);
	}

	/** Complete scoped initialization actions before publishing question state. */
	async initializeAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		if (!this.asyncRuntime) {
			throw new Error("Async initialization requires a staged FormEngine.");
		}
		const restored = this.restoredEntry;
		this.restoredEntry = undefined;
		if (restored) {
			this.restoreEntryCheckpoint(restored.checkpoint);
			if (!restored.preserveAllValues)
				await this.healEntryContextAsync(evaluateAsync);
			else await this.settleAsync(evaluateAsync);
			await this.rederiveInsertRefusalsAsync(evaluateAsync);
			await this.refreshRestoredValidationAsync(
				evaluateAsync,
				restored.checkpoint.state,
			);
			return;
		}
		this.dag = this.buildTriggerDag();
		await this.initializeModelAsync(this.tree, evaluateAsync);
		const states: EngineStoreState = {};
		this.initStatesInto(states, this.tree);
		this.store.setState(states, true);
		await this.commitInitializationAsync(evaluateAsync);
		await this.settleLiveRepeatsAsync(evaluateAsync);
		await this.enterFirstScreenAsync(evaluateAsync);
	}

	async setValueAsync(
		path: string,
		value: string,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		/* An answer the platform refused opens no request: Web Apps sends
		 * Formplayer nothing it refuses. */
		if (!this.setValue(path, value)) return;
		await this.settleValueChangesAsync([path], evaluateAsync);
		await this.reenterActiveScreenAsync(evaluateAsync);
	}

	/** Reconcile every raw value staged since the previous worker revision in
	 * one topological pass. A newer browser event can retire an older revision,
	 * so the controller retains all staged paths until this pass succeeds. */
	async settleValueChangesAsync(
		paths: readonly string[],
		evaluateAsync: FormEngineAsyncEvaluator,
		beforeInsertion?: () => void,
		recordAnswers = false,
	): Promise<void> {
		const staged = paths.map((path) => ({
			path,
			value: this.stagedValues.get(path),
			answer: this.stagedWorkerAnswers.get(path),
		}));
		if (recordAnswers) {
			const answers = staged.flatMap(({ answer }) => (answer ? [answer] : []));
			/* An entry with no history still counts the answer it applies. */
			if (
				this.workerHistory
					? answers.length > 0
					: staged.some(({ value }) => value !== undefined)
			)
				this.recordWorkerAction({ kind: "answers", answers });
		}
		await this.beginRequestAsync(evaluateAsync);
		const priorPrompts = this.androidPromptsBeforeEdit(
			staged.map(({ path, answer }) => answer?.androidApp ?? path),
		);
		if (priorPrompts)
			for (const [path, probe] of priorPrompts)
				await this.readAndroidTextAsync(path, probe, evaluateAsync);
		const updates: EngineStoreState = {};
		for (const { path, value, answer } of staged) {
			if (value === undefined) continue;
			if (
				this.webAnswerReadsChoices(path, value) &&
				(await this.webChoiceMovedAsync(
					path,
					value,
					evaluateAsync,
					answer?.choicePositions,
				))
			)
				updates[path] = this.refusedWebChoice(this.store.getState()[path]);
			this.instance.set(path, value);
			if (this.store.getState()[path]?.captureFileName === value)
				this.setCaptureName(path, value);
			if (
				this.stagedValues.get(path) === value &&
				this.stagedWorkerAnswers.get(path) === answer
			) {
				this.stagedValues.delete(path);
				this.stagedWorkerAnswers.delete(path);
			}
		}
		// Formplayer checks the answer's own constraint before Core commits it
		// and triggers readers of that answer (FormEntryController.answerQuestion).
		const checkFirst = this.rules.recalculation === "every-request";
		const cascade = () =>
			this.evaluateWorkAsync(
				{
					...this.cascadeWork(paths.map((anchor) => ({ anchor }))),
					checkedWebAnswers: checkFirst ? staged : undefined,
					drawAndroidApps: true,
					priorPrompts,
				},
				evaluateAsync,
			);
		if (!checkFirst) await cascade();
		for (const path of paths) {
			const current = updates[path] ?? this.store.getState()[path];
			if (current === undefined) continue;
			await this.evaluateValidationAndCollectAsync(
				path,
				current,
				updates,
				evaluateAsync,
				checkFirst ? "answer" : "observe",
			);
			this.recordAcceptedAnswer(updates[path] ?? current, updates);
		}
		if (Object.keys(updates).length > 0) this.store.setState(updates);
		if (checkFirst) await cascade();
		await this.settleLiveRepeatsAsync(evaluateAsync, beforeInsertion);
		this.drawAndroidCalendarPickers(this.activeScreenPath);
	}

	async touchAsync(
		path: string,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		this.markTouched(path);
		const current = this.store.getState()[path];
		if (!current) return;
		// Blur does not introduce required errors. Keep a blank required answer's
		// existing verdict, including a warning already published by submission.
		if (
			(current.required && !current.value) ||
			this.hasWebAnswerVerdict(current)
		)
			return;
		const updates: EngineStoreState = { [path]: current };
		await this.evaluateValidationAndCollectAsync(
			path,
			current,
			updates,
			evaluateAsync,
		);
		this.store.setState(updates);
	}

	/** JsonActionUtils.getAnswerData resolves a selection index against the
	 * prompt's itemset before checking or committing the answer, on Submit
	 * too. Keep its case reads. Only the response tree can replace the
	 * displayed choices or unselect an answer. A blank has no index. */
	private webAnswerReadsChoices(path: string, value: string): boolean {
		return (
			this.rules.recalculation === "every-request" &&
			value !== "" &&
			this.dag.presentsCases(path) &&
			this.dag.getExpressions(path).some(({ type }) => type === "choices")
		);
	}

	private webChoiceMoved(
		path: string,
		value: string,
		positions?: readonly number[],
	): boolean {
		const refreshed: EngineStoreState = {};
		this.evaluateAndCollect(path, refreshed, new Set(), "compare-choices");
		return this.changedWebPosition(
			path,
			value,
			refreshed[path]?.choices,
			positions,
		);
	}

	private async webChoiceMovedAsync(
		path: string,
		value: string,
		evaluate: FormEngineAsyncEvaluator,
		positions?: readonly number[],
	): Promise<boolean> {
		const refreshed: EngineStoreState = {};
		await this.evaluateAndCollectAsync(
			path,
			refreshed,
			evaluate,
			new Set(),
			"compare-choices",
		);
		return this.changedWebPosition(
			path,
			value,
			refreshed[path]?.choices,
			positions,
		);
	}

	/** Web Apps posts positions in the displayed itemset. Formplayer
	 * resolves those positions on a fresh request, before the caption
	 * reads that can change which cases match. Never substitute another
	 * case for one the worker selected. A change elsewhere in the list
	 * and a code never offered by the widget keep their usual behavior. */
	private changedWebPosition(
		path: string,
		value: string,
		refreshed: readonly LookupChoice[] | undefined,
		positions?: readonly number[],
	): boolean {
		const displayed = this.store.getState()[path]?.choices;
		if (positions)
			return !this.webPositionsMatch(path, value, positions, [
				refreshed ?? displayed,
			]);
		if (!refreshed || !displayed) return false;
		const codes = this.webChoiceCodes(path, value);
		if (!codes) return false;
		// Core's FormEntryPrompt.getAnswerValue maps each held code to
		// the first matching row, even when several choices share a code.
		const chosen = new Set(codes);
		return displayed.some(
			(row, index) =>
				chosen.delete(row.value) && refreshed[index]?.value !== row.value,
		);
	}

	private webPositionsMatch(
		path: string,
		value: string,
		positions: readonly number[],
		lists: Iterable<readonly LookupChoice[] | undefined>,
	): boolean {
		const codes = this.webChoiceCodes(path, value);
		if (!codes || !positions.length || positions.length !== codes.length)
			return false;
		// All the checked rows must have appeared together in one list.
		for (const choices of lists)
			if (
				choices &&
				codes.every((code, i) => choices[positions[i]]?.value === code)
			)
				return true;
		return false;
	}

	private webChoiceCodes(path: string, value: string) {
		if (!value) return;
		const field = this.webCaseChoiceField(path);
		if (!field) return;
		return field.kind === "multi_select" ? selectAnswerTokens(value) : [value];
	}

	private webCaseChoiceField(path: string) {
		if (this.rules.recalculation !== "every-request") return;
		const field = this.findField(path);
		if (field?.kind !== "single_select" && field?.kind !== "multi_select")
			return;
		if (usesWebCaseChoices(field.optionsSource)) return field;
	}

	private refusedWebChoice(state: FieldState): FieldState {
		return {
			...state,
			webChoiceRefused: true,
			edited: true,
			touched: true,
			valid: false,
			errorMessage: runtimeMessage(
				this.presentationLanguage,
				"selectionUnavailable",
			),
		};
	}

	/** Formplayer compares the non-null values of the submitted answer and
	 * the current initialized instance before asking Core to validate again.
	 * An answer Core already refused is never the accepted instance value. */
	private checksChangedAnswersOnly(): boolean {
		return (
			this.rules.webAppsFormPragmas &&
			this.printDoc.forms[this.inputFormUuid]?.validateChangedAnswersText !==
				undefined
		);
	}

	/** Core commits a blank answer to a question that is not required, so the
	 *  instance then holds nothing to compare a later answer with; a blank
	 *  required answer is refused and never committed. */
	private recordAcceptedAnswer(state: FieldState, updates: EngineStoreState) {
		if (!this.checksChangedAnswersOnly() || !state.valid || state.keypadRefused)
			return;
		const accepted = state.value
			? state.value
			: state.required
				? state.acceptedAnswer
				: undefined;
		if (state.acceptedAnswer !== accepted)
			updates[state.path] = { ...state, acceptedAnswer: accepted };
	}

	private acceptUnchangedOnSubmit(
		state: FieldState,
		updates: EngineStoreState,
	): boolean {
		if (
			!this.checksChangedAnswersOnly() ||
			!state.value ||
			state.keypadRefused ||
			state.webChoiceRefused ||
			(state.edited && state.value !== state.acceptedAnswer)
		)
			return false;
		if (!state.valid || state.errorMessage)
			updates[state.path] = { ...state, valid: true, errorMessage: undefined };
		return true;
	}

	async validateAllAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<boolean> {
		await this.evaluateWorkAsync(
			this.dag.getAffectedWork(
				this.refreshClosingMetadata(),
				this.repeatCounts,
			),
			evaluateAsync,
		);
		return this.validateWhereAsync(() => true, evaluateAsync, "commit", true);
	}

	/** Read the current questions' validation without committing a screen or answering its messages. */
	async observeValidationAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<boolean> {
		return this.validateWhereAsync(() => true, evaluateAsync, "observe");
	}

	async validateSectionAsync(
		sectionUuid: Uuid,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<boolean> {
		const section = this.controls.find(
			(node) => node.field.uuid === sectionUuid,
		);
		if (section === undefined || section.field.kind !== "section") return true;
		const root = controlValuePath(section, this.rootPath);
		return this.validateWhereAsync(
			(path) => this.containsControl(root, path),
			evaluateAsync,
		);
	}

	async settleAsync(evaluateAsync: FormEngineAsyncEvaluator): Promise<void> {
		// A document edit can change a widget's inputs without changing
		// the current screen. Use the same isolated evaluator as the edit.
		await this.evaluateAllIntoAsync(evaluateAsync, true);
	}

	private async evaluateAllIntoAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
		drawAndroidApps = false,
	): Promise<void> {
		const paths = this.getAllPaths();
		await this.evaluateWorkAsync(
			{ values: paths, required: paths, drawAndroidApps },
			evaluateAsync,
		);
		await this.settleLiveRepeatsAsync(evaluateAsync);
	}

	/** Worker-backed `addRepeat`. Returns the new index, or `undefined` when
	 * CommCare refuses the insert; the entry is then exactly as it was before
	 * the call, apart from the repeat's `insertRefusal`. */
	async addRepeatAsync(
		repeatPath: string,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<number | undefined> {
		const checkpoint = this.entryCheckpoint("same-entry");
		let index: number;
		try {
			await this.beginRequestAsync(evaluateAsync);
			index = await this.insertRepeatRowAsync(repeatPath, evaluateAsync);
		} catch (error) {
			this.refuseInsert(repeatPath, checkpoint, error);
			return undefined;
		}
		this.clearInsertRefusal(repeatPath);
		await this.settleLiveRepeatsAsync(evaluateAsync);
		return index;
	}

	/** `insertRepeatRow` with the new entry's starting values evaluated by the
	 * worker. */
	private async insertRepeatRowAsync(
		repeatPath: string,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<number> {
		const index = this.addRowInstance(repeatPath);
		const prefix = `${repeatPath}[${index}]`;
		const children = this.findTreeNode(repeatPath)?.children ?? [];
		await this.initializeModelAsync(
			children,
			evaluateAsync,
			prefix,
			repeatPath,
		);
		await this.commitInitializationAsync(evaluateAsync);
		return index;
	}

	async removeRepeatAsync(
		repeatPath: string,
		index: number,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= this.instance.getRepeatCount(repeatPath)
		)
			return;
		await this.beginRequestAsync(evaluateAsync);
		this.removeRepeat(repeatPath, index);
		await this.evaluateWorkAsync(
			this.cascadeWork([{ anchor: `${repeatPath}[${index}]` }]),
			evaluateAsync,
		);
		await this.settleLiveRepeatsAsync(evaluateAsync);
	}

	/** Set a value and trigger recalculation cascade. Only changed paths
	 *  are written to the store — Zustand's shallow merge keeps unchanged
	 *  paths' references stable, so their subscribers skip re-rendering.
	 *  Returns whether the instance takes the answer: false for one the
	 *  platform's number keypad refused or a case selection that doesn't
	 *  match the displayed rows. Neither opens a request. */
	setValue(
		path: string,
		typed: string,
		{
			androidApp,
			widgetTime: replayedWidgetTime,
			choicePositions,
		}: {
			androidApp?: string;
			widgetTime?: number;
			choicePositions?: readonly number[];
		} = {},
	): boolean {
		const current = this.store.getState()[path];
		if (current === undefined || current === DEFAULT_ENGINE_STATE) return false;
		if (
			choicePositions &&
			!this.webPositionsMatch(
				path,
				typed,
				choicePositions,
				this.replayShownSinceAnswers
					? (this.replayShownSinceAnswers.choices.get(path) ?? [])
					: [
							this.publishedChoices
								? this.publishedChoices(path)
								: current.choices,
						],
			)
		)
			return false;
		/* A Text question with a number keypad plays the platform's keypad:
		 * Android's box holds only the keys it offers, and Web Apps keeps the
		 * earlier answer in the instance when its pattern refuses the typed one,
		 * sends nothing, and shows its message (`answerShapeError`). */
		const field = this.findField(path);
		const { shown: value, stores } =
			androidApp !== undefined
				? { shown: typed, stores: true }
				: this.keypadAnswer(path, typed, field);
		const isCapture = field !== undefined && isCaptureFieldKind(field.kind);
		const cleared =
			value === "" &&
			this.rules.datePicker === "shows-a-day" &&
			(field?.kind === "date" || field?.kind === "datetime") &&
			field.androidApp === undefined
				? field
				: undefined;
		const widgetTime = cleared ? (replayedWidgetTime ?? Date.now()) : undefined;
		const priorPrompts =
			stores && !this.asyncRuntime
				? this.androidPromptsBeforeEdit([androidApp ?? path])
				: undefined;
		if (priorPrompts)
			for (const [promptPath, probe] of priorPrompts)
				this.readAndroidText(promptPath, probe);
		let movedChoice = false;
		if (stores) {
			// Core casts a Time answer on entry. Keep the typed display text in
			// the control and the native wall time in the instance, where a
			// form calculation or case key reads it.
			const clock =
				androidApp === undefined && field?.kind === "time" && value !== ""
					? castAnswerText("time", value, this.castZone)
					: undefined;
			const answer = clock?.ok ? clock.text : value;
			if (this.asyncRuntime) {
				this.stagedValues.set(path, answer);
				if (this.workerHistory || choicePositions)
					this.stagedWorkerAnswers.set(path, {
						path,
						value: typed,
						androidApp,
						widgetTime,
						...(choicePositions && { choicePositions: [...choicePositions] }),
					});
				else this.stagedWorkerAnswers.delete(path);
			} else {
				this.beginRequest();
				if (this.webAnswerReadsChoices(path, answer))
					movedChoice = this.webChoiceMoved(path, answer, choicePositions);
				this.instance.set(path, answer);
				if (isCapture) this.setCaptureName(path, value);
			}
		}

		const updates: EngineStoreState = {};
		if (
			current &&
			(current.value !== value ||
				current.webChoiceRefused ||
				(current.keypadRefused === true) !== !stores ||
				(current.androidPickerDay !== undefined &&
					current.androidPickerDay !== value) ||
				(current.androidPickerDatetime !== undefined &&
					current.androidPickerDatetime !== value) ||
				(isCapture && current.captureFileName !== value))
		) {
			updates[path] = withKeypadRefused(
				{
					...current,
					value,
					edited: true,
					...(current.webChoiceRefused && { webChoiceRefused: undefined }),
					...(cleared?.kind === "date" && {
						androidPickerDay: androidCalendarCanBeEmpty(cleared.calendar)
							? ""
							: this.widgetToday(widgetTime ?? Date.now()),
					}),
					...(cleared?.kind === "datetime" && {
						androidPickerDatetime: androidDatetimePickerValue(
							"",
							this.castZone,
							() => widgetTime ?? Date.now(),
						),
					}),
					...(isCapture && { captureFileName: value }),
				},
				!stores,
			);
		}

		if (movedChoice)
			updates[path] = this.refusedWebChoice(updates[path] ?? current);

		/* Cascade: re-evaluate what the answer reaches, narrowed to it as
		 * Core narrows it. Only paths whose state actually changed are
		 * included in the update. An answer the platform refused changed
		 * nothing the form reads. */
		const cascade =
			stores && !this.asyncRuntime
				? {
						...this.cascadeWork([{ anchor: path }]),
						drawAndroidApps: true,
						priorPrompts,
					}
				: undefined;
		// As in settleValueChangesAsync, a nonblank Web Apps answer can read
		// a missing case property in its own constraint before the cascade.
		const checkFirst =
			value !== "" && this.rules.recalculation === "every-request";
		if (cascade && !checkFirst) this.evaluateWorkInto(cascade, updates);

		/* Re-validate the changed field itself. A refused answer's verdict is
		 * the keypad's own message, which needs no evaluation, so it lands
		 * here on the worker runtime too, where no request follows. */
		const latestState = updates[path] ?? current;
		if (!stores) this.keypadRefusals++;
		if (latestState && !stores) {
			const refusal = this.answerShapeError(path, latestState);
			if (latestState.valid || latestState.errorMessage !== refusal)
				updates[path] = {
					...latestState,
					valid: false,
					errorMessage: refusal,
				};
		} else if (latestState) {
			const mode = checkFirst ? "answer" : "observe";
			if (latestState.touched) {
				this.validateAndCollect(path, latestState, updates, mode);
			} else {
				this.evaluateValidationAndCollect(path, latestState, updates, mode);
			}
		}

		if (stores && latestState && !this.asyncRuntime)
			this.recordAcceptedAnswer(updates[path] ?? latestState, updates);
		if (cascade && checkFirst)
			this.evaluateWorkInto(
				{ ...cascade, checkedWebAnswers: [{ path, value }] },
				updates,
			);
		if (Object.keys(updates).length > 0) {
			this.store.setState(updates);
		}
		if (!stores) return false;
		this.settleLiveRepeats();
		if (!this.asyncRuntime) {
			this.reenterActiveScreen();
			this.drawAndroidCalendarPickers(this.activeScreenPath);
		}
		return true;
	}

	/** What a typed answer leaves for a Text question with a number keypad:
	 * the text the box shows and whether the instance stores it, by the
	 * platform's `numberKeypad` rule (`numberKeypad.ts`). Every other question
	 * shows and stores what was typed. */
	private keypadAnswer(
		path: string,
		typed: string,
		field = this.findField(path),
	): { readonly shown: string; readonly stores: boolean } {
		if (!field || !usesNumberKeypad(field, this.device.platform))
			return { shown: typed, stores: true };
		const shown = numberKeypadTyped(this.rules.numberKeypad, typed);
		return {
			shown,
			stores: numberKeypadStores(this.rules.numberKeypad, shown),
		};
	}

	/**
	 * Add a new repeat instance. Returns the new index, or `undefined` when
	 * CommCare refuses the insert: a starting value in the new entry fails its
	 * cast, so the insert is not applied (Formplayer's `newRepeat` updates the
	 * session only after `createNewRepeat` succeeds). The entry is then exactly
	 * as it was before the call, apart from the repeat's `insertRefusal`.
	 */
	addRepeat(repeatPath: string): number | undefined {
		const checkpoint = this.entryCheckpoint("same-entry");
		let index: number;
		try {
			this.beginRequest();
			index = this.insertRepeatRow(repeatPath);
		} catch (error) {
			this.refuseInsert(repeatPath, checkpoint, error);
			return undefined;
		}
		this.clearInsertRefusal(repeatPath);
		return index;
	}

	/** Put the entry back as it was before a refused insert. Any other error
	 * is not a refusal and propagates. */
	private refuseInsert(
		repeatPath: string,
		checkpoint: FormEngineEntryCheckpoint,
		error: unknown,
	): void {
		if (
			!(error instanceof SetvalueRefusal) ||
			error.details.cause !== "repeat-insert"
		)
			throw error;
		this.restoreEntryCheckpoint(checkpoint);
		this.recordInsertRefusal(repeatPath, error.details);
	}

	/** Add a row to the instance, before anything in it is set. */
	private addRowInstance(repeatPath: string): number {
		const newIndex = this.instance.addRepeatInstance(repeatPath);
		this.ensureRepeatInstanceKeys(repeatPath, newIndex + 1);
		return newIndex;
	}

	/** Make a row as Core's `FormDef.java::createNewRepeat` does: the row's
	 * starting values (its `jr-insert` setvalues), then what the new row
	 * triggers and what it roots, each narrowed to the row
	 * (`initializeScope` with the repeat as `insertedPath`). Older rows keep
	 * what they calculated when they were made. */
	private insertRepeatRow(repeatPath: string): number {
		const newIndex = this.addRowInstance(repeatPath);
		const children = this.findTreeNode(repeatPath)?.children ?? [];
		this.initializeModel(children, `${repeatPath}[${newIndex}]`, repeatPath);
		this.commitInitialization();
		this.settleLiveRepeats();
		return newIndex;
	}

	/** Remove a repeat instance. */
	removeRepeat(repeatPath: string, index: number): void {
		const count = this.instance.getRepeatCount(repeatPath);
		if (!Number.isInteger(index) || index < 0 || index >= count) return;
		// removeRepeatAsync already reloaded the session and will run the
		// cascade. That reload's case reads belong to this same deletion.
		if (!this.asyncRuntime) this.beginRequest();

		const currentState = this.store.getState();
		const updates: EngineStoreState = {};

		/* Mark removed paths as the frozen default — subscribers get a stable
		 * reference that won't change, effectively "unplugging" them. */
		const prefix = `${repeatPath}[${index}]/`;
		for (const key of Object.keys(currentState)) {
			if (key.startsWith(prefix)) {
				updates[key] = DEFAULT_ENGINE_STATE;
			}
		}

		/* Renumber states for higher indices */
		for (let i = index + 1; i < count; i++) {
			const oldPrefix = `${repeatPath}[${i}]/`;
			const newPrefix = `${repeatPath}[${i - 1}]/`;
			for (const [key, state] of Object.entries(currentState)) {
				if (key.startsWith(oldPrefix)) {
					const suffix = key.slice(oldPrefix.length);
					const newPath = newPrefix + suffix;
					updates[key] = DEFAULT_ENGINE_STATE;
					updates[newPath] = { ...state, path: newPath };
				}
			}
		}

		// Decrement `repeatCount` so subscribers re-render — see `addRepeat`.
		const repeatState = currentState[repeatPath];
		if (repeatState) {
			updates[repeatPath] = { ...repeatState, repeatCount: count - 1 };
		}

		this.instance.removeRepeatInstance(repeatPath, index);
		const remappedRepeatKeys = new Map<string, string[]>();
		for (const [path, keys] of this.repeatInstanceKeys) {
			if (path === repeatPath) {
				const remaining = [...keys];
				remaining.splice(index, 1);
				remappedRepeatKeys.set(path, remaining);
				continue;
			}
			const instancePrefix = `${repeatPath}[`;
			if (!path.startsWith(instancePrefix)) {
				remappedRepeatKeys.set(path, keys);
				continue;
			}
			const close = path.indexOf("]", instancePrefix.length);
			const enclosingIndex = Number(path.slice(instancePrefix.length, close));
			if (
				close === -1 ||
				!Number.isInteger(enclosingIndex) ||
				enclosingIndex < index
			) {
				remappedRepeatKeys.set(path, keys);
			} else if (enclosingIndex > index) {
				remappedRepeatKeys.set(
					`${repeatPath}[${enclosingIndex - 1}]${path.slice(close + 1)}`,
					keys,
				);
			}
			// Equal means the nested identity belonged to the removed instance.
		}
		this.repeatInstanceKeys = remappedRepeatKeys;
		if (Object.keys(updates).length > 0) {
			this.store.setState(updates);
		}

		if (this.asyncRuntime) return;
		/* Core cascades from the removed row's reference
		 * (`FormDef.java::deleteRepeat` → `triggerTriggerables(deleteRef)`):
		 * what reads the repeat runs, narrowed to that place, which now holds
		 * the row after the removed one. The rows after it keep what they
		 * calculated at their old places. */
		this.evaluateWork(
			this.cascadeWork([{ anchor: `${repeatPath}[${index}]` }]),
		);
		this.settleLiveRepeats();
	}

	/**
	 * Open a request. Web Apps recalculates as Formplayer does: every request
	 * loads the form session again, and Core runs every triggerable over it
	 * before the request's own change (`session/FormSession.java` →
	 * `FormDef.initialize(false, …)` → `initAllTriggerables`), so a calculate
	 * reading `now()`, `random()` or `uuid()` changes after an unrelated
	 * answer, and every value a narrowed cascade left behind is current again
	 * before the change. The change then cascades as on Android
	 * (`cascadeWork`), so the response that made a row shows what the row's
	 * making calculated. Android keeps what earlier changes left.
	 */
	private beginRequest(): void {
		if (this.rules.recalculation !== "every-request") return;
		this.resetCaseBlanks();
		this.evaluateWork(this.dag.getAllWork(this.repeatCounts));
	}

	private async beginRequestAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		if (this.rules.recalculation !== "every-request") return;
		this.resetCaseBlanks();
		await this.evaluateWorkAsync(
			this.dag.getAllWork(this.repeatCounts),
			evaluateAsync,
		);
	}

	/** JsonActionUtils returns the entire question tree after an answer or
	 * deletion. Reading it during the reload could create a blank case child
	 * before the change runs. Insertion draws it in commitInitialization. */
	private cascadeWork(
		changes: readonly CascadeChange[],
	): ExpressionEvaluationPaths {
		const work = this.dag.getCascadeWork(changes, this.repeatCounts);
		return this.rules.recalculation === "every-request"
			? { ...work, presentation: this.presentationWork().presentation }
			: work;
	}

	/** Publish what an initialization program left and run the on-demand
	 * pass. The program has run every calculation and condition as Core runs
	 * them, each new row's narrowed to the row, so nothing here runs one
	 * again: running them over every row would give each older row what the
	 * newest one read. */
	private commitInitialization(): void {
		this.publishInitializedSections();
		this.evaluateWork(this.presentationWork());
	}

	private async commitInitializationAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		this.publishInitializedSections();
		await this.evaluateWorkAsync(this.presentationWork(), evaluateAsync);
	}

	/** Every wording, choice list and validation, and
	 * every wording a removed reference left resolved. */
	private presentationWork(): EvaluationWork {
		const work = this.dag.getPresentationWork(this.repeatCounts);
		const screen = this.activeScreenPath
			? this.findField(this.activeScreenPath)
			: undefined;
		const resolved = Object.entries(this.store.getState()).flatMap(
			([path, state]) => (this.hasResolvedProse(state) ? [path] : []),
		);
		return {
			...work,
			// A count change can add an app question to an open field list.
			drawAndroidApps: screen?.kind === "section" || screen?.kind === "group",
			presentation: [...new Set([...(work.presentation ?? []), ...resolved])],
		};
	}

	/** The midnight a day number counts from on this engine's platform,
	 * which every worker request carries (`workerProtocol.ts`). */
	get dayNumberEpoch(): PreviewPlatformRules["dayNumberEpoch"] {
		return this.rules.dayNumberEpoch;
	}

	/** The device this engine runs on. */
	get previewDevice(): PreviewDevice {
		return this.device;
	}

	/**
	 * The pass a submit runs before it validates. Formplayer rebuilds the
	 * session before it validates a submission (`FormSubmissionHelper`), so
	 * on Web Apps every triggerable runs once more; on Android nothing does.
	 */
	prepareSubmit(): void {
		this.beginRequest();
	}

	/** Worker-backed `prepareSubmit`. */
	async prepareSubmitAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		await this.beginRequestAsync(evaluateAsync);
	}

	/** The bind the XForm emitter writes for a field: a Hidden Value's
	 * follows the property its answer is saved to. */
	private readonly bindTypeOf = (field: Field) =>
		fieldBindType(
			field,
			this.caseWriteDoc.caseTypes ?? [],
			this.fieldWrites(field),
		);

	private androidAppRowKey(path: string): string {
		return repeatRowsAtPath(path)
			.map(({ repeat, index }) => {
				const field = this.findField(repeat);
				if (field?.kind !== "repeat")
					throw new Error("The Android app question's repeat row has changed.");
				return `\u0000${field.uuid}:${this.getRepeatInstanceKey(repeat, index)}`;
			})
			.join("");
	}

	/** Open one installed-app interaction at its concrete worker row. The
	 * request captures the selected action and the initiating row identities. */
	private androidAppDefinitionAt(path: string) {
		const field = this.findField(path);
		const setting =
			field && "androidApp" in field ? field.androidApp : undefined;
		if (!this.rules.androidAppAnswers || !field || !setting) return undefined;
		const owner =
			setting.kind === "open-app"
				? field
				: this.caseWriteDoc.fields[setting.question];
		if (owner?.kind !== "text" || owner.androidApp?.kind !== "open-app")
			return undefined;
		const action = owner.androidApp;
		const current = this.getState(path).value;
		const rowIdentity = this.androidAppRowKey(path);
		const destinations = action.receive.map((result) => {
			const template = this.fieldPathsByUuid().get(result.question);
			if (!template)
				throw new Error(
					`The result "${result.name}" has no question in this form.`,
				);
			const target = rebaseOntoContext(template, path);
			const targetField = this.findField(target);
			if (!targetField)
				throw new Error(
					`The result "${result.name}" has no question in this row.`,
				);
			return {
				...result,
				path: target,
				kind: targetField.kind,
				id: targetField.id,
				capture: isCaptureFieldKind(targetField.kind),
			};
		});
		return {
			field,
			action,
			path,
			signature: JSON.stringify([
				path,
				field.uuid,
				field.kind,
				owner.uuid,
				action,
				rowIdentity,
				destinations,
			]),
			destinations,
			current,
			ownerUuid: owner.uuid,
		};
	}

	/** WidgetFactory builds the intent against the open form when it
	 * creates the visible widget. The reads happen even if the worker
	 * cancels or never taps the button. Replay draws the same screen. */
	private *androidAppWidgetInputs(
		path: string,
	): Generator<string, void, XPathValue> {
		const launch = this.androidAppDefinitionAt(path);
		if (!launch?.action.send.length) return;
		const { action, signature, ownerUuid } = launch;
		const lastInput = new Map(
			action.send.map((input, index) => [input.name, index]),
		);
		const args = [];
		for (const index of lastInput.values()) {
			const input = action.send[index];
			const source = this.expressions.lower(input.value, {
				entity: "field",
				uuid: ownerUuid,
				slot: "android_app_input",
				member: androidAppInputMember(action.send, index),
			});
			const value = yield source;
			args.push({
				name: input.name,
				text: xpathToString(value),
				truth: toBoolean(value),
			});
		}
		this.androidAppInputs.set(path, { signature, args });
	}

	/** The synchronous controller has no worker world to isolate an
	 * editor refresh. The widget sees the current case tree but must
	 * leave it as it was for the worker's next answer. */
	refreshAndroidAppsAfterEdit(): void {
		this.fieldPathsByUuid();
		if (!this.androidAppPaths.size) {
			this.androidAppInputs.clear();
			return;
		}
		const root = this.secondaryInstances.get("casedb")?.root();
		const blanks = root && casePropertyBlanks(root);
		if (root && blanks) setCasePropertyBlanks(root, structuredClone(blanks));
		try {
			this.evaluateWork({ values: [], required: [], drawAndroidApps: true });
		} finally {
			if (root && blanks) setCasePropertyBlanks(root, blanks);
		}
	}

	openAndroidApp(path: string) {
		const launch = this.androidAppDefinitionAt(path);
		if (!launch || !this.effectivelyVisiblePaths().has(path)) return undefined;
		const prepared = this.androidAppInputs.get(path);
		if (launch.action.send.length && prepared?.signature !== launch.signature)
			return undefined;
		const destinations = launch.destinations.map((destination) => {
			const target = this.findField(destination.path);
			const label =
				this.getState(destination.path).resolvedLabel ??
				(target && proseSource(target, "label", this.printDoc));
			return { ...destination, label: label || destination.id };
		});
		return {
			...launch,
			destinations,
			parameters: androidAppRequest(prepared?.args ?? [], launch.current),
		};
	}

	androidAppResult(path: string, signature: string, result: AndroidAppReturn) {
		const launch = this.androidAppDefinitionAt(path);
		if (
			launch?.signature !== signature ||
			!launch ||
			!this.effectivelyVisiblePaths().has(path)
		)
			return undefined;
		const response = androidAppWrites(
			launch.field.uuid,
			launch.action,
			result,
			{
				registration: (outcome) =>
					runtimeMessage(
						this.presentationLanguage,
						{
							success: "androidAppRegistrationSaved",
							partial: "androidAppRegistrationPartial",
							failed: "androidAppRegistrationFailed",
						}[outcome] as
							| "androidAppRegistrationSaved"
							| "androidAppRegistrationPartial"
							| "androidAppRegistrationFailed",
					),
				scanned: (count) =>
					runtimeMessage(
						this.presentationLanguage,
						"androidAppFingersScanned",
						{ count },
					),
			},
		);
		const writes = response.writes.map((write) => {
			const template = this.fieldPathsByUuid().get(write.question);
			if (!template) throw new Error("A result question was removed.");
			const target = rebaseOntoContext(template, path);
			const field = this.findField(target);
			if (!field) throw new Error("A result question was removed.");
			const binary =
				isCaptureFieldKind(field.kind) && write.capture !== undefined;
			if (binary)
				return {
					kind: "capture" as const,
					field: field.uuid,
					captureKind: field.kind,
					path: target,
					file: write.capture?.file,
					staged: write.capture?.staged?.find(
						(capture) =>
							capture.fieldUuid === field.uuid &&
							capture.instancePath === target,
					)?.attachment,
					slotKey: `${field.uuid}\u0000${this.androidAppRowKey(target)}`,
				};
			const cast =
				write.value === ""
					? { ok: true as const, text: "" }
					: castAnswerText(
							this.answerTypeOf(field),
							write.value,
							this.castZone,
						);
			if (!cast.ok)
				throw new Error(
					`The returned value does not fit the question "${field.id}".`,
				);
			return {
				kind: "answer" as const,
				field: field.uuid,
				path: target,
				value: cast.text,
			};
		});
		// A native result leaves one final answer per node. Only its final file needs staging.
		return [...new Map(writes.map((write) => [write.path, write])).values()];
	}

	private setCaptureName(path: string, name: string): void {
		this.instance.setElementAttributes(path, {
			...this.instance.elementAttributesAt(path),
			[PREVIEW_CAPTURE_NAME_ATTRIBUTE]: name,
		});
	}

	/** The data type Core gives a field’s node from its emitted bind. */
	private answerTypeOf(field: Field): CoreAnswerType {
		return coreAnswerType(this.bindTypeOf(field), field.kind);
	}

	/**
	 * The text a setvalue leaves in a node: Core's cast of `text`
	 * (`answerCast.ts`), blank when the setvalue writes nothing. A refused
	 * cast throws `SetvalueRefusal`, which the caller turns into what Core
	 * stops: the form's opening, or one repeat insert.
	 */
	private castSetvalue(
		field: Field,
		path: string,
		text: string | undefined,
		refusal: Pick<
			SetvalueRefusalDetails,
			"cause" | "caseType" | "property" | "caseId" | "repeatUuid"
		>,
	): string {
		if (text === undefined || text === "") return "";
		const type = this.answerTypeOf(field);
		if (type === "time" && refusal.caseId && refusal.property) {
			const tag = this.legacyTimeTags.get(refusal.caseId)?.[refusal.property];
			// Preserve the old clock's fractional digits on a direct preload.
			// Fresh clocks and converted values use the ordinary Core cast.
			if (tag && /Z$/i.test(tag) && tag.slice(0, -1) === text)
				return wireTimeOfDay(text);
		}
		const cast = castAnswerText(type, text, this.castZone);
		if (cast.ok) return cast.text;
		if (!isRefusingAnswerType(type))
			throw new Error("Only a typed answer's cast refuses a value.");
		throw new SetvalueRefusal({
			...refusal,
			fieldUuid: field.uuid,
			path,
			value: text,
			answerType: type,
		});
	}

	/** A starting value's setvalue: the result shaped as
	 * `Recalculate.wrapData` shapes it, then cast. A starting value that is
	 * a preload (`fieldPreload`) names the case and property it read when
	 * its cast is refused, so the refusal can offer another case. */
	private startingValueText(
		field: Field,
		path: string,
		result: XPathValue,
		cause: Exclude<SetvalueRefusalCause, "preload">,
		repeatPath?: string,
	): string {
		const repeatUuid =
			repeatPath === undefined
				? undefined
				: this.findTreeNode(repeatPath)?.field.uuid;
		const preload =
			cause === "starting-value" ? fieldPreload(field) : undefined;
		const caseId = preload
			? this.caseData.get(preload.caseType)?.get("case_id")
			: undefined;
		return this.castSetvalue(
			field,
			path,
			setvalueText(unpackXPathRuntimeValue(result), this.answerTypeOf(field)),
			preload === undefined
				? { cause, ...(repeatUuid === undefined ? {} : { repeatUuid }) }
				: {
						cause: "preload",
						caseType: preload.caseType,
						property: preload.property,
						...(caseId === undefined || caseId === "" ? {} : { caseId }),
					},
		);
	}

	/** Record a refused insert on its repeat's state, for the inline note. */
	private recordInsertRefusal(
		repeatPath: string,
		details: SetvalueRefusalDetails,
	): void {
		this.repeatInsertRefusals.set(repeatPath, details);
		const state = this.store.getState()[repeatPath];
		if (state !== undefined)
			this.store.setState({
				[repeatPath]: { ...state, insertRefusal: details },
			});
	}

	/**
	 * A refusal records an insert tried under the document and answers of its
	 * moment. After the document changes (a restored entry is rebuilt under a
	 * new document; an edited starting value is applied in place), each
	 * user-controlled repeat's refused insert is tried again and put back:
	 * the refusal is kept, with what the new attempt names, when the insert
	 * is still refused, and cleared when it would now succeed. A repeat the
	 * document no longer holds as user-controlled keeps no refusal.
	 */
	private rederiveInsertRefusals(): void {
		for (const repeatPath of this.refusedUserRepeats()) {
			const checkpoint = this.entryCheckpoint("same-entry");
			let refusal: SetvalueRefusalDetails | undefined;
			try {
				this.insertRepeatRow(repeatPath);
			} catch (error) {
				refusal = this.probedRefusal(checkpoint, error);
			}
			this.restoreEntryCheckpoint(checkpoint);
			this.settleRederivedRefusal(repeatPath, refusal);
		}
	}

	/**
	 * Worker-backed counterpart of `rederiveInsertRefusals`. Each probe puts
	 * the entry back to the checkpoint taken just before it, across worker
	 * awaits, so an answer written while it runs would be reverted with the
	 * probe row. `beforeProbe` runs synchronously before the first probe takes
	 * its checkpoint, so the caller can hold its revision indivisible and
	 * refuse writes for as long as a probe runs.
	 */
	private async rederiveInsertRefusalsAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
		beforeProbe?: () => void,
	): Promise<void> {
		const repeatPaths = this.refusedUserRepeats();
		if (repeatPaths.length > 0) beforeProbe?.();
		for (const repeatPath of repeatPaths) {
			const checkpoint = this.entryCheckpoint("same-entry");
			let refusal: SetvalueRefusalDetails | undefined;
			try {
				await this.insertRepeatRowAsync(repeatPath, evaluateAsync);
			} catch (error) {
				refusal = this.probedRefusal(checkpoint, error);
			}
			this.restoreEntryCheckpoint(checkpoint);
			this.settleRederivedRefusal(repeatPath, refusal);
		}
	}

	/** The refused repeats a new insert attempt can re-derive; any other
	 * recorded refusal whose repeat is no longer user-controlled is dropped. */
	private refusedUserRepeats(): string[] {
		const paths: string[] = [];
		for (const repeatPath of [...this.repeatInsertRefusals.keys()]) {
			const field = this.findTreeNode(repeatPath)?.field;
			if (field?.kind === "repeat" && field.repeat_mode === "user_controlled")
				paths.push(repeatPath);
			else this.clearInsertRefusal(repeatPath);
		}
		return paths;
	}

	/** A probe insert's refusal; any other failure puts the entry back and
	 * propagates, as a real insert's would. */
	private probedRefusal(
		checkpoint: FormEngineEntryCheckpoint,
		error: unknown,
	): SetvalueRefusalDetails {
		if (
			error instanceof SetvalueRefusal &&
			error.details.cause === "repeat-insert"
		)
			return error.details;
		this.restoreEntryCheckpoint(checkpoint);
		throw error;
	}

	private settleRederivedRefusal(
		repeatPath: string,
		refusal: SetvalueRefusalDetails | undefined,
	): void {
		if (refusal === undefined) this.clearInsertRefusal(repeatPath);
		else this.recordInsertRefusal(repeatPath, refusal);
	}

	/** An insert of the repeat succeeded: its earlier refusal no longer
	 * describes it. */
	private clearInsertRefusal(repeatPath: string): void {
		if (!this.repeatInsertRefusals.delete(repeatPath)) return;
		const state = this.store.getState()[repeatPath];
		if (state?.insertRefusal === undefined) return;
		const { insertRefusal: _cleared, ...rest } = state;
		this.store.setState({ [repeatPath]: rest });
	}

	/** Store the submitted text alongside the scalar class a later formula reads. */
	private storeCalculatedValue(
		field: Field,
		path: string,
		result: XPathValue,
	): string {
		const { text, scalar } = calculatedAnswer(
			field,
			this.answerTypeOf(field),
			result,
			this.castZone,
		);
		this.instance.set(path, text, scalar);
		return text;
	}

	/** Evaluate a field's `default_value` for one concrete path. Returns
	 *  the value to apply, or undefined when the slot is absent or the
	 *  result is empty — the one gate every default-applying
	 *  flow (form load, new repeat instance, incremental add, default
	 *  edit) shares. */
	private computeDefault(field: Field, path: string): string | undefined {
		if (this.asyncRuntime) return undefined;
		const defaultValue = this.startingValueSource(field);
		if (!defaultValue) return undefined;
		const result = evaluate(defaultValue, this.createEvalContext(path));
		const value = this.startingValueText(field, path, result, "starting-value");
		return value === "" ? undefined : value;
	}

	/** Get the repeat count for a repeat group path. */
	getRepeatCount(repeatPath: string): number {
		return this.instance.getRepeatCount(repeatPath);
	}

	getRepeatInstanceKey(repeatPath: string, index: number): string {
		const keys = this.ensureRepeatInstanceKeys(
			repeatPath,
			this.instance.getRepeatCount(repeatPath),
		);
		return keys[index] ?? `${repeatPath}:${index}`;
	}

	getRepeatInstanceKeySnapshot(): ReadonlyMap<string, readonly string[]> {
		return new Map(
			[...this.repeatInstanceKeys].map(([path, keys]) => [path, [...keys]]),
		);
	}

	getRepeatCountSnapshot(): ReadonlyMap<string, number> {
		const counts = new Map<string, number>();
		for (const [path, state] of Object.entries(this.store.getState())) {
			if (state.repeatCount !== undefined) {
				counts.set(path, state.repeatCount);
			}
		}
		return counts;
	}

	restoreRepeatCountSnapshot(snapshot: ReadonlyMap<string, number>): void {
		const paths = [...snapshot.keys()].sort((a, b) => {
			const depth = (path: string) => path.split("/").length;
			return depth(a) - depth(b) || a.localeCompare(b);
		});
		for (const path of paths) {
			if (!this.materializePaths(path).includes(path)) continue;
			const target = snapshot.get(path) ?? 0;
			if (target > 0) this.pendingSectionRepeats.delete(path);
			let current = this.getRepeatCount(path);
			while (current < target) {
				if (this.addRepeat(path) === undefined) break;
				current++;
			}
			while (current > target) {
				this.removeRepeat(path, current - 1);
				current--;
			}
		}
	}

	/** Worker-backed repeat restoration for an existing entry. Restore the full
	 * topology first, then apply each newly materialized leaf's one-time default
	 * before evaluating the rebuilt graph. Calling the synchronous helper in an
	 * async engine cannot do this: its main-thread default and cascade paths are
	 * deliberately disabled. */
	async restoreRepeatCountSnapshotAsync(
		snapshot: ReadonlyMap<string, number>,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		if (!this.asyncRuntime) {
			this.restoreRepeatCountSnapshot(snapshot);
			return;
		}
		const paths = [...snapshot.keys()].sort((a, b) => {
			const depth = (path: string) => path.split("/").length;
			return depth(a) - depth(b) || a.localeCompare(b);
		});
		for (const path of paths) {
			if (!this.materializePaths(path).includes(path)) continue;
			const target = snapshot.get(path) ?? 0;
			if (target > 0) this.pendingSectionRepeats.delete(path);
			let current = this.getRepeatCount(path);
			while (current < target) {
				if ((await this.addRepeatAsync(path, evaluateAsync)) === undefined)
					break;
				current += 1;
			}
			while (current > target) {
				await this.removeRepeatAsync(path, current - 1, evaluateAsync);
				current -= 1;
			}
		}
		await this.settleAsync(evaluateAsync);
	}

	restoreRepeatInstanceKeySnapshot(
		snapshot: ReadonlyMap<string, readonly string[]>,
	): void {
		this.repeatInstanceKeys = new Map(
			[...snapshot].map(([path, keys]) => [path, [...keys]]),
		);
	}

	private ensureRepeatInstanceKeys(
		repeatPath: string,
		count: number,
	): string[] {
		const keys = this.repeatInstanceKeys.get(repeatPath) ?? [];
		while (keys.length < count) keys.push(uuidv4());
		if (keys.length > count) keys.length = count;
		this.repeatInstanceKeys.set(repeatPath, keys);
		return keys;
	}

	/** Record blur before asynchronous validation can be superseded by a rebuild. */
	markTouched(path: string): void {
		const current = this.store.getState()[path];
		if (current && !current.touched) {
			this.store.setState({ [path]: { ...current, touched: true } });
		}
	}

	/**
	 * Mark a field as touched (on blur). Runs validation rules only — required
	 * is intentionally deferred to submit.
	 */
	touch(path: string): void {
		const current = this.store.getState()[path];
		if (!current || current.touched) return;

		const updates: EngineStoreState = {};
		const touched = { ...current, touched: true };
		updates[path] = touched;
		if (!this.hasWebAnswerVerdict(touched))
			this.evaluateValidationAndCollect(path, touched, updates);
		this.store.setState(updates);
	}

	/**
	 * Validate all visible fields. Marks every field as touched, runs required
	 * checks and validation rules. Returns true if the form is valid.
	 */
	validateAll(): boolean {
		this.evaluateWork(
			this.dag.getAffectedWork(
				this.refreshClosingMetadata(),
				this.repeatCounts,
			),
		);
		return this.validateWhere(() => true, true);
	}

	/** The native screen commit supplies OK for each passive trigger. A
	 * floating banner hides its trigger and keeps its existing answer. The web
	 * client also supplies OK for interactive messages and banners at submit. Check
	 * relevance after every answer: a dependent prompt can now be visible. */
	private *messagesToConfirm(
		include: (path: string) => boolean,
		nodes: readonly FieldTreeNode[] = this.controls,
		prefix = this.rootPath,
	): Iterable<string> {
		for (const node of nodes) {
			const field = node.field;
			const path = controlValuePath(node, prefix);
			const state = this.store.getState()[path];
			if (state?.visible === false) continue;
			if (field.kind === "label") {
				const floating =
					this.rules.questionBanner && field.banner !== undefined;
				if (
					include(path) &&
					this.instance.get(path) !== "OK" &&
					this.workerRelevantPaths().has(path) &&
					(this.rules.messageConfirmation === "automatic" ||
						(!field.askForConfirmation && !floating))
				)
					yield path;
			} else if (field.kind === "repeat") {
				for (let row = 0; row < this.instance.getRepeatCount(path); row++) {
					if (this.repeatRowRelevant(field, path, row, state)) {
						yield* this.messagesToConfirm(
							include,
							node.children ?? [],
							`${path}[${row}]`,
						);
					}
				}
			} else if (node.children) {
				yield* this.messagesToConfirm(include, node.children, path);
			}
		}
	}

	private validateWhere(
		include: (path: string) => boolean,
		submitting = false,
	): boolean {
		for (const path of this.messagesToConfirm(include))
			this.setValue(path, "OK");
		let valid = true;
		const updates: EngineStoreState = {};
		const currentState = this.store.getState();
		const effectivelyVisible = this.workerRelevantPaths(currentState);

		for (const [path, state] of Object.entries(currentState)) {
			if (state === DEFAULT_ENGINE_STATE) continue;
			if (!include(path)) continue;
			if (!effectivelyVisible.has(path)) continue;
			if (
				submitting &&
				this.webAnswerReadsChoices(path, state.value) &&
				this.webChoiceMoved(path, state.value)
			) {
				updates[path] = this.refusedWebChoice(state);
				valid = false;
				continue;
			}
			if (submitting && this.acceptUnchangedOnSubmit(state, updates)) continue;

			const touched = state.touched ? state : { ...state, touched: true };
			if (touched !== state) updates[path] = touched;

			this.validateAndCollect(
				path,
				updates[path] ?? touched,
				updates,
				"commit",
			);
			const final = updates[path] ?? touched;
			if (!final.valid) valid = false;
		}

		if (Object.keys(updates).length > 0) {
			this.store.setState(updates);
		}
		return valid;
	}

	/** Whether a subtree holds something to show: an effectively visible
	 *  descendant that is neither a container nor `hidden`. A label counts
	 *  (the device renders a trigger as a prompt). */
	private screenHasVisibleQuestion(
		nodes: ReadonlyArray<FieldTreeNode>,
		prefix: string,
		effectivelyVisible: ReadonlySet<string>,
	): boolean {
		for (const node of nodes) {
			const path = controlValuePath(node, prefix);
			if (!effectivelyVisible.has(path)) continue;
			if (!isContainer(node.field)) {
				if (fieldHasWorkerControl(node.field.kind)) return true;
				continue;
			}
			if (node.field.kind === "repeat") {
				const count = this.instance.getRepeatCount(path);
				for (let index = 0; index < count; index++) {
					if (
						this.screenHasVisibleQuestion(
							node.children ?? [],
							`${path}[${index}]`,
							effectivelyVisible,
						)
					) {
						return true;
					}
				}
			} else if (
				this.screenHasVisibleQuestion(
					node.children ?? [],
					path,
					effectivelyVisible,
				)
			) {
				return true;
			}
		}
		return false;
	}

	/** A section waits for entry when a repeat on it has rows to initialize. */
	private sectionNeedsEntry(
		path: string,
		effectivelyVisible: ReadonlySet<string>,
	): boolean {
		return [...this.pendingSectionRepeats].some(
			([repeatPath, snapshot]) =>
				snapshot.count > 0 &&
				this.containsControl(path, repeatPath) &&
				effectivelyVisible.has(repeatPath),
		);
	}

	/**
	 * The form's root sections as screens, in order. Empty for a form with no
	 * sections. `hasVisibleQuestions` is read against the current store, so a
	 * section whose every question is irrelevant right now reports false and
	 * a pager skips it (and re-anchors when the answer that hid it changes).
	 */
	sectionScreens(): ReadonlyArray<FormScreenPage> {
		const effectivelyVisible = this.workerRelevantPaths(this.store.getState());
		const pages: FormScreenPage[] = [];
		for (const node of this.controls) {
			if (node.field.kind !== "section") continue;
			const path = controlValuePath(node, this.rootPath);
			pages.push({
				kind: "section",
				uuid: node.field.uuid,
				path,
				needsEntry: this.sectionNeedsEntry(path, effectivelyVisible),
				hasVisibleQuestions:
					effectivelyVisible.has(path) &&
					this.screenHasVisibleQuestion(
						node.children ?? [],
						path,
						effectivelyVisible,
					),
			});
		}
		return pages;
	}

	/**
	 * The form's screens on the platform this engine plays: the one page
	 * model App Tests, `evaluate_form` and Submit routing read.
	 *
	 * - Web Apps draws every question of the form, so the form is one screen,
	 *   `{ kind: "form", path: "/data" }`, sections included.
	 * - Android pages as Core's `FormEntryController.getQuestionPrompts`
	 *   collects prompts, and Nova writes `appearance="field-list"` on every
	 *   section and every group holding `fieldList`: a sectioned form is one
	 *   screen per section; in a form with no sections a group shown on one
	 *   screen is one screen of every question inside it (nested groups
	 *   included, and one screen per live entry inside a repeat), any other
	 *   group is transparent, and
	 *   every other visible, non-hidden question is its own screen in
	 *   document order, inside every live repeat entry.
	 */
	formScreens(): ReadonlyArray<FormScreenPage> {
		if (this.rules.formScreens === "one-screen") {
			const effectivelyVisible = this.workerRelevantPaths(
				this.store.getState(),
			);
			return [
				{
					kind: "form",
					uuid: this.inputFormUuid,
					path: this.rootPath,
					needsEntry: this.sectionNeedsEntry(this.rootPath, effectivelyVisible),
					hasVisibleQuestions: this.screenHasVisibleQuestion(
						this.controls,
						this.rootPath,
						effectivelyVisible,
					),
				},
			];
		}
		if (this.controls.some((node) => node.field.kind === "section"))
			return this.sectionScreens();
		return this.unsectionedScreens().screens;
	}

	/**
	 * Android's repeat prompts in a form without sections, in screen order
	 * (`RepeatPromptPoint`). Empty on Web Apps and in a sectioned form, which
	 * holds no user-added repeat.
	 */
	repeatPromptPoints(): ReadonlyArray<RepeatPromptPoint> {
		if (
			this.rules.repeatAdd !== "prompt" ||
			this.rules.formScreens === "one-screen" ||
			this.controls.some((node) => node.field.kind === "section")
		)
			return [];
		return this.unsectionedScreens().prompts;
	}

	/** The last walk of a form without sections, with what it was read
	 *  from. Screens and prompts are read together on every store update
	 *  (`useFormScreens`, `useRepeatPromptPoints`), so one walk serves both
	 *  until the state, the tree or the instance changes. */
	private unsectionedWalk:
		| {
				readonly state: EngineStoreState;
				readonly tree: FieldTreeNode[];
				readonly instance: DataInstance;
				readonly result: ReturnType<FormEngine["screensWithoutSections"]>;
		  }
		| undefined;

	private unsectionedScreens(): ReturnType<
		FormEngine["screensWithoutSections"]
	> {
		const state = this.store.getState();
		const cached = this.unsectionedWalk;
		if (
			cached !== undefined &&
			cached.state === state &&
			cached.tree === this.controls &&
			cached.instance === this.instance
		)
			return cached.result;
		const result = this.screensWithoutSections(this.workerRelevantPaths(state));
		this.unsectionedWalk = {
			state,
			tree: this.controls,
			instance: this.instance,
			result,
		};
		return result;
	}

	/** One walk of a form without sections on Android: its screens, and the
	 *  repeat prompts between them. */
	private screensWithoutSections(effectivelyVisible: ReadonlySet<string>): {
		readonly screens: ReadonlyArray<FormScreenPage>;
		readonly prompts: ReadonlyArray<RepeatPromptPoint>;
	} {
		const screens: FormScreenPage[] = [];
		const prompts: RepeatPromptPoint[] = [];
		const walk = (nodes: ReadonlyArray<FieldTreeNode>, prefix: string) => {
			for (const node of nodes) {
				const field = node.field;
				const path = controlValuePath(node, prefix);
				if (field.kind === "repeat") {
					const count = this.instance.getRepeatCount(path);
					for (let index = 0; index < count; index++)
						walk(node.children ?? [], `${path}[${index}]`);
					if (field.repeat_mode === "user_controlled")
						prompts.push({
							repeatUuid: field.uuid,
							repeatPath: path,
							entryCount: count,
							afterScreen: screens.length - 1,
							visible: effectivelyVisible.has(path),
						});
					continue;
				}
				if (field.kind === "group") {
					if (!groupDrawsAsFieldList(field)) {
						walk(node.children ?? [], path);
						continue;
					}
					screens.push({
						kind: "field-list",
						uuid: field.uuid,
						path,
						hasVisibleQuestions:
							effectivelyVisible.has(path) &&
							this.screenHasVisibleQuestion(
								node.children ?? [],
								path,
								effectivelyVisible,
							),
					});
					continue;
				}
				if (isContainer(field) || !fieldHasWorkerControl(field.kind)) continue;
				screens.push({
					kind: "question",
					uuid: field.uuid,
					path,
					hasVisibleQuestions: effectivelyVisible.has(path),
				});
			}
		};
		walk(this.controls, this.rootPath);
		return { screens, prompts };
	}

	/** Native calendar pickers display an answer or the device clock. The
	 * form sees their value when the worker leaves the live screen. */
	private drawAndroidCalendarPickers(screenPath: string | undefined): void {
		if (this.rules.datePicker !== "shows-a-day") return;
		this.fieldPathsByUuid();
		if (this.calendarPathTemplates.length === 0) return;

		const visible = this.effectivelyVisiblePaths();
		const states = this.store.getState();
		const updates: EngineStoreState = {};
		let today: string | undefined;
		let now: string | undefined;
		for (const template of this.calendarPathTemplates) {
			const picker =
				template.kind === "date" ? "androidPickerDay" : "androidPickerDatetime";
			for (const path of this.materializePaths(template.path)) {
				const state = states[path];
				if (!state) continue;
				let shown: string | undefined;
				if (
					screenPath &&
					this.containsControl(screenPath, path) &&
					visible.has(path)
				) {
					if (template.kind === "date" && !state.value) {
						if (state.androidPickerDay === undefined)
							today ??= this.widgetToday(this.widgetNow());
						shown = state.androidPickerDay ?? today;
					} else if (template.kind === "datetime") {
						if (state.value) {
							shown = androidDatetimePickerValue(state.value, this.castZone);
						} else {
							if (state.androidPickerDatetime === undefined)
								now ??= androidDatetimePickerValue(
									"",
									this.castZone,
									this.widgetNow,
								);
							shown = state.androidPickerDatetime ?? now;
						}
					}
				}
				if (shown !== state[picker]) {
					const { [picker]: _previous, ...answer } = state;
					updates[path] =
						shown === undefined ? answer : { ...answer, [picker]: shown };
				}
			}
		}
		if (Object.keys(updates).length > 0) this.store.setState(updates);
	}

	/** Only a rendered picker can commit its displayed answer. */
	private pendingCalendarAnswers(): { path: string; value: string }[] {
		const screenPath = this.activeScreenPath;
		if (this.rules.datePicker !== "shows-a-day" || !screenPath) return [];
		return this.calendarPathTemplates.flatMap((template) =>
			this.materializePaths(template.path).flatMap((path) => {
				const state = this.store.getState()[path];
				const value = state?.androidPickerDay ?? state?.androidPickerDatetime;
				return value &&
					state?.value !== value &&
					this.containsControl(screenPath, path)
					? [{ path, value }]
					: [];
			}),
		);
	}

	/** Leaving a single-question Android screen commits the text widget's
	 * nonempty answer even when it equals the stored value. That can
	 * replace a dependent repeat value that was just seeded. */
	private pendingScreenTextDefault():
		| { path: string; value: string }
		| undefined {
		const path = this.activeScreenPath;
		if (!this.rules.commitStartingTextOnScreenExit || !path) return undefined;
		const state = this.store.getState()[path];
		const field = this.findField(path);
		if (
			!state?.value ||
			state.edited ||
			!state.valid ||
			field?.kind !== "text" ||
			field.androidApp !== undefined ||
			usesNumberKeypad(field, this.device.platform) ||
			!this.workerRelevantPaths().has(path) ||
			!this.startingValueSource(field)
		)
			return undefined;
		return { path, value: state.value };
	}

	hasScreenAnswersToSave(): boolean {
		return (
			this.pendingCalendarAnswers().length > 0 ||
			this.pendingInlineChoiceAnswers().length > 0 ||
			this.pendingScreenTextDefault() !== undefined
		);
	}

	/** Android saves every widget on the visited question or field-list
	 * page, including an empty widget for an unmatched inline answer. */
	private pendingInlineChoiceAnswers(): { path: string; value: string }[] {
		const screen = this.activeScreenPath;
		if (this.rules.unavailableInlineChoice !== "summary-or-restore" || !screen)
			return [];
		const answers = [];
		for (const path of this.workerRelevantPaths()) {
			if (!this.containsControl(screen, path)) continue;
			const field = this.findField(path);
			if (field?.kind !== "single_select" && field?.kind !== "multi_select")
				continue;
			const held = this.getState(path).value;
			const value =
				choiceLayoutForPlatform(field, this.device.platform)?.kind ===
				"headings"
					? ""
					: androidInlineWidgetAnswer(field, held);
			if (value !== held) answers.push({ path, value });
		}
		return answers;
	}

	/** Save the displayed answers from this actual visit through the same
	 * value/cascade boundary as an explicit worker edit. Validation of a
	 * different screen is only an inspection and never calls this. */
	saveScreenAnswers(): string[] {
		this.drawAndroidCalendarPickers(this.activeScreenPath);
		const saved: string[] = [];
		for (const { path, value } of this.pendingCalendarAnswers()) {
			const state = this.getState(path);
			if (
				(state.androidPickerDay ?? state.androidPickerDatetime) === value &&
				state.value !== value &&
				this.setValue(path, value)
			)
				saved.push(path);
		}
		for (const { path, value } of this.pendingInlineChoiceAnswers())
			if (this.setValue(path, value)) saved.push(path);
		const textDefault = this.pendingScreenTextDefault();
		if (textDefault && this.setValue(textDefault.path, textDefault.value))
			saved.push(textDefault.path);
		return saved;
	}

	async saveScreenAnswersAsync(
		evaluate: FormEngineAsyncEvaluator,
	): Promise<void> {
		const paths = this.saveScreenAnswers();
		if (paths.length) {
			await this.settleValueChangesAsync(paths, evaluate);
			await this.reenterActiveScreenAsync(evaluate);
		}
	}

	/** A worker can change rows only on a reachable repeat. Restore of an authorized
	 * checkpoint bypasses this gate, as it also restores unvisited pages. */
	private workerRepeatAccess(
		path: string,
		uuid: string,
		action: "add" | "remove",
	): boolean | string {
		const field = this.findField(path);
		if (
			field?.uuid !== uuid ||
			field.kind !== "repeat" ||
			field.repeat_mode !== "user_controlled" ||
			!this.materializePaths(path).includes(path) ||
			!this.workerRelevantPaths().has(path)
		)
			return false;
		if (this.rules.formScreens === "one-screen") return true;
		const screens = this.formScreens();
		const current = resolveCurrentPage(screens, this.currentScreenPath());
		if (current && this.containsControl(current.path, path)) return true;
		if (action === "remove") return false;
		// Android's Add prompt lies between the current and next visible page,
		// or before the first page for an empty repeat at the start of the form.
		const visible = availablePages(screens);
		const from = current ? screens.indexOf(current) : -1;
		const next = current ? visible[visible.indexOf(current) + 1] : undefined;
		const to = next ? screens.indexOf(next) : screens.length;
		const prompts = this.repeatPromptPoints();
		if (
			current === visible[0] &&
			repeatPromptsBetween(prompts, -1, from).some(
				(point) => point.repeatPath === path,
			)
		)
			return true;
		if (
			!repeatPromptsBetween(prompts, from, to).some(
				(point) => point.repeatPath === path,
			)
		)
			return false;
		return current?.path ?? true;
	}

	/** Opening an Android invitation after a page commits that page, as Next does. */
	workerCanEditRepeat(
		path: string,
		uuid: string,
		action: "add" | "remove",
	): boolean {
		const access = this.workerRepeatAccess(path, uuid, action);
		if (typeof access !== "string") return access;
		this.saveScreenAnswers();
		return (
			this.validateScreen(access) &&
			this.workerRepeatAccess(path, uuid, action) !== false
		);
	}

	async workerCanEditRepeatAsync(
		path: string,
		uuid: string,
		action: "add" | "remove",
		evaluate: FormEngineAsyncEvaluator,
	): Promise<boolean> {
		const access = this.workerRepeatAccess(path, uuid, action);
		if (typeof access !== "string") return access;
		await this.saveScreenAnswersAsync(evaluate);
		return (
			(await this.validateScreenAsync(access, evaluate)) &&
			this.workerRepeatAccess(path, uuid, action) !== false
		);
	}

	/** The screen the entry is on, by path. */
	currentScreenPath(): string | undefined {
		return this.activeScreenPath;
	}

	/** Validate one screen's effectively visible questions: the whole form
	 *  for `/data`, else every path under the screen's. */
	validateScreen(path: string): boolean {
		return this.validateWhere((child) => this.containsControl(path, child));
	}

	async validateScreenAsync(
		path: string,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<boolean> {
		return this.validateWhereAsync(
			(child) => this.containsControl(path, child),
			evaluateAsync,
		);
	}

	private get deferCasePresentation(): boolean {
		return (
			this.rules.formScreens === "field-list-or-question" &&
			this.dag.hasCasePresentation
		);
	}

	/** FormEntryController.getQuestionPrompts includes only question events,
	 * in visible control order, including each concrete repeat row. */
	private *androidPrompts(
		screen: string,
		visible: ReadonlySet<string>,
	): Generator<[string, Field]> {
		for (const path of visible) {
			if (!this.containsControl(screen, path)) continue;
			const field = this.findField(path);
			if (field && !isContainer(field) && fieldHasWorkerControl(field.kind))
				yield [path, field];
		}
	}

	/** FormRelevancyUpdating snapshots question text against the old answers.
	 * The comparison uses Core's long/default form, even for a widget that
	 * renders Markdown. Old select choices are already held on the prompt. */
	private androidPromptsBeforeEdit(changed: readonly string[]) {
		const screen = this.activeScreenPath;
		if (
			!screen ||
			!this.deferCasePresentation ||
			!changed.some((path) => this.containsControl(screen, path))
		)
			return;
		const prior = new Map<string, AndroidPromptText>();
		for (const [path, field] of this.androidPrompts(
			screen,
			this.workerRelevantPaths(),
		)) {
			if (!this.dag.presentsCases(path)) continue;
			prior.set(path, {
				field,
				slot: fieldProseTemplate(field, "extended_text")
					? "extended_text"
					: "label",
			});
		}
		return prior;
	}

	/** Probe only the requested text. A comparison must not draw the rest
	 * of the widget, or publish a label/hint with an intermediate value. */
	private *androidText(
		probe: AndroidPromptText,
	): Generator<string, void, XPathValue> {
		const { field, slot } = probe;
		const template = fieldProseTemplate(field, slot);
		if (!template) return;
		const ref = fieldProseSlot(field, slot);
		let text = "";
		for (const part of template.parts)
			text +=
				part.kind === "text"
					? part.text
					: xpathToString(yield this.expressions.prose(part, ref));
		probe.text = text;
	}

	private readAndroidText(
		path: string,
		probe: AndroidPromptText | "android-app",
		updates?: Readonly<EngineStoreState>,
	): void {
		const reads =
			probe === "android-app"
				? this.androidAppWidgetInputs(path)
				: this.androidText(probe);
		let step = reads.next();
		while (!step.done)
			step = reads.next(
				evaluate(step.value, this.createEvalContext(path, updates)),
			);
	}

	private async readAndroidTextAsync(
		path: string,
		probe: AndroidPromptText | "android-app",
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		const reads =
			probe === "android-app"
				? this.androidAppWidgetInputs(path)
				: this.androidText(probe);
		let step = reads.next();
		while (!step.done) step = reads.next(await evaluateAsync(step.value, path));
	}

	/** QuestionsView.getHintText takes the first hint as the candidate and
	 * checks every prompt (including the first) up to a null or mismatch. */
	private *probeAndroidHints(
		prompts: readonly [string, Field][],
	): Generator<[string, AndroidPromptText]> {
		if (prompts.length < 2) return;
		const hint = (field: Field): AndroidPromptText => ({
			field,
			slot: workerFieldProseSlot(
				field,
				"hint",
				this.printDoc.forms[this.inputFormUuid] ?? {},
				this.device.platform,
			),
		});
		const first = hint(prompts[0][1]);
		yield [prompts[0][0], first];
		for (const [path, field] of prompts) {
			const probe = hint(field);
			yield [path, probe];
			if (probe.text === undefined || probe.text !== first.text) break;
		}
	}

	/** A screen shows its controls plus the enclosing group and repeat
	 * titles in QuestionsView. Control ancestry can differ from the XML
	 * paths, and only the screen's concrete repeat rows contribute. */
	private casePresentationPhase(
		path: string,
		screen: string | undefined,
		visible: ReadonlySet<string> | undefined,
	): EvaluationPhase | undefined {
		if (!screen || !visible?.has(path)) return;
		if (this.containsControl(screen, path)) return "presentation";
		if (!visible.has(screen) || !this.containsControl(path, screen)) return;
		const field = this.findField(path);
		if (field?.kind === "group" || field?.kind === "repeat") return "caption";
	}

	needsRepeatPromptPresentation(path: string): boolean {
		return this.deferCasePresentation && this.dag.presentsCases(path);
	}

	canPresentRepeatPrompt(path: string, point?: RepeatPromptPoint): boolean {
		if (!this.needsRepeatPromptPresentation(path)) return false;
		const prompt = this.repeatPromptPoints().find(
			(item) => item.repeatPath === path,
		);
		return (
			!!prompt?.visible &&
			(!point ||
				(prompt.repeatUuid === point.repeatUuid &&
					prompt.entryCount === point.entryCount)) &&
			this.workerRepeatAccess(path, prompt.repeatUuid, "add") !== false
		);
	}

	presentRepeatPrompt(path: string): void {
		const updates: EngineStoreState = {};
		this.evaluateAndCollect(path, updates, new Set(), "invitation");
		if (updates[path]) this.store.setState(updates);
	}

	async presentRepeatPromptAsync(
		path: string,
		evaluate: FormEngineAsyncEvaluator,
	): Promise<void> {
		const updates: EngineStoreState = {};
		await this.evaluateAndCollectAsync(
			path,
			updates,
			evaluate,
			new Set(),
			"invitation",
		);
		if (updates[path]) this.store.setState(updates);
	}

	/** FormEntryController skips irrelevant indexes. FormEntryPrompt
	 * requests itemsets and wording only when the question is drawn. */
	private screenCaseWork(): EvaluationWork | undefined {
		if (!this.rules.androidAppAnswers && !this.deferCasePresentation) return;
		return {
			values: [],
			required: [],
			presentation:
				this.deferCasePresentation && this.activeScreenPath
					? this.dag.casePresentationPaths(this.repeatCounts)
					: [],
			drawAndroidApps: true,
			openingScreen: true,
		};
	}

	private drawScreen(path: string | undefined): void {
		this.activeScreenPath = path;
		const work = this.screenCaseWork();
		if (work) this.evaluateWork(work);
		this.drawAndroidCalendarPickers(path);
	}

	private async drawScreenAsync(
		path: string | undefined,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		this.activeScreenPath = path;
		const work = this.screenCaseWork();
		if (work) await this.evaluateWorkAsync(work, evaluateAsync);
		this.drawAndroidCalendarPickers(path);
	}

	/** Enter a screen: a whole-form screen enters every section in order, a
	 *  section screen enters its section, and an Android group or question
	 *  screen initializes nothing (an unsectioned form defers no rows). */
	enterScreen(path: string): void {
		if (this.asyncRuntime)
			throw new Error("Screen entry requires the asynchronous evaluator.");
		if (path === this.rootPath) {
			this.enterAllSections();
			this.drawScreen(path);
			return;
		}
		const section = this.sectionAtScreenPath(path);
		if (section !== undefined) {
			this.enterSection(section);
			return;
		}
		this.drawScreen(path);
	}

	async enterScreenAsync(
		path: string,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		if (path === this.rootPath) {
			await this.enterAllSectionsAsync(evaluateAsync);
			await this.drawScreenAsync(path, evaluateAsync);
			return;
		}
		const section = this.sectionAtScreenPath(path);
		if (section !== undefined) {
			await this.enterSectionAsync(section, evaluateAsync);
			return;
		}
		await this.drawScreenAsync(path, evaluateAsync);
	}

	private sectionAtScreenPath(path: string): Uuid | undefined {
		return this.controls.find(
			(node) =>
				node.field.kind === "section" &&
				controlValuePath(node, this.rootPath) === path,
		)?.field.uuid;
	}

	/** A whole-form screen: every section entered, in document order. */
	private enterAllSections(): void {
		this.allSectionsEntered = true;
		const active = this.activeSectionUuid;
		const screen = this.activeScreenPath;
		for (const node of this.controls) {
			if (node.field.kind !== "section") continue;
			this.enterSection(node.field.uuid);
		}
		this.activeSectionUuid = active;
		this.activeScreenPath = screen;
	}

	private async enterAllSectionsAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		this.allSectionsEntered = true;
		const active = this.activeSectionUuid;
		const screen = this.activeScreenPath;
		for (const node of this.controls) {
			if (node.field.kind !== "section") continue;
			await this.enterSectionAsync(node.field.uuid, evaluateAsync);
		}
		this.activeSectionUuid = active;
		this.activeScreenPath = screen;
	}

	/** After an answer, enter the current screen again so rows its sections
	 *  now need are initialized. */
	private reenterActiveScreen(): void {
		if (this.allSectionsEntered) this.enterAllSections();
		else if (this.activeSectionUuid) this.enterSection(this.activeSectionUuid);
	}

	private async reenterActiveScreenAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		if (this.allSectionsEntered)
			await this.enterAllSectionsAsync(evaluateAsync);
		else if (this.activeSectionUuid)
			await this.enterSectionAsync(this.activeSectionUuid, evaluateAsync);
	}

	/**
	 * Validate the effectively visible questions on ONE page: `validateAll`
	 * restricted to the paths under `/data/<section.id>`. Marks them touched
	 * and returns whether the page is valid. This is what Next checks on a
	 * phone before it turns the page; Back never calls it.
	 */
	validateSection(sectionUuid: Uuid): boolean {
		const section = this.controls.find(
			(node) => node.field.uuid === sectionUuid,
		);
		if (section === undefined || section.field.kind !== "section") return true;
		const root = controlValuePath(section, this.rootPath);
		return this.validateWhere((path) => this.containsControl(root, path));
	}

	/**
	 * First effectively visible invalid question in runtime document order,
	 * across the form or, with `withinSection`, on that one page (its
	 * ancestor trail then starts at the section).
	 *
	 * Structural ancestors are returned by UUID because preview collapse state
	 * is structural, while the target itself keeps its concrete repeat path.
	 * Call after `validateAll()` / `validateSection()` so required checks
	 * have populated validity.
	 */
	firstInvalidFieldTarget(opts?: {
		readonly withinSection?: Uuid;
		/** Only a question on this screen (`FormScreenPage.path`). */
		readonly withinScreen?: string;
	}): InvalidFieldTarget | undefined {
		const states = this.store.getState();
		const relevant = this.workerRelevantPaths(states);
		const onScreen =
			opts?.withinScreen === undefined
				? () => true
				: (child: string) =>
						this.containsControl(opts.withinScreen as string, child);
		const walk = (
			nodes: ReadonlyArray<FieldTreeNode>,
			prefix: string,
			ancestorsVisible: boolean,
			ancestorUuids: readonly Uuid[],
		): InvalidFieldTarget | undefined => {
			for (const node of nodes) {
				const instancePath = controlValuePath(node, prefix);
				const effective = ancestorsVisible && relevant.has(instancePath);
				if (!effective) continue;
				const structural = isContainer(node.field);
				if (
					!structural &&
					fieldHasWorkerControl(node.field.kind) &&
					states[instancePath]?.valid === false &&
					onScreen(instancePath)
				) {
					return {
						fieldUuid: node.field.uuid,
						instancePath,
						ancestorUuids,
					};
				}
				if (node.field.kind === "repeat") {
					const nextAncestors = [...ancestorUuids, node.field.uuid];
					const count = this.instance.getRepeatCount(instancePath);
					for (let index = 0; index < count; index++) {
						const target = walk(
							node.children ?? [],
							`${instancePath}[${index}]`,
							this.repeatRowRelevant(
								node.field,
								instancePath,
								index,
								states[instancePath],
							),
							nextAncestors,
						);
						if (target !== undefined) return target;
					}
				} else if (node.children !== undefined) {
					const target = walk(node.children, instancePath, effective, [
						...ancestorUuids,
						node.field.uuid,
					]);
					if (target !== undefined) return target;
				}
			}
			return undefined;
		};
		if (opts?.withinSection !== undefined) {
			const section = this.controls.find(
				(node) => node.field.uuid === opts.withinSection,
			);
			if (section === undefined) return undefined;
			const sectionPath = controlValuePath(section, this.rootPath);
			return walk(
				section.children ?? [],
				sectionPath,
				states[sectionPath]?.visible !== false,
				[section.field.uuid],
			);
		}
		return walk(this.controls, this.rootPath, true, []);
	}

	/**
	 * Resolve one concrete runtime question to the structural containers that
	 * can hide it. Attachment recovery uses this after its queue reports the
	 * exact stable slot/path that blocked Submit.
	 */
	fieldTarget(
		targetPath: string,
		fieldUuid?: string,
	): InvalidFieldTarget | undefined {
		const walk = (
			nodes: ReadonlyArray<FieldTreeNode>,
			prefix: string,
			ancestorUuids: readonly Uuid[],
		): InvalidFieldTarget | undefined => {
			for (const node of nodes) {
				const instancePath = controlValuePath(node, prefix);
				const structural = isContainer(node.field);
				if (
					!structural &&
					instancePath === targetPath &&
					(fieldUuid === undefined || node.field.uuid === fieldUuid)
				) {
					return {
						fieldUuid: node.field.uuid,
						instancePath,
						ancestorUuids,
					};
				}
				if (node.field.kind === "repeat") {
					const nextAncestors = [...ancestorUuids, node.field.uuid];
					const count = this.instance.getRepeatCount(instancePath);
					for (let index = 0; index < count; index++) {
						const target = walk(
							node.children ?? [],
							`${instancePath}[${index}]`,
							nextAncestors,
						);
						if (target !== undefined) return target;
					}
				} else if (node.children !== undefined) {
					const target = walk(node.children, instancePath, [
						...ancestorUuids,
						node.field.uuid,
					]);
					if (target !== undefined) return target;
				}
			}
			return undefined;
		};
		return walk(this.controls, this.rootPath, []);
	}

	/**
	 * Materialize effective relevance through the structural tree.
	 *
	 * A child's own `visible` flag is only its authored expression. The wire
	 * suppresses the entire subtree of an irrelevant group/repeat, so every
	 * submission-facing consumer must also inherit all ancestor visibility.
	 */
	effectivelyVisiblePaths(
		states: Readonly<EngineStoreState> = this.store.getState(),
	): ReadonlySet<string> {
		return this.effectiveRelevance(states).visible;
	}

	/** Core's FormEntryModel.isIndexRelevant checks the submitted node and
	 * the nodes bound to every enclosing control. The submitted XML itself
	 * inherits relevance only from the primary-instance tree. */
	workerRelevantPaths(
		states: Readonly<EngineStoreState> = this.store.getState(),
	): ReadonlySet<string> {
		const published = states === this.store.getState();
		const cached = published ? this.workerRelevance : undefined;
		if (
			cached?.states === states &&
			cached.controls === this.controls &&
			cached.instance === this.instance
		)
			return cached.paths;
		const { visible, rows } = this.effectiveRelevance(states);
		let paths: ReadonlySet<string> = visible;
		if (this.controls !== this.tree) {
			const relevant = new Set<string>();
			const walk = (nodes: readonly FieldTreeNode[], prefix: string) => {
				for (const node of nodes) {
					const path = controlValuePath(node, prefix);
					if (!visible.has(path)) continue;
					relevant.add(path);
					if (node.children === undefined) continue;
					if (node.field.kind === "repeat") {
						const count = this.instance.getRepeatCount(path);
						for (let index = 0; index < count; index++) {
							const row = `${path}[${index}]`;
							if (rows.get(row)) walk(node.children, row);
						}
					} else walk(node.children, path);
				}
			};
			walk(this.controls, this.rootPath);
			paths = relevant;
		}
		if (published)
			this.workerRelevance = {
				states,
				controls: this.controls,
				instance: this.instance,
				paths,
			};
		return paths;
	}

	private workerRelevance?: {
		readonly states: Readonly<EngineStoreState>;
		readonly controls: readonly FieldTreeNode[];
		readonly instance: DataInstance;
		readonly paths: ReadonlySet<string>;
	};

	/** The visible field paths, and each repeat row's own effective
	 * relevance keyed by its concrete path. */
	private effectiveRelevance(states: Readonly<EngineStoreState>): {
		visible: ReadonlySet<string>;
		rows: ReadonlyMap<string, boolean>;
	} {
		const visible = new Set<string>();
		const rows = new Map<string, boolean>();
		const walk = (
			nodes: ReadonlyArray<FieldTreeNode>,
			prefix: string,
			ancestorsVisible: boolean,
		): void => {
			for (const node of nodes) {
				const fieldPath = `${prefix}/${node.field.id}`;
				const effective =
					ancestorsVisible && states[fieldPath]?.visible !== false;
				if (effective) visible.add(fieldPath);
				if (node.field.kind === "repeat") {
					const count = this.instance.getRepeatCount(fieldPath);
					for (let index = 0; index < count; index++) {
						const rowPath = `${fieldPath}[${index}]`;
						const rowRelevant =
							effective &&
							this.repeatRowRelevant(
								node.field,
								fieldPath,
								index,
								states[fieldPath],
							);
						rows.set(rowPath, rowRelevant);
						walk(node.children ?? [], rowPath, rowRelevant);
					}
				} else if (node.children) {
					walk(node.children, fieldPath, effective);
				}
			}
		};
		walk(this.tree, this.rootPath, true);
		return { visible, rows };
	}

	/** Effective main-instance relevance keyed by every runtime field path
	 * and every repeat row. A row is its own node in the instance, and one
	 * that is not relevant (a query repeat's condition false at it, or a
	 * count-placement row past the end of the result) drops out of every
	 * nodeset that selects it, so `count()` reads only the relevant rows
	 * (Core `XPathLazyNodeset.java::performEvaluation`).
	 * `stateOverrides` is the not-yet-committed prefix of an in-flight DAG
	 * cascade, so later expressions in the same worker revision observe a
	 * container that an earlier expression just hid or showed. */
	private effectiveRelevanceByPath(
		stateOverrides?: Readonly<EngineStoreState>,
	): Map<string, boolean> {
		const states =
			this.initializationStates ??
			(stateOverrides === undefined
				? this.store.getState()
				: { ...this.store.getState(), ...stateOverrides });
		const { visible, rows } = this.effectiveRelevance(states);
		const relevance = new Map([
			...Object.keys(states).map((path) => [path, visible.has(path)] as const),
			...rows,
		]);
		this.instance.addActivityRelevance(relevance);
		return relevance;
	}

	/** The one form this engine's input slice is rooted at. */
	private activeFormUuid(): Uuid {
		return this.inputFormUuid;
	}

	private expressionRuntime(): FormExpressionRuntime {
		const session = formSessionBindings(this.printDoc, this.inputFormUuid);
		return formExpressionRuntime(
			this.printDoc,
			this.inputFormUuid,
			this.lookupData ?? undefined,
			{
				searchInputInstanceId: INLINE_SEARCH_INPUT_INSTANCE_ID,
				operationIds: this.openingOperationIdBindings,
				workerProperty: this.workerProperty,
				datumId: session.datumId,
				formCaseProperty: this.formCaseProperty(session.formCaseProperty),
				itextId: (unit) => itextIdFor(this.printDoc, unit),
			},
		);
	}

	/** The form's own text in the language the entry shows, which
	 * `jr:itext` and `jr:choice-name` read (`formText.ts`); none for a form
	 * that reads neither. */
	private formText(): XPathFormText | undefined {
		const cached = this.formTextCache;
		if (cached?.doc === this.printDoc) return cached.text;
		const text = formReadsFormText(this.printDoc, this.inputFormUuid)
			? previewFormText(
					this.printDoc,
					this.inputFormUuid,
					this.presentationLanguage,
				)
			: undefined;
		this.formTextCache = { doc: this.printDoc, text };
		return text;
	}

	/**
	 * A form's case read. Over a device snapshot it is the device's own read,
	 * the casedb walk keyed on the entry's session datum. An engine built with
	 * no device world holds only the preloaded rows, so it reads those.
	 */
	private formCaseProperty(
		deviceRead: (caseType: string, property: string) => WireExpr,
	): (caseType: string, property: string) => WireExpr {
		if (this.hasCaseSnapshot) return deviceRead;
		return (caseType, property) => {
			const data = this.caseData.get(caseType);
			const caseId = data?.get("case_id");
			return caseId === undefined
				? w.str(data?.get(property) ?? "")
				: w.append(caseById(w.str(caseId), "casedb"), [
						casePropertyStep(property),
					]);
		};
	}

	private expressionSource(
		field: Field,
		slot: Exclude<FieldExpressionSlotRef["slot"], "android_app_input">,
	): string | undefined {
		return this.expressions.source({ entity: "field", uuid: field.uuid, slot });
	}

	/** A field's starting value as the XForm's `<setvalue>` prints it: under
	 * a date-and-time bind, date-and-time text is read in the device's own
	 * date and clock before the cast (`answerCast.ts`), as Core's cast keeps
	 * the written date and moves only the clock. */
	private startingValueSource(field: Field): string | undefined {
		const slot = {
			entity: "field",
			uuid: field.uuid,
			slot: "default_value",
		} as const;
		return this.bindTypeOf(field) === "xsd:dateTime"
			? this.expressions.startingDatetimeSource(slot)
			: this.expressions.source(slot);
	}

	/** A `required` that is the constant match-all. Requiredness decides by
	 * the stored tree, never by comparing printed text. */
	private requiredAlways(field: Field): boolean {
		const expression = this.expressions.expression({
			entity: "field",
			uuid: field.uuid,
			slot: "required",
		});
		return expression !== undefined && isMatchAll(expression);
	}

	private projectRequired(field: Field | undefined, authoredRequired: boolean) {
		return field !== undefined &&
			field.kind !== "hidden" &&
			this.caseCreateNames.has(field.uuid)
			? { required: true, authoredRequired }
			: { required: authoredRequired };
	}

	private reprojectRequired(
		field: Field | undefined,
		state: FieldState,
	): FieldState {
		const required = this.projectRequired(
			field,
			state.authoredRequired ?? state.required,
		);
		if (
			state.required === required.required &&
			state.authoredRequired === required.authoredRequired
		)
			return state;
		const projected = { ...state, authoredRequired: undefined, ...required };
		if (state.required && !projected.required && !state.value) {
			// Blank answers skip the constraint in both runtimes.
			const errorMessage = this.answerShapeError(state.path, projected);
			return { ...projected, valid: errorMessage === undefined, errorMessage };
		}
		return projected;
	}

	/** The writes of the form's case operations that save `field`'s answer
	 * (`lib/domain/caseWriteViews.ts`), which decide a Hidden Value's bind. */
	private fieldWrites(field: Field) {
		return (
			formCaseWriteViews(this.caseWriteDoc, this.inputFormUuid).get(
				field.uuid,
			) ?? []
		);
	}

	/** The worker instance drops irrelevant rows and elements before forwarding the form. */
	private submittedActivities(): SubmittedActivity[] | undefined {
		if (!this.instance.hasActivities()) return undefined;
		const facts: SubmittedActivity[] = [];
		const visible = this.effectivelyVisiblePaths();
		const visit = (
			nodes: readonly FieldTreeNode[],
			prefix: string,
			rows: SubmittedActivity["rows"],
		) => {
			for (const node of nodes) {
				const field = node.field;
				const path = `${prefix}/${field.id}`;
				if (!visible.has(path)) continue;
				if (field.kind === "repeat") {
					const state = this.store.getState()[path];
					for (
						let index = 0;
						index < this.instance.getRepeatCount(path);
						index++
					) {
						if (!this.repeatRowRelevant(field, path, index, state)) continue;
						visit(node.children ?? [], `${path}[${index}]`, [
							...rows,
							{ repeat: field.uuid, index },
						]);
					}
				} else if (field.kind === "group" || field.kind === "section") {
					visit(node.children ?? [], path, rows);
				} else if (field.kind === "connect_activity") {
					const { block, calculations } = activityWireContent(field.activity);
					const element = CONNECT_BLOCK_SHAPES[block].element;
					const value = (slot: (typeof calculations)[number]["slot"]) => {
						const child = calculations.find(
							(calculation) => calculation.slot === slot,
						);
						return child
							? (this.instance.get(`${path}/${element}/${child.leaf}`) ?? "")
							: "";
					};
					const occurrence = { fieldUuid: field.uuid, rows };
					switch (field.activity.kind) {
						case "assessment":
							facts.push({
								...occurrence,
								kind: "assessment",
								score: value("assessment_user_score"),
							});
							break;
						case "delivery":
							facts.push({
								...occurrence,
								kind: "delivery",
								entityId: value("deliver_entity_id"),
								entityName: value("deliver_entity_name"),
								workAreaId: value("deliver_work_area_id"),
							});
							break;
						case "learning-module":
						case "assigned-task":
							facts.push({ ...occurrence, kind: field.activity.kind });
							break;
					}
				}
			}
		};
		visit(this.tree, this.rootPath, []);
		return facts;
	}

	/**
	 * Collect the per-scope operation answer bindings for this form's
	 * case operations — `undefined` when the form carries none. Each
	 * repeat iteration's list is COMPLETE (root answers, every enclosing
	 * repeat's answers for that concrete instance, and the iteration's
	 * own answers), flattened parent-major in live instance order —
	 * exactly the completeness the storage executor binds each
	 * expression with. Non-relevant answers read blank and are marked
	 * `absent`, including inherited group relevance; non-relevant repeats
	 * contribute no iterations. Hidden
	 * calculated fields still participate. Values are instance strings; multi-select
	 * answers carry the real token array (the one namespace the SQL
	 * term compiler admits arrays in). Nested repeats form their OWN
	 * scopes, so an iteration's list excludes deeper repeats' answers —
	 * mirroring the validator's operation-correlation contract.
	 */
	computeOperationAnswers(): SubmissionOperationAnswers | undefined {
		const form = this.printDoc.forms[this.activeFormUuid() as string] as
			| Form
			| undefined;
		if (form === undefined || orderedCaseOperations(form).length === 0) {
			return undefined;
		}

		const relevant = this.effectivelyVisiblePaths();
		const untypedFields = new Set<Uuid>();
		for (const operation of orderedCaseOperations(form)) {
			if (
				operation.target?.kind === "new" &&
				operation.target.idFrom !== undefined &&
				this.printDoc.fields[operation.target.idFrom]?.kind === "hidden"
			)
				untypedFields.add(operation.target.idFrom);
			for (const write of operation.writes ?? []) {
				if (!write.untypedAnswer) continue;
				const answer = caseWriteValueField(write.value);
				if (answer?.link === false) untypedFields.add(answer.field);
			}
		}
		const repeatScopes = new Map<string, SubmissionAnswerEntry[][]>();
		const parentIterations = new Map<string, number[]>();
		const instancePositions = new Map<string, number[]>();
		const hasSkippedRows = new Set<string>();
		const repeatsWithCaseIds =
			this.expressions.deviceProgram()?.repeatsWithCaseIds;
		const rowKeys = new Map<string, string[]>();
		const scopeFor = (repeatUuid: string): SubmissionAnswerEntry[][] => {
			const existing = repeatScopes.get(repeatUuid);
			if (existing !== undefined) return existing;
			const created: SubmissionAnswerEntry[][] = [];
			repeatScopes.set(repeatUuid, created);
			return created;
		};

		// Register nested scopes even when their parent has no participating
		// iterations. Absence means a stale client to the submission verifier;
		// an empty scope means the current form has no effects there.
		const registerScopes = (nodes: ReadonlyArray<FieldTreeNode>): void => {
			for (const node of nodes) {
				if (node.field.kind === "repeat") scopeFor(node.field.uuid);
				if (node.children) registerScopes(node.children);
			}
		};
		registerScopes(this.tree);

		const entryFor = (
			field: Field,
			concretePath: string,
		): SubmissionAnswerEntry => {
			const participates = relevant.has(concretePath);
			const raw = participates ? (this.instance.get(concretePath) ?? "") : "";
			// Recalculate.wrapData chooses the stored class even when the
			// Hidden Value has the ordinary xsd:string bind.
			const scalar =
				participates &&
				(untypedFields.has(field.uuid) ||
					(field.kind === "hidden" && field.calculate))
					? this.instance.calculatedScalar(concretePath)
					: undefined;
			const held = isXPathDate(scalar)
				? "date"
				: typeof scalar === "number"
					? "number"
					: typeof scalar === "boolean"
						? "boolean"
						: "string";
			return {
				fieldUuid: field.uuid as string,
				value: field.kind === "multi_select" ? selectAnswerTokens(raw) : raw,
				...(participates ? {} : { absent: true as const }),
				...(field.kind === "hidden" &&
					field.calculate &&
					scalar !== undefined && {
						calculatedClass: held,
					}),
				...(untypedFields.has(field.uuid) && {
					untypedAnswerClass: held,
				}),
			};
		};

		/* Two-phase per level: gather the level's own leaf answers first
		 * (groups inline), THEN expand deferred repeats with the complete
		 * inherited + level context — a repeat later in document order
		 * still inherits its whole enclosing level. */
		const collectLevel = (
			nodes: ReadonlyArray<FieldTreeNode>,
			pathPrefix: string,
			inherited: ReadonlyArray<SubmissionAnswerEntry>,
			parentIteration?: number,
		): SubmissionAnswerEntry[] => {
			const level: SubmissionAnswerEntry[] = [];
			const deferredRepeats: Array<{
				node: FieldTreeNode;
				path: string;
			}> = [];
			const gather = (
				levelNodes: ReadonlyArray<FieldTreeNode>,
				prefix: string,
			): void => {
				for (const node of levelNodes) {
					const f = node.field;
					const fieldPath = `${prefix}/${f.id}`;
					if (f.kind === "group" || f.kind === "section") {
						// Both are DATA groups: answers nest under their id.
						if (node.children) gather(node.children, fieldPath);
						continue;
					}
					if (f.kind === "repeat") {
						deferredRepeats.push({ node, path: fieldPath });
						continue;
					}
					level.push(entryFor(f, fieldPath));
				}
			};
			gather(nodes, pathPrefix);

			for (const { node, path } of deferredRepeats) {
				const iterations = scopeFor(node.field.uuid as string);
				if (!node.children || !relevant.has(path)) continue;
				const instanceCount = this.instance.getRepeatCount(path);
				const repeatState = this.store.getState()[path];
				const positions = instancePositions.get(node.field.uuid) ?? [];
				instancePositions.set(node.field.uuid, positions);
				let sibling = 0;
				for (let i = 0; i < instanceCount; i++) {
					// A row that is not relevant has no iteration: its case
					// blocks are left out of the submission with it.
					if (!this.repeatRowRelevant(node.field, path, i, repeatState))
						continue;
					if (i !== sibling++) hasSkippedRows.add(node.field.uuid);
					positions.push(i);
					const enclosing = [...inherited, ...level];
					const iteration = iterations.length;
					if (
						this.entryKey !== undefined &&
						repeatsWithCaseIds?.has(node.field.uuid)
					) {
						const keys = rowKeys.get(node.field.uuid) ?? [];
						keys.push(this.ensureRepeatInstanceKeys(path, instanceCount)[i]);
						rowKeys.set(node.field.uuid, keys);
					}
					const own = collectLevel(
						node.children,
						`${path}[${i}]`,
						enclosing,
						iteration,
					);
					iterations.push([...enclosing, ...own]);
					if (parentIteration !== undefined) {
						const parents = parentIterations.get(node.field.uuid) ?? [];
						parents.push(parentIteration);
						parentIterations.set(node.field.uuid, parents);
					}
				}
			}
			return level;
		};

		const root = collectLevel(this.tree, this.rootPath, []);
		return {
			root,
			repeats: [...repeatScopes.entries()].map(([repeat, iterations]) => ({
				repeat,
				iterations,
				...(rowKeys.has(repeat) && { rowKeys: rowKeys.get(repeat) }),
				...(hasSkippedRows.has(repeat) && {
					instancePositions: instancePositions.get(repeat),
				}),
				...(parentIterations.has(repeat) && {
					parentIterations: parentIterations.get(repeat),
				}),
			})),
		};
	}

	/** Use the same instance, relevance and initialization context as an
	 * evaluation in the running form. The verifier owns its evaluator and
	 * the signed world in which this engine was constructed. */
	workerReplayContext(path: string, state?: Readonly<EngineStoreState>) {
		return this.createEvalContext(path, state);
	}

	/** During a replay, the questions and case choices shown since the
	 * previous answers action began (`replayWorkerAction`). */
	private replayShownSinceAnswers?: {
		worker: Set<string>;
		visible: Set<string>;
		choices: Map<string, Set<readonly LookupChoice[]>>;
	};

	async replayWorkerAction(
		action: FormWorkerAction,
		evaluate: FormEngineAsyncEvaluator,
	): Promise<boolean | undefined> {
		const invalidAction = () =>
			new CaptureSubmissionRejectedError(
				"This form’s earlier answers or repeat rows no longer match. You can reopen the form and try again.",
			);
		/* A worker answers what the form shows them. Their answer is applied
		 * by the request after the one in flight when they gave it, so a
		 * question that request hid still takes it: Web Apps queues answers
		 * behind the request in flight (`web_form_session.js::serverRequest`
		 * blocks only Submit) and Formplayer writes one to a question that is
		 * no longer relevant (`FormEntryController::answerQuestion` checks no
		 * relevance). What the worker could see is every state from the start
		 * of the previous answers action through the start of this one. */
		this.replayShownSinceAnswers ??= {
			worker: new Set<string>(),
			visible: new Set<string>(),
			choices: new Map<string, Set<readonly LookupChoice[]>>(),
		};
		const shown = this.replayShownSinceAnswers;
		const worker = this.workerRelevantPaths();
		const visible = this.effectivelyVisiblePaths();
		const currentChoices = new Map<string, Set<readonly LookupChoice[]>>();
		for (const path of visible) shown.visible.add(path);
		// Web Apps captures the positions before queuing the request. Keep
		// the immutable lists from the same interval as the visible questions.
		// The fresh request still resolves each submitted position separately.
		const state = this.store.getState();
		for (const path of worker) {
			shown.worker.add(path);
			const choices = state[path]?.choices;
			if (!choices?.length || !this.webCaseChoiceField(path)) continue;
			const previous = shown.choices.get(path);
			if (previous) previous.add(choices);
			else shown.choices.set(path, new Set([choices]));
			if (action.kind === "answers")
				currentChoices.set(path, new Set([choices]));
		}
		switch (action.kind) {
			case "answers": {
				const changed: string[] = [];
				for (const encoded of action.answers) {
					const decoded = decodeWorkerAnswer(
						this.workerHistoryInputs.get(encoded.path),
						encoded,
					);
					if (!decoded) throw invalidAction();
					const { path, value, androidApp } = decoded;
					this.workerHistoryInputs.set(path, value);
					const field = this.findField(path);
					const launch =
						androidApp === undefined || !shown.visible.has(androidApp)
							? undefined
							: this.androidAppDefinitionAt(androidApp);
					if (
						!field ||
						(launch === undefined
							? androidApp !== undefined ||
								!shown.worker.has(path) ||
								!fieldHasWorkerControl(field.kind) ||
								isContainer(field)
							: path !== androidApp &&
								!launch.destinations.some((result) => result.path === path)) ||
						!this.setValue(path, value, decoded)
					)
						throw invalidAction();
					changed.push(path);
				}
				this.replayShownSinceAnswers = {
					worker: new Set(worker),
					visible: new Set(visible),
					choices: currentChoices,
				};
				await this.settleValueChangesAsync(changed, evaluate);
				return;
			}
			case "repeat-added":
			case "repeat-removed": {
				const repeat = this.findField(action.path);
				if (
					repeat?.kind !== "repeat" ||
					repeat.repeat_mode !== "user_controlled" ||
					!this.materializePaths(action.path).includes(action.path)
				)
					throw invalidAction();
				const kind = action.kind === "repeat-added" ? "add" : "remove";
				if (
					!(await this.workerCanEditRepeatAsync(
						action.path,
						repeat.uuid,
						kind,
						evaluate,
					))
				)
					return;
				if (action.kind === "repeat-added") {
					await this.addRepeatAsync(action.path, evaluate);
				} else {
					await this.removeRepeatAsync(action.path, action.index, evaluate);
				}
				return;
			}
			/* The worker moves only to a screen or section the form has as they
			 * move (`EngineController.enterScreenAsync`, `enterSectionAsync`). */
			case "repeat-prompt-opened":
				if (!this.canPresentRepeatPrompt(action.path)) throw invalidAction();
				await this.presentRepeatPromptAsync(action.path, evaluate);
				return;
			case "screen-opened":
				if (!this.formScreens().some(({ path }) => path === action.path))
					throw invalidAction();
				await this.enterScreenAsync(action.path, evaluate);
				return;
			case "section-opened":
				if (!this.sectionScreens().some(({ uuid }) => uuid === action.section))
					throw invalidAction();
				await this.enterSectionAsync(action.section as Uuid, evaluate);
				return;
			case "screen-answers-saved":
				await this.saveScreenAnswersAsync(evaluate);
				return;
			case "screen-validated":
				await this.validateScreenAsync(action.path, evaluate);
				return;
			case "section-validated":
				await this.validateSectionAsync(action.section as Uuid, evaluate);
				return;
			case "form-validated":
				return this.validateAllAsync(evaluate);
			case "resumed":
				this.restoredEntry = {
					checkpoint: this.entryCheckpoint(),
					preserveAllValues: action.preserveAllValues,
				};
				await this.initializeAsync(evaluate);
				return;
			case "submit-prepared":
				await this.prepareSubmitAsync(evaluate);
				return;
		}
	}

	/**
	 * The attachment names this submission actually carries.
	 *
	 * Walks every capture question, including one instance per live repeat
	 * iteration, and collects the non-empty answers of the questions that
	 * are still RELEVANT. That set is what the server prepares; everything
	 * else staged under this form entry is discarded.
	 *
	 * ## Why this consults visibility when the case-property collector does not
	 *
	 * The case-property walk deliberately ignores `state.visible`, for a
	 * storage reason: an omitted key is the only JSONB shape that passes
	 * AJV strict-mode validation, so a hidden field's value still lands.
	 * That reason has nothing to say about attachments, and the wire
	 * semantics here point the other way — an irrelevant question's node is
	 * omitted from the submitted instance entirely
	 * (`XFormSerializingVisitor::serializeNode` returns null for a
	 * non-relevant node), so its attachment is genuinely not part of the
	 * submission.
	 *
	 * Nova then diverges from the platform in one direction, on purpose.
	 * The real runtime uploads the FILE anyway, because
	 * `FormSubmissionHelper::getMultiPartFormBody` enumerates the session's
	 * media directory rather than the answers — so an irrelevant question's
	 * bytes, and a deleted repeat instance's, still ride the submission,
	 * still consume one of the 50 attachment slots, and land in HQ
	 * referenced by nothing. Replicating that would import a known defect
	 * into a lane with no reason to inherit it.
	 */
	collectAttachmentReferences(): SubmissionAttachmentReference[] {
		const references: SubmissionAttachmentReference[] = [];
		const states = this.store.getState();
		const walk = (
			nodes: FieldTreeNode[],
			prefix: string,
			ancestorsVisible: boolean,
		): void => {
			for (const node of nodes) {
				const f = node.field;
				const fieldPath = `${prefix}/${f.id}`;
				const effective =
					ancestorsVisible && states[fieldPath]?.visible !== false;
				if (f.kind === "repeat") {
					const count = this.instance.getRepeatCount(fieldPath);
					for (let i = 0; i < count; i++) {
						walk(
							node.children ?? [],
							`${fieldPath}[${i}]`,
							effective &&
								this.repeatRowRelevant(f, fieldPath, i, states[fieldPath]),
						);
					}
					continue;
				}
				if (node.children) {
					walk(node.children, fieldPath, effective);
					continue;
				}
				if (!isCaptureFieldKind(f.kind)) continue;
				if (!effective) continue;
				const raw = this.instance.get(fieldPath);
				const state = states[fieldPath];
				// A starting filename is submitted as text. Only a worker's selection
				// reserves staged bytes. Older checkpoints record the edit without its name.
				const chosen =
					state?.captureFileName ?? (state?.edited ? state.value : undefined);
				if (typeof raw === "string" && raw !== "" && chosen === raw) {
					references.push({
						attachmentName: raw,
						fieldUuid: f.uuid,
						instancePath: fieldPath,
					});
				}
			}
		};
		walk(this.tree, this.rootPath, true);
		return references;
	}

	/**
	 * Classify a capture slot at the instant Submit reaches its form-wide
	 * attachment barrier.
	 *
	 * A relevance-hidden slot is dormant: its draft and any failed-encoding
	 * diagnostic remain available if the question reappears, but neither is
	 * part of this submission. A path absent from the current runtime tree
	 * (field deletion or repeat-instance removal) is retired permanently.
	 */
	attachmentPathDisposition(path: string): AttachmentPathDisposition {
		const node = this.findTreeNode(path);
		if (node === undefined || !isCaptureFieldKind(node.field.kind)) {
			return "removed";
		}
		return this.answerPathDisposition(path);
	}

	answerPathDisposition(path: string): AttachmentPathDisposition {
		const states = this.store.getState();
		const state = states[path];
		if (state === undefined || state === DEFAULT_ENGINE_STATE) {
			return "removed";
		}
		return this.effectivelyVisiblePaths(states).has(path)
			? "active"
			: "dormant";
	}

	/**
	 * Whether submitting now closes the form's own case: a close form whose
	 * close condition holds over the current answers, or that has none, and
	 * a registration whose close condition holds. The condition is form logic
	 * over the answers, evaluated as the device evaluates the close block's
	 * relevance. A condition this synchronous evaluator cannot run (one that
	 * needs the XPath worker) is counted as holding, so a caller refusing a
	 * close on a case the device lacks refuses rather than writes.
	 */
	ownCloseHolds(): boolean {
		if (this.formType !== "close" && this.formType !== "registration")
			return false;
		const source = this.expressions.source({
			entity: "form",
			uuid: this.inputFormUuid,
			slot: "form_close_condition",
		});
		if (source === undefined) return this.formType === "close";
		try {
			return toBoolean(evaluate(source, this.createEvalContext(this.rootPath)));
		} catch {
			return true;
		}
	}

	/**
	 * One submission: the form, its entry, the attachment answers it carries,
	 * the answers its case operations read, and on a follow-up or close form
	 * the ordered cases it was opened for. Every case change the form makes is
	 * one of its operations, its own case first; the server builds them from
	 * the committed form and evaluates each against these answers, so the
	 * engine sends answers and never a case write.
	 *
	 * Throws when the form is a follow-up or close form and no `caseIds` are
	 * supplied: both operate on a selected case.
	 */
	computeSubmissionMutation(args: {
		caseIds?: readonly string[];
		/**
		 * This form entry's attachment scope, supplied by the CONTROLLER
		 * rather than owned here.
		 *
		 * The engine is recreated mid-entry whenever the blueprint changes
		 * during live preview (that is what makes an edited `default_value`
		 * visible immediately), so a key minted here would rotate under the
		 * worker and orphan every attachment they had already staged. The
		 * controller's lifetime is the entry's lifetime, so the key lives
		 * there.
		 */
		entryKey: string;
	}): SubmissionMutation {
		const operationAnswers = this.computeOperationAnswers();
		const activities = this.submittedActivities();
		const protocol = {
			formUuid: this.entryUuid,
			entryKey: args.entryKey,
			// Always present, even when empty: an empty list is the exact
			// projection that retires every unreferenced staged attachment for
			// this entry.
			attachmentRefs: this.collectAttachmentReferences(),
			...(operationAnswers !== undefined && {
				operationAnswers: {
					...operationAnswers,
					...(this.workerHistory && {
						workerHistory: structuredClone(this.workerHistory),
					}),
				},
			}),
			...(activities !== undefined && { activities }),
		};
		switch (this.formType) {
			case "survey":
				return { kind: "survey", ...protocol };
			case "registration":
				return { kind: "registration", ...protocol };
			case "followup":
			case "close": {
				if (!this.requiresSelectedRecord)
					return { kind: this.formType, ...protocol, caseIds: [] };
				if (args.caseIds === undefined || args.caseIds.length === 0) {
					throw new Error(
						compilerBugMessage({
							where: "preview.formEngine.computeSubmissionMutation",
							invariant: `form type \`${this.formType}\` requires at least one bound case in \`caseIds\`, but none was supplied`,
							detail:
								"Followup and close forms operate on one or more selected case rows; the running-app view carries that ordered selection. Reaching this throw means the consumer invoked the engine method without threading it through the call.",
						}),
					);
				}
				return { kind: this.formType, ...protocol, caseIds: args.caseIds };
			}
			default: {
				const _exhaustive: never = this.formType;
				throw new Error(
					unhandledKindMessage({
						where: "preview.formEngine.computeSubmissionMutation",
						family: "FormType",
						received: _exhaustive,
						knownKinds: ["survey", "registration", "followup", "close"],
					}),
				);
			}
		}
	}

	/** Read a path's state directly (non-reactive). For reactive access,
	 *  use `useStore(engine.store, s => s[path])` in components. */
	getState(path: string): FieldState {
		return this.store.getState()[path] ?? DEFAULT_ENGINE_STATE;
	}

	/** Determine concrete receiver answers in sender topic order using this
	 * entry's published fields, active-language labels and filtered choices. */
	displayMessageAnswers(
		senderPath: string,
		message: QuestionMessage,
	): { path: string; value: string }[] {
		if (!this.rules.questionChannels) return [];
		const sender = this.findField(senderPath);
		if (!sender || !("sendTopics" in sender) || !sender.sendTopics) return [];
		const scope = questionChannelScope(senderPath);
		const targets = Object.entries(this.store.getState()).flatMap(
			([path, state]) => {
				if (questionChannelScope(path) !== scope || !state.visible) return [];
				const receiver = this.findField(path);
				if (!receiver || !("receiveFrom" in receiver) || !receiver.receiveFrom)
					return [];
				const value = receivedAnswer(
					receiver,
					state,
					message,
					this.device.platform,
				);
				return value === undefined
					? []
					: [{ path, value, channel: receiver.receiveFrom.channel }];
			},
		);
		return sender.sendTopics.flatMap((channel) =>
			targets.filter((target) => target.channel === channel),
		);
	}

	/** Get the engine's active field tree — used by the controller when it
	 *  needs to look up a field by UUID after a subscription fires. */
	getControlTree(): readonly FieldTreeNode[] {
		return this.controls;
	}

	getFieldTree(): FieldTreeNode[] {
		return this.tree;
	}

	/** Report retained inline answers that a native prompt cannot resolve.
	 * No answer, choice, constraint or emitted behavior is changed. */
	choiceAnswerDiagnostic(): ChoiceAnswerDiagnostic | undefined {
		return choiceAnswerDiagnostic(
			this.tree,
			(path) => this.getState(path),
			this.workerRelevantPaths(),
			this.rootPath,
		);
	}

	/** Get all paths affected by a change at the given path, in topological
	 *  evaluation order. Used by the EngineController to sync only the
	 *  affected entries to the runtime store after a setValue cascade. */
	getAffectedPaths(path: string): string[] {
		return this.dag.getAffected(path, this.repeatCounts);
	}

	/** Refresh the narrow document surface used only when Preview emits case
	 * writes. A Builder case-destination edit changes no value, DAG edge or
	 * field path, so rebuilding or settling the evaluator would be wasted work;
	 * submission still has to observe the new destination exactly. The one
	 * rendered state it reaches is a question that gains or loses the case
	 * name or external ID check or the required flag for a new case's name. */
	refreshCaseWriteDoc(input: FormEngineInput): string[] {
		this.caseWriteDoc = caseWriteDocOf(input);
		this.repeatCountName = repeatCountNameOf(input.repeatCountNames);
		return this.adoptCaseQuestionRules(input);
	}

	/** Adopt the count node names of the form's current plan of generated
	 * nodes. Reordering siblings or editing a Connect id moves no path, so no
	 * other refresh runs, yet either can rename a count node. */
	refreshRepeatCountNames(names: Readonly<Record<string, string>>): void {
		this.repeatCountName = repeatCountNameOf(names);
	}

	/**
	 * Rebuild only the TriggerDag from a refreshed form input. Does NOT rebuild
	 * the DataInstance or field states — only the dependency graph + the
	 * cached field tree.
	 *
	 * Used by the EngineController when a single field's expression changes:
	 * the DAG topology may have changed (new references) but existing values
	 * and states are still valid.
	 */
	rebuildDag(input: FormEngineInput): void {
		this.rootName = formRootName(input.form);
		this.formRootAttributes = xformDataRootRuntimeAttributes(
			input.wireName ?? input.form.name,
		);
		this.instance.setRoot(this.rootName, this.formRootAttributes);
		({
			submitted: this.tree,
			controls: this.controls,
			contains: this.containsControl,
		} = formFieldTrees(
			input.formUuid,
			input.fields,
			input.fieldOrder,
			this.rootPath,
		));
		this.printDoc = printableDocOf(input);
		this.inputFormUuid = input.formUuid;
		this.expressions = this.expressionRuntime();
		this.caseWriteDoc = caseWriteDocOf(input);
		this.instance.refreshTemplate(
			this.tree,
			this.bindTypeOf,
			this.expressions.repeatCountCarriers,
		);
		this.repeatCountName = repeatCountNameOf(input.repeatCountNames);
		this.dag = this.buildTriggerDag();
		this.activeSectionUuid = resolveCurrentPage(
			this.sectionScreens(),
			this.activeSectionUuid,
			pageUuid,
		)?.uuid;
		this.adoptCaseQuestionRules(input);
	}

	/**
	 * Re-evaluate expressions for specific paths and write only the changed
	 * results to the internal store. Used by the EngineController for
	 * targeted updates when a single field's expression changes —
	 * avoids re-evaluating the entire form.
	 */
	evaluatePathsInto(paths: string[]): void {
		this.evaluateWork({ values: paths, required: paths });
	}

	/** Explicit document changes re-evaluate those fields and their cascades;
	 * required-only dependents keep their non-metadata expressions untouched. */
	evaluateChangedPathsInto(changedPaths: readonly string[]): string[] {
		const explicit = changedPaths.flatMap((path) =>
			this.materializePaths(path),
		);
		const affected = this.dag.getAffectedWork(changedPaths, this.repeatCounts);
		const work = {
			values: [...new Set([...explicit, ...affected.values])],
			required: [...new Set([...explicit, ...affected.required])],
		};
		this.evaluateWork(work);
		return [...new Set([...work.values, ...work.required])];
	}

	private evaluateWork(work: EvaluationWork): void {
		const updates: EngineStoreState = {};
		this.evaluateWorkInto(work, updates);
		if (Object.keys(updates).length > 0) this.store.setState(updates);
	}

	/** Core stores output fragments for later display. Reading one, an
	 * itemset or a constraint can create a blank case property, so finish
	 * the triggerables first. A rebuilt itemset can remove an answer.
	 * Cascade only those actual changes before checking constraints. */
	private *evaluationOrder(
		work: EvaluationWork,
		updates: EngineStoreState,
	): Generator<
		[
			string,
			EvaluationPhase | "android-app" | AndroidPromptText,
			InitializationExpression["shared"]?,
		]
	> {
		let batch = work;
		const state = (path: string) =>
			updates[path] ?? this.store.getState()[path];
		const screen = this.activeScreenPath;
		const defer = this.deferCasePresentation;
		const drawApps = work.drawAndroidApps && this.rules.androidAppAnswers;
		if (drawApps) {
			this.fieldPathsByUuid();
			this.androidAppInputs.clear();
		}
		const pendingApps = drawApps && this.androidAppPaths.size > 0;
		const webTree =
			!work.triggerablesOnly &&
			this.rules.recalculation === "every-request" &&
			this.dag.hasCasePresentation;
		let visible =
			webTree || ((defer || pendingApps) && screen)
				? this.workerRelevantPaths()
				: undefined;
		const presentation = new Set<string>();
		for (;;) {
			for (const { path, type, shared } of this.dag.triggerables(
				batch,
				this.repeatCounts,
			))
				yield [path, type, shared];
			if (batch.triggerablesOnly) return;
			for (const path of batch.presentation ?? []) presentation.add(path);
			for (const path of batch.values) {
				const current = state(path);
				if (
					current &&
					this.expressionsForEvaluation(path, current).some(({ type }) =>
						inPhase(type, "presentation"),
					)
				)
					presentation.add(path);
			}
			if (
				visible &&
				(webTree || batch.values.length) &&
				Object.keys(updates).length
			) {
				// A question can appear under a group whose relevance changed
				// without any change to the question's own expression.
				const next = this.workerRelevantPaths({
					...this.store.getState(),
					...updates,
				});
				for (const path of next)
					if (!visible.has(path) && this.dag.presentsCases(path))
						presentation.add(path);
				visible = next;
			}
			// FormEntryActivityUIController.updateFormRelevancies compares
			// surviving prompts before rebuilding any intent widgets. An
			// IntentWidget (including BarcodeWidget) is always rebuilt.
			const comparedChoices = new Set<string>();
			if (batch === work && visible && work.priorPrompts) {
				for (const [path, old] of work.priorPrompts) {
					const { field, slot } = old;
					if (!visible.has(path)) continue;
					if (
						field.kind === "barcode" ||
						this.androidAppPaths.has(stripIndices(path))
					) {
						presentation.add(path);
						continue;
					}
					const probe: AndroidPromptText = { field, slot };
					yield [path, probe];
					if (probe.text !== old.text) {
						presentation.add(path);
						continue;
					}
					if (
						(field.kind === "single_select" || field.kind === "multi_select") &&
						field.optionsSource.kind !== "inline"
					) {
						// hasSameDisplayContent short-circuits on changed text.
						// The new FormEntryPrompt holds the populated itemset.
						const before = state(path)?.choices;
						yield [path, "compare-choices"];
						if (state(path)?.choices !== before) {
							comparedChoices.add(path);
							presentation.add(path);
							continue;
						}
					}
					// Android leaves an equivalent widget in place, including its
					// original hint. Keep any outstanding validation work.
					if (presentation.delete(path)) yield [path, "validation"];
				}
			}
			const opening =
				batch === work && work.openingScreen && defer && screen && visible
					? [...this.androidPrompts(screen, visible)]
					: undefined;
			let cleared: string | undefined;
			// Formplayer's Walker reads visible controls in form order after the
			// triggerables settle. A later label may materialize a missing child.
			// QuestionsView reads ancestor captions, then builds the widgets in
			// control order. WidgetFactory generates an intent before its
			// QuestionWidget constructor reads that question's own wording.
			const ordered =
				visible && (webTree || drawApps)
					? new Set([...visible, ...presentation])
					: presentation;
			for (const path of ordered) {
				if (opening && path === opening[0]?.[0])
					yield* this.probeAndroidHints(opening);
				if (
					pendingApps &&
					screen &&
					visible?.has(path) &&
					this.androidAppPaths.has(stripIndices(path)) &&
					this.containsControl(screen, path) &&
					!this.androidAppInputs.has(path)
				)
					yield [path, "android-app"];
				if (!presentation.delete(path)) continue;
				// Walker steps past irrelevant prompts and their descendants
				// without reading their wording or itemsets.
				if (webTree && !visible?.has(path) && this.dag.presentsCases(path))
					continue;
				const phase =
					defer && this.dag.presentsCases(path)
						? this.casePresentationPhase(path, screen, visible)
						: "presentation";
				if (!phase) continue;
				const before = state(path)?.value;
				yield [
					path,
					phase === "presentation" && comparedChoices.has(path)
						? "compared"
						: phase,
				];
				if (before !== state(path)?.value) {
					cleared = path;
					break;
				}
			}
			if (!cleared) return;
			// Finish this unselection's calculations before another list
			// reads them. Leave later lists in dependency order.
			batch = this.dag.getCascadeWork([{ anchor: cleared }], this.repeatCounts);
		}
	}

	/** A validation error returns the original verdict. Checking again
	 * after the warning, calculations or wording could reverse it. A choice
	 * list that actually changed the answer still needs the new check. */
	private checkedWebAnswer(work: EvaluationWork, state: FieldState): boolean {
		return (
			work.checkedWebAnswers !== undefined &&
			this.dag.presentsCases(state.path) &&
			work.checkedWebAnswers.some(
				({ path, value }) => path === state.path && value === state.value,
			)
		);
	}

	private evaluateWorkInto(
		work: EvaluationWork,
		updates: EngineStoreState,
	): void {
		if (this.asyncRuntime) return;
		const constraints = new Set<string>();
		for (const [path, phase, shared] of this.evaluationOrder(work, updates)) {
			if (phase === "android-app" || typeof phase === "object") {
				this.readAndroidText(path, phase, updates);
				continue;
			}
			const result =
				shared &&
				evaluate(shared.source, this.createEvalContext(path, updates));
			for (const target of shared?.targets ?? [path])
				this.evaluateAndCollect(target, updates, constraints, phase, result);
		}
		for (const path of constraints) {
			const state = updates[path] ?? this.store.getState()[path];
			if (!this.checkedWebAnswer(work, state))
				this.evaluateValidationAndCollect(path, state, updates);
		}
	}

	/**
	 * Re-seed a field's CONSTANT required flag at every live instance. A
	 * `required` of `true()` / `false()` is not a DAG expression (nothing
	 * can trigger it), so it is read once when a state is seeded; an author
	 * switching it while the form runs reaches the live state only through
	 * here. A conditional `required` is left to the ordinary evaluation,
	 * which owns it.
	 */
	reseedRequired(pathTemplate: string, field: Field): void {
		const expression = this.expressions.expression({
			entity: "field",
			uuid: field.uuid,
			slot: "required",
		});
		if (
			expression !== undefined &&
			!isMatchAll(expression) &&
			!isMatchNone(expression)
		) {
			return;
		}
		const required = expression !== undefined && isMatchAll(expression);
		const updates: EngineStoreState = {};
		const states = this.store.getState();
		for (const path of this.materializePaths(pathTemplate)) {
			const state = states[path];
			if (
				state === undefined ||
				(state.authoredRequired ?? state.required) === required
			)
				continue;
			updates[path] = { ...state, ...this.projectRequired(field, required) };
		}
		if (Object.keys(updates).length > 0) {
			this.store.setState(updates);
		}
	}

	/** Return all paths tracked by the DAG, in topological order. */
	getAllPaths(): string[] {
		const paths = new Set(this.dag.getAllPaths(this.repeatCounts));
		// A removed final reference leaves no DAG node, but its previous
		// rendered value still needs one pass to return to literal wording.
		for (const [path, state] of Object.entries(this.store.getState())) {
			if (this.hasResolvedProse(state)) paths.add(path);
		}
		return [...paths];
	}

	private hasResolvedProse(state: FieldState): boolean {
		return (
			state.resolvedLabel !== undefined ||
			state.resolvedHint !== undefined ||
			state.resolvedHelp !== undefined ||
			state.resolvedAddFirstLabel !== undefined ||
			state.resolvedAddLabel !== undefined ||
			state.resolvedOptionLabels !== undefined
		);
	}

	/** Value of a native repeat case-ID calculation, stable across later
	 * evaluation and row reindexing. */
	private generatedRepeatCaseId(path: string): string | undefined {
		const program = this.expressions.deviceProgram();
		if (program === undefined || this.entryKey === undefined) return undefined;
		const coordinate = stripIndices(path);
		const rows = repeatRowsAtPath(path);
		const selected = program.selectedCaseIds.get(coordinate);
		if (selected !== undefined) {
			const id = this.instance.get(rebaseOntoContext(selected.scope.id, path));
			const position = rows.findIndex(
				({ repeat }) => stripIndices(repeat) === selected.scope.row,
			);
			if (id === undefined || position < 0) return undefined;
			const row = rows[position - 1];
			const key = row === undefined ? undefined : this.caseIdRowKey(row);
			return selectedCaseEffectId(
				this.printDoc.appId,
				this.entryKey,
				selected.operation,
				id,
				rows[position].index,
				key,
			);
		}
		const operation = program.repeatCaseIds.get(coordinate);
		const row = rows.at(-1);
		if (operation === undefined || row === undefined) return undefined;
		const key = this.caseIdRowKey(row);
		return key === undefined
			? undefined
			: repeatRowCaseId(this.printDoc.appId, this.entryKey, operation, key);
	}

	private caseIdRowKey(row: {
		repeat: string;
		index: number;
	}): string | undefined {
		return this.ensureRepeatInstanceKeys(
			row.repeat,
			this.instance.getRepeatCount(row.repeat),
		)[row.index];
	}

	/** Generated binds have no question state. */
	private generatedRules(path: string) {
		const explicit = this.expressions
			.deviceProgram()
			?.rules.get(stripIndices(path));
		if (explicit !== undefined)
			return this.dag
				.getExpressions(path)
				.filter(
					(rule) => rule.type === "calculate" || rule.type === "relevant",
				);
		if (
			!this.instance.hasActivityCalculation(path) &&
			!this.instance.hasCountCarrier(path)
		)
			return [];
		return this.dag
			.getExpressions(path)
			.filter(({ type }) => type === "calculate");
	}

	private storeGeneratedCalculation(path: string, value: XPathValue): void {
		if (this.instance.hasCountCarrier(path)) {
			this.instance.set(path, repeatCountCarrierValue(value)?.toString() ?? "");
			return;
		}
		const type =
			this.expressions
				.deviceProgram()
				?.calculationTypes.get(stripIndices(path)) ?? "untyped";
		const scalar = unpackXPathRuntimeValue(value);
		const text =
			isXPathDate(scalar) && type === "datetime"
				? instantDatetimeValue(scalar.instant(), this.castZone)
				: (setvalueText(scalar, type) ?? "");
		this.instance.set(path, text, calculatedScalar(type, scalar, text));
	}

	private expressionsForEvaluation(path: string, state: FieldState) {
		const expressions = this.dag.getExpressions(path);
		return this.hasResolvedProse(state) &&
			!expressions.some(({ type }) => type === "output")
			? [...expressions, { type: "output" as const, expr: "" }]
			: expressions;
	}

	/** QuestionsView reads long and markdown titles for an ancestor.
	 * FormEntryCaption.getRepeatText reads the title and just the invitation
	 * for the current count, falling back to addLabel for the first entry. */
	private displayedProse(field: Field, path: string, phase: EvaluationPhase) {
		return (slot: Parameters<typeof fieldProseTemplate>[1]) => {
			if (
				field.kind === "repeat" &&
				(slot === "addFirstLabel" || slot === "addLabel")
			) {
				if (phase === "caption") return;
				if (this.needsRepeatPromptPresentation(path)) {
					if (field.repeat_mode !== "user_controlled") return;
					const first =
						this.instance.getRepeatCount(path) === 0 &&
						field.addFirstLabel !== undefined;
					if (slot !== (first ? "addFirstLabel" : "addLabel")) return;
				}
			} else if (
				(phase === "caption" || phase === "invitation") &&
				slot !== "label" &&
				slot !== "extended_text"
			)
				return;
			return fieldProseTemplate(field, slot);
		};
	}

	/** Expand a template/generic path to every live concrete instance
	 *  path. Every incremental operation below routes through this so a
	 *  doc mutation touching a repeat child lands on ALL instances, not
	 *  just the `[0]` template the uuid maps know about. */
	materializePaths(path: string): string[] {
		return this.dag.materializePath(path, this.repeatCounts);
	}

	// ── Incremental operations ───────────────────────────────────────

	/**
	 * Add a single field's runtime state to the engine without rebuilding
	 * existing state — at every live instance when the field sits inside
	 * a repeat.
	 *
	 * Initializes the DataInstance paths, creates the field's FieldStates,
	 * and evaluates its expressions. Existing fields are untouched — their
	 * state objects keep the same reference in the store.
	 *
	 * The DAG must be rebuilt externally (via rebuildDag) BEFORE calling this
	 * so the new field's dependency edges — and, for a field inside a
	 * repeat, the repeat expansion points — are present.
	 */
	addFieldState(path: string, field: Field): void {
		// Containers are structural — no value, no `default_value`, no
		// `required` expression. They only carry `relevant`, which the
		// `evaluatePathsInto` call below resolves into the visibility
		// flag. Skipping the DataInstance value write keeps the value Map
		// pristine: only leaf fields own value paths. A repeat container
		// does register its instance count so its children materialize.
		if (isContainer(field)) {
			const updates: EngineStoreState = {};
			for (const concrete of this.materializePaths(path)) {
				if (field.kind === "repeat") {
					this.instance.ensureRepeat(concrete);
					updates[concrete] = {
						...this.initialContainerState(concrete, "repeat"),
						repeatCount: this.instance.getRepeatCount(concrete),
					};
				} else {
					updates[concrete] = this.initialContainerState(concrete, "group");
				}
			}
			this.store.setState(updates);
			this.evaluatePathsInto(Object.keys(updates));
			return;
		}

		const concretes = this.materializePaths(path);

		/* Seed DataInstance values + runtime states */
		const isRequired = this.requiredAlways(field);
		const states: EngineStoreState = {};
		for (const concrete of concretes) {
			if (!this.instance.has(concrete)) {
				this.instance.set(concrete, "");
			}
			states[concrete] = {
				path: concrete,
				value: this.instance.get(concrete) ?? "",
				visible: true,
				...this.projectRequired(field, isRequired),
				valid: true,
				touched: false,
			};
		}
		this.store.setState(states);

		/* Apply default value per instance if present */
		const defaults: EngineStoreState = {};
		for (const concrete of concretes) {
			const value = this.computeDefault(field, concrete);
			if (value !== undefined) {
				this.instance.set(concrete, value);
				const state = this.store.getState()[concrete];
				if (state) defaults[concrete] = { ...state, value };
			}
		}
		if (Object.keys(defaults).length > 0) {
			this.store.setState(defaults);
		}

		/* Evaluate expressions (calculate, relevant, required, validation) */
		this.evaluatePathsInto(concretes);
	}

	/**
	 * Build the initial `FieldState` for a structural container. Groups
	 * and repeats carry no value of their own — the shell exists so
	 * visibility and (for repeats) instance count have a reactive home
	 * subscribers can read via `useEngineState`. Repeats seed
	 * `repeatCount: 1` because instance `[0]` is materialised at form
	 * load; `addRepeat` / `removeRepeat` are the only mutators after that.
	 *
	 * Both the bulk initializer (`initStatesInto`) and the incremental
	 * path (`addFieldState`) build container states through here so the
	 * shape stays in lockstep when slots change.
	 */
	private initialContainerState(
		path: string,
		kind: ContainerField["kind"],
	): FieldState {
		const base: FieldState = {
			path,
			value: "",
			visible: true,
			required: false,
			valid: true,
			touched: false,
		};
		return kind === "repeat" ? { ...base, repeatCount: 1 } : base;
	}

	/**
	 * Remove fields' runtime state from the engine without rebuilding
	 * existing state — at every live instance when a field sits inside a
	 * repeat.
	 *
	 * Clears each field's runtime states from the store AND drops its
	 * `DataInstance` values, so the path-keyed engine store and the value map
	 * stay consistent — a field re-added at the same path later seeds empty
	 * (`addFieldState` only writes `""` when `!instance.has(path)`) rather than
	 * resurrecting the removed answer. All paths materialize BEFORE anything
	 * is deleted: removing a repeat container drops its instance count, which
	 * would blind its children's materialization. The DAG should be rebuilt
	 * externally (via rebuildDag) AFTER removal so dependents can re-evaluate
	 * against the missing reference.
	 */
	removeFieldStates(paths: readonly string[]): void {
		const concretes = new Set<string>();
		for (const path of paths) {
			for (const pending of this.pendingSectionRepeats.keys())
				if (pending === path || pending.startsWith(`${path}/`))
					this.pendingSectionRepeats.delete(pending);
			for (const concrete of this.materializePaths(path)) {
				concretes.add(concrete);
			}
		}
		const updates: EngineStoreState = {};
		for (const concrete of concretes) {
			this.instance.delete(concrete);
			updates[concrete] = DEFAULT_ENGINE_STATE;
		}
		if (Object.keys(updates).length > 0) {
			this.store.setState(updates);
		}
	}

	/**
	 * Drop a path's `DataInstance` values AND reset its runtime states to the
	 * frozen default — at every live instance. Used when a field is retyped
	 * (`onKindChanged`): the old value is stale under the new kind, so it's
	 * cleared before `addFieldState` re-seeds the field, which only writes
	 * `""` when `!instance.has(path)`.
	 */
	deleteValue(path: string): void {
		this.pendingSectionRepeats.delete(path);
		const updates: EngineStoreState = {};
		for (const concrete of this.materializePaths(path)) {
			this.instance.delete(concrete);
			if (this.store.getState()[concrete]) {
				updates[concrete] = DEFAULT_ENGINE_STATE;
			}
		}
		if (Object.keys(updates).length > 0) {
			this.store.setState(updates);
		}
	}

	/**
	 * Move fields' DataInstance values and runtime states from old template
	 * paths to new ones — every live instance, in one batch. Used after ID
	 * renames and group⇄repeat conversions, where the XForm paths change.
	 *
	 * MUST run before `rebuildDag`: the old paths materialize against the
	 * pre-change topology and counts. All pairs materialize before anything
	 * moves — renaming a repeat container relocates its instance count, which
	 * would blind its descendants' materialization mid-batch. An instance the
	 * new shape has no home for (repeat→group keeps only instance 0) drops
	 * its value and unplugs its state.
	 */
	renamePaths(
		pairs: ReadonlyArray<{
			oldPath: string;
			newPath: string;
			oldSegmentKeys?: readonly string[];
			newSegmentKeys?: readonly string[];
		}>,
	): void {
		const moves: Array<{ from: string; to: string | null }> = [];
		for (const { oldPath, newPath, oldSegmentKeys, newSegmentKeys } of pairs) {
			const identity =
				oldSegmentKeys !== undefined && newSegmentKeys !== undefined
					? { oldSegmentKeys, newSegmentKeys }
					: undefined;
			for (const from of this.materializePaths(oldPath)) {
				moves.push({
					from,
					to: remapInstancePath(from, oldPath, newPath, identity),
				});
			}
		}

		const updates: EngineStoreState = {};
		const current = this.store.getState();
		const stateMoves = moves.map(({ from, to }) => ({
			from,
			to,
			state: current[from],
			instanceKeys: this.repeatInstanceKeys.get(from),
			pendingRepeat: this.pendingSectionRepeats.get(from),
		}));
		this.instance.renameMany(moves);
		for (const { from } of stateMoves) {
			if (current[from]) updates[from] = DEFAULT_ENGINE_STATE;
			this.repeatInstanceKeys.delete(from);
			this.pendingSectionRepeats.delete(from);
		}
		// Destinations land only after every source is retired. Besides making
		// DataInstance atomic, this keeps the reactive store and repeat-row
		// identity map correct for swaps and rename chains in the same batch.
		for (const { to, state, instanceKeys, pendingRepeat } of stateMoves) {
			if (to === null) continue;
			if (state) updates[to] = { ...state, path: to };
			if (pendingRepeat) this.pendingSectionRepeats.set(to, pendingRepeat);
			if (instanceKeys !== undefined) {
				this.repeatInstanceKeys.set(to, instanceKeys);
			}
		}
		if (Object.keys(updates).length > 0) {
			this.store.setState(updates);
		}
	}

	/**
	 * Seed only the concrete paths that a topology move newly exposes.
	 *
	 * A group moved into an already-expanded repeat has one preserved answer
	 * for instance 0 and brand-new empty/default slots for the other live
	 * instances. `renamePaths` deliberately moves only states that existed in
	 * the old topology; this fills those new holes without resetting moved
	 * values, touched flags, or validation state.
	 *
	 * Call after `rebuildDag`, so materialization follows the new topology.
	 */
	ensureFieldStates(path: string, field: Field): void {
		const current = this.store.getState();
		const updates: EngineStoreState = {};
		const createdPaths: string[] = [];
		const isStructural = isContainer(field);
		const isRequired = !isStructural && this.requiredAlways(field);

		for (const concrete of this.materializePaths(path)) {
			const existing = current[concrete];
			if (existing !== undefined && existing !== DEFAULT_ENGINE_STATE) continue;

			if (field.kind === "repeat") {
				this.instance.ensureRepeat(concrete);
				updates[concrete] = {
					...this.initialContainerState(concrete, "repeat"),
					repeatCount: this.instance.getRepeatCount(concrete),
				};
			} else if (field.kind === "group") {
				updates[concrete] = this.initialContainerState(concrete, "group");
			} else {
				let value = this.instance.get(concrete);
				if (value === undefined) {
					value = this.computeDefault(field, concrete) ?? "";
					this.instance.set(concrete, value);
				}
				updates[concrete] = {
					path: concrete,
					value,
					visible: true,
					...this.projectRequired(field, isRequired),
					valid: true,
					touched: false,
				};
			}
			createdPaths.push(concrete);
		}

		if (createdPaths.length === 0) return;
		this.store.setState(updates);
		this.evaluatePathsInto(createdPaths);
	}

	/**
	 * Re-evaluate a field's default_value expression and cascade — at every
	 * live instance. Used when a field's default_value changes in the
	 * blueprint. A touched field keeps the user's answer in BOTH the store
	 * and the DataInstance — writing the instance while skipping the store
	 * made the screen and the submission disagree.
	 */
	reevaluateDefault(path: string, field: Field): void {
		const concretes = this.materializePaths(path);
		const updates: EngineStoreState = {};
		for (const concrete of concretes) {
			const current = this.store.getState()[concrete];
			if (current?.touched || current?.edited) continue;
			const value = this.computeDefault(field, concrete);
			if (value !== undefined) {
				this.instance.set(concrete, value);
				if (current) updates[concrete] = { ...current, value };
			}
		}
		if (Object.keys(updates).length > 0) {
			this.store.setState(updates);
		}

		/* Cascade — the value changes may affect dependent fields */
		this.evaluateWork(this.dag.getAffectedWork(concretes, this.repeatCounts));
		this.rederiveInsertRefusals();
	}

	/** Worker-backed counterpart of `reevaluateDefault`. Live authoring still
	 * applies a changed or newly introduced default to every untouched concrete
	 * slot; evaluating it on the main thread would bypass the mandatory worker
	 * for regex, crypto, sleep, and every other admitted expensive function. The
	 * controller follows this with one full worker settle in the same revision,
	 * so dependent calculations and validation observe all applied defaults.
	 * A refused insert is then probed again (`rederiveInsertRefusalsAsync`),
	 * and `beforeProbe` runs before that probe touches the entry. */
	async reevaluateDefaultAsync(
		path: string,
		field: Field,
		evaluateAsync: FormEngineAsyncEvaluator,
		beforeProbe?: () => void,
	): Promise<void> {
		const updates: EngineStoreState = {};
		for (const concrete of this.materializePaths(path)) {
			const current = this.store.getState()[concrete];
			if (current?.touched || current?.edited) continue;
			const value = await this.computeDefaultAsync(
				field,
				concrete,
				evaluateAsync,
			);
			if (value === undefined) continue;
			this.instance.set(concrete, value);
			if (current !== undefined) updates[concrete] = { ...current, value };
		}
		if (Object.keys(updates).length > 0) this.store.setState(updates);
		await this.rederiveInsertRefusalsAsync(evaluateAsync, beforeProbe);
	}

	/**
	 * Update case data context and re-evaluate affected fields.
	 * Used when form type or module case type changes. Only re-evaluates
	 * fields whose case data values changed — not the entire form.
	 */
	refreshCaseContext(
		input: FormEngineInput,
		caseData: CaseDataByType,
		_moduleCaseType?: string,
	): void {
		this.rootName = formRootName(input.form);
		this.formRootAttributes = xformDataRootRuntimeAttributes(
			input.wireName ?? input.form.name,
		);
		this.instance.setRoot(this.rootName, this.formRootAttributes);
		({
			submitted: this.tree,
			controls: this.controls,
			contains: this.containsControl,
		} = formFieldTrees(
			input.formUuid,
			input.fields,
			input.fieldOrder,
			this.rootPath,
		));
		this.printDoc = printableDocOf(input);
		this.inputFormUuid = input.formUuid;
		this.expressions = this.expressionRuntime();
		this.caseWriteDoc = caseWriteDocOf(input);
		this.instance.refreshTemplate(
			this.tree,
			this.bindTypeOf,
			this.expressions.repeatCountCarriers,
		);
		this.repeatCountName = repeatCountNameOf(input.repeatCountNames);
		this.formType = input.form.type;
		this.requiresSelectedRecord =
			input.requiresSelectedRecord ??
			(this.formType === "followup" || this.formType === "close");
		this.caseSelectionCardinality = input.caseSelectionCardinality ?? "single";
		this.caseData = caseData;
		// Selected-case reads are compiled from this captured context. A
		// preload is a starting value, which runs once when the entry opens,
		// so the new context reaches the calculations and conditions that read
		// it and leaves the answers as they are.
		this.dag.build(this.tree, this.expressions, this.rootPath);
		this.evaluatePathsInto(this.getAllPaths());
		this.adoptCaseQuestionRules(input);
	}

	/**
	 * Update the engine's form schema in-place. Keeps the engine REFERENCE
	 * stable so context consumers don't cascade. Called from a Zustand
	 * subscription (outside React render).
	 */
	updateSchema(
		input: FormEngineInput,
		_moduleCaseType?: string,
		caseData?: CaseDataByType,
	): void {
		const snapshot = this.getValueSnapshot();
		const manualRows = new Map<
			string,
			{ uuid: Uuid; count: number; keys: readonly string[] }
		>();
		for (const [path, count] of this.getRepeatCountSnapshot()) {
			const field = this.findField(path);
			if (field?.kind === "repeat" && field.repeat_mode === "user_controlled") {
				manualRows.set(path, {
					uuid: field.uuid,
					count,
					keys: [...(this.repeatInstanceKeys.get(path) ?? [])],
				});
			}
		}

		this.caseSelectionCardinality = input.caseSelectionCardinality ?? "single";
		this.formType = input.form.type;
		this.requiresSelectedRecord =
			input.requiresSelectedRecord ??
			(this.formType === "followup" || this.formType === "close");
		this.rootName = formRootName(input.form);
		this.formRootAttributes = xformDataRootRuntimeAttributes(
			input.wireName ?? input.form.name,
		);
		this.caseData = caseData ?? new Map();
		({
			submitted: this.tree,
			controls: this.controls,
			contains: this.containsControl,
		} = formFieldTrees(
			input.formUuid,
			input.fields,
			input.fieldOrder,
			this.rootPath,
		));
		this.printDoc = printableDocOf(input);
		this.inputFormUuid = input.formUuid;
		this.expressions = this.expressionRuntime();
		this.caseWriteDoc = caseWriteDocOf(input);
		this.scalarTextGuards = input.caseScalarTextGuards ?? {};
		this.caseCreateNames = input.caseCreateNames ?? new Set();
		this.repeatCountName = repeatCountNameOf(input.repeatCountNames);

		this.instance = new DataInstance(this.formRootAttributes, this.rootName);
		this.instance.initFromFields(
			this.tree,
			this.rootPath,
			this.bindTypeOf,
			this.expressions.repeatCountCarriers,
		);
		this.seedFormMetadata();

		this.dag = this.buildTriggerDag();
		this.initializeModel(this.tree);

		/* Capture old store state BEFORE rebuilding. After rebuild + evaluate +
		 * restore, we diff old vs new and only write paths that actually changed.
		 * This preserves old object references for unchanged paths — Zustand
		 * selectors see the same reference via Object.is and skip re-rendering. */
		const oldStates = this.store.getState();

		/* Rebuild into a local record (doesn't touch the store yet) */
		const newStates: EngineStoreState = {};
		this.initStatesInto(newStates, this.tree);

		/* Temporarily write to store so evaluateAllInto can read current state
		 * via getState(). Use replace mode — we'll fix references below. */
		this.store.setState(newStates, true);
		this.evaluateAllInto();

		// A wording or worker-property edit preserves the rows the worker added.
		// A repeat with a new identity or a calculated membership follows its new rule.
		const held = new Map<string, number>();
		for (const [path, previous] of manualRows) {
			const field = this.findField(path);
			if (
				field?.kind === "repeat" &&
				field.repeat_mode === "user_controlled" &&
				field.uuid === previous.uuid
			) {
				held.set(path, previous.count);
			}
		}
		this.restoreRepeatCountSnapshot(held);
		for (const path of held.keys()) {
			const previous = manualRows.get(path);
			if (previous)
				this.repeatInstanceKeys.set(
					path,
					previous.keys.slice(0, this.getRepeatCount(path)),
				);
		}

		/* Restore user-touched values from the pre-rebuild snapshot */
		this.restoreValues(snapshot);

		/* Diff: compare rebuilt state against what was in the store before.
		 * For unchanged paths, restore the OLD reference so Object.is returns
		 * true in Zustand selectors → subscribers skip re-rendering. */
		const rebuiltStates = this.store.getState();
		const finalStates: EngineStoreState = {};
		for (const [path, rebuiltState] of Object.entries(rebuiltStates)) {
			const oldState = oldStates[path];
			if (oldState?.webChoiceRefused && this.webCaseChoiceField(path)) {
				finalStates[path] = this.refusedWebChoice(rebuiltState);
				continue;
			}
			/* Keep old reference if every field is identical */
			finalStates[path] =
				oldState && fieldStatesEqual(oldState, rebuiltState)
					? oldState
					: rebuiltState;
		}
		this.store.setState(finalStates, true);
	}

	/** Full reset — reinitialize all values, defaults, and expressions. */
	reset(): void {
		this.repeatInstanceKeys.clear();
		this.androidAppInputs.clear();
		this.resetCaseBlanks();
		this.startedAt = new Date().toISOString();
		this.submissionInstanceId = uuidv4();
		this.instance = new DataInstance(this.formRootAttributes, this.rootName);
		this.instance.initFromFields(
			this.tree,
			this.rootPath,
			this.bindTypeOf,
			this.expressions.repeatCountCarriers,
		);
		this.seedFormMetadata();

		this.initializeModel(this.tree);

		const states: EngineStoreState = {};
		this.initStatesInto(states, this.tree);
		this.store.setState(states, true);
		this.commitInitialization();
		this.settleLiveRepeats();
		this.enterFirstScreen();
	}

	/** Clear touched state and validation errors (for mode switches). */
	resetValidation(): void {
		const updates: EngineStoreState = {};
		for (const [path, state] of Object.entries(this.store.getState())) {
			if (state === DEFAULT_ENGINE_STATE || state.webChoiceRefused) continue;
			if (state.touched || !state.valid || state.errorMessage) {
				updates[path] = {
					...state,
					touched: false,
					valid: true,
					errorMessage: undefined,
				};
			}
		}
		if (Object.keys(updates).length > 0) {
			this.store.setState(updates);
		}
	}

	/** Snapshot values and touched state for persisting across engine rebuilds.
	 * Schema changes retain edited answers, including in-focus empty answers. Presentation-only
	 * rebuilds can request every value because their value schema is identical,
	 * including an in-focus edit that has not blurred yet. */
	getValueSnapshot(options?: { includeAllValues?: boolean }): {
		values: Map<string, string>;
		touched: Set<string>;
		edited: Set<string>;
		captureFiles: Map<string, string>;
		held: Map<string, string>;
	} {
		const values = new Map<string, string>();
		const touched = new Set<string>();
		const edited = new Set<string>();
		const captureFiles = new Map<string, string>();
		const held = new Map<string, string>();
		for (const [path, state] of Object.entries(this.store.getState())) {
			if (state === DEFAULT_ENGINE_STATE) continue;
			if (
				options?.includeAllValues ||
				state.value ||
				state.touched ||
				state.edited
			) {
				values.set(path, state.value);
				/* A number keypad's refused answer is shown and not stored: the
				 * instance keeps the earlier answer, which the rebuild keeps too. */
				if (state.keypadRefused === true)
					held.set(path, this.instance.get(path) ?? "");
			}
			if (state.touched) touched.add(path);
			if (state.edited) edited.add(path);
			if (state.captureFileName !== undefined)
				captureFiles.set(path, state.captureFileName);
		}
		return { values, touched, edited, captureFiles, held };
	}

	/** Restore values from a snapshot and re-evaluate expressions. */
	restoreValues(
		snapshot: {
			values: Map<string, string>;
			touched: Set<string>;
			edited?: ReadonlySet<string>;
			captureFiles?: ReadonlyMap<string, string>;
			/** The instance's answer where the shown value is one the
			 *  platform's number keypad refused. */
			held?: ReadonlyMap<string, string>;
		},
		options?: { restoreAllValues?: boolean },
	): void {
		const updates: EngineStoreState = {};
		const currentState = this.store.getState();

		/* Schema changes restore edited and blurred answers so new defaults win
		 * only for fields the user has left alone. A
		 * presentation-only rebuild restores all values because no value-bearing
		 * schema changed and an active input may not have blurred yet. */
		const restoredPaths = options?.restoreAllValues
			? snapshot.values.keys()
			: new Set([...snapshot.touched, ...(snapshot.edited ?? [])]);
		for (const path of restoredPaths) {
			const value = snapshot.values.get(path);
			const current = currentState[path];
			if (value !== undefined && current) {
				/* A refused answer stays refused while this engine's keypad
				 * would refuse it too; the instance keeps the earlier answer. */
				const held = snapshot.held?.get(path);
				const refused =
					held !== undefined && !this.keypadAnswer(path, value).stores;
				this.instance.set(path, refused ? held : value);
				const attached = snapshot.captureFiles?.get(path);
				if (attached !== undefined) this.setCaptureName(path, attached);
				updates[path] = withKeypadRefused(
					{
						...current,
						value,
						edited: snapshot.edited?.has(path),
						captureFileName: snapshot.captureFiles?.get(path),
					},
					refused,
				);
			}
		}

		/* Write restored values, then re-evaluate all expressions */
		if (Object.keys(updates).length > 0) {
			this.store.setState(updates);
		}

		/* Re-evaluate all expressions with restored values */
		this.evaluateAllInto();

		/* Restore touched state and validate */
		const touchUpdates: EngineStoreState = {};
		for (const path of snapshot.touched) {
			const current = this.store.getState()[path];
			if (current && !current.touched) {
				const touched = { ...current, touched: true };
				touchUpdates[path] = touched;
				this.validateAndCollect(path, touched, touchUpdates);
			}
		}
		if (Object.keys(touchUpdates).length > 0) {
			this.store.setState(touchUpdates);
		}
	}

	// ── Private: expression evaluation ───────────────────────────────

	/** The row a work path names when it is a row of a query repeat, whose
	 * condition the cascade narrowed to that row (`TriggerDag.narrowed`). */
	private queryConditionRow(
		path: string,
	): { repeatPath: string; index: number } | undefined {
		if (!path.endsWith("]")) return undefined;
		const open = path.lastIndexOf("[");
		const repeatPath = path.slice(0, open);
		if (!this.isQueryRepeatPath(repeatPath)) return undefined;
		return { repeatPath, index: Number(path.slice(open + 1, -1)) };
	}

	/** Write one row's condition into its query repeat's `rowConditions`. */
	private writeRowCondition(
		row: { repeatPath: string; index: number },
		relevant: boolean,
		updates: EngineStoreState,
	): void {
		const current =
			updates[row.repeatPath] ?? this.store.getState()[row.repeatPath];
		if (current === undefined) return;
		const rowConditions = Array.from(
			{ length: this.instance.getRepeatCount(row.repeatPath) },
			(_, index) =>
				index === row.index
					? relevant
					: (current.rowConditions?.[index] ?? true),
		);
		if (booleanListsEqual(rowConditions, current.rowConditions)) return;
		updates[row.repeatPath] = { ...current, rowConditions };
	}

	private async evaluateAndCollectAsync(
		path: string,
		updates: EngineStoreState,
		evaluateAsync: FormEngineAsyncEvaluator,
		constraints: Set<string>,
		phase: EvaluationPhase,
		sharedResult?: XPathValue,
	): Promise<void> {
		const row = this.queryConditionRow(path);
		if (row !== undefined) {
			if (phase !== "relevant") return;
			const source = this.dag
				.getExpressions(row.repeatPath)
				.find(({ type }) => type === "relevant")?.expr;
			if (source === undefined) return;
			this.writeRowCondition(
				row,
				toBoolean(await evaluateAsync(source, path)),
				updates,
			);
			return;
		}
		const current = updates[path] ?? this.store.getState()[path];
		if (!current) {
			for (const { type, expr } of this.generatedRules(path)) {
				if (type !== phase) continue;
				const initialized =
					type === "calculate" ? this.generatedRepeatCaseId(path) : undefined;
				const result = initialized ?? (await evaluateAsync(expr, path));
				if (type === "relevant")
					this.instance.setGeneratedRelevance(path, toBoolean(result));
				else this.storeGeneratedCalculation(path, result);
			}
			return;
		}
		const expressions = this.expressionsForEvaluation(path, current).filter(
			({ type }) => inPhase(type, phase),
		);
		if (expressions.length === 0) return;

		let changed = false;
		let visible = current.visible;
		let required = current.authoredRequired ?? current.required;
		let value = current.value;
		let resolvedLabel = current.resolvedLabel;
		let resolvedHint = current.resolvedHint;
		let resolvedHelp = current.resolvedHelp;
		let resolvedLabelTexts = current.resolvedLabelTexts;
		let resolvedAddFirstLabel = current.resolvedAddFirstLabel;
		let resolvedAddLabel = current.resolvedAddLabel;
		let resolvedOptionLabels = current.resolvedOptionLabels;
		let choices = current.choices;
		let rowConditions = current.rowConditions;

		for (const { type, expr } of expressions) {
			switch (type) {
				case "calculate": {
					const field = this.findField(path);
					if (field === undefined) break;
					const next = this.storeCalculatedValue(
						field,
						path,
						sharedResult ?? (await evaluateAsync(expr, path)),
					);
					if (next !== value) {
						value = next;
						changed = true;
					}
					break;
				}
				case "relevant": {
					if (this.isQueryRepeatPath(path)) {
						// A query repeat's condition belongs to each of its rows.
						const next: boolean[] = [];
						for (
							let index = 0;
							index < this.instance.getRepeatCount(path);
							index++
						)
							next.push(
								toBoolean(await evaluateAsync(expr, `${path}[${index}]`)),
							);
						if (!booleanListsEqual(next, rowConditions)) {
							rowConditions = next;
							changed = true;
						}
						break;
					}
					const next = toBoolean(
						sharedResult ?? (await evaluateAsync(expr, path)),
					);
					if (next !== visible) {
						visible = next;
						changed = true;
					}
					break;
				}
				case "required": {
					const next = toBoolean(
						sharedResult ?? (await evaluateAsync(expr, path)),
					);
					if (next !== required) {
						required = next;
						changed = true;
					}
					break;
				}
				case "validation":
					constraints.add(path);
					break;
				case "output": {
					const field = this.findField(path);
					if (field === undefined) break;
					const template = this.displayedProse(field, path, phase);
					const resolve = (slot: ProseSlotRef) => async (part: ProseAtomPart) =>
						xpathToString(
							await evaluateAsync(this.expressions.prose(part, slot), path),
						);
					const nextLabel = await resolveLabelAsync(
						template("label"),
						resolve(fieldProseSlot(field, "label")),
					);
					const textForm = this.printDoc.forms[this.inputFormUuid] ?? {};
					const hintSlot = workerFieldProseSlot(
						field,
						"hint",
						textForm,
						this.device.platform,
					);
					const helpSlot = workerFieldProseSlot(
						field,
						"help",
						textForm,
						this.device.platform,
					);
					const nextHint = await resolveLabelAsync(
						template(hintSlot),
						resolve(fieldProseSlot(field, hintSlot)),
					);
					const nextHelp = await resolveLabelAsync(
						template(helpSlot),
						resolve(fieldProseSlot(field, helpSlot)),
					);
					const labelTexts = new Map<LabelTextSlot, string>();
					for (const slot of LABEL_TEXT_SLOTS) {
						const text = await resolveLabelAsync(
							template(slot),
							resolve(fieldProseSlot(field, slot)),
						);
						if (text !== undefined) labelTexts.set(slot, text);
					}
					const nextLabelTexts = resolvedLabelTextsOf((slot) =>
						labelTexts.get(slot),
					);
					const nextAddFirst =
						field.kind === "repeat"
							? await resolveLabelAsync(
									template("addFirstLabel"),
									resolve(fieldProseSlot(field, "addFirstLabel")),
								)
							: undefined;
					const nextAdd =
						field.kind === "repeat"
							? await resolveLabelAsync(
									template("addLabel"),
									resolve(fieldProseSlot(field, "addLabel")),
								)
							: undefined;
					let nextOptions: Record<string, string> | undefined;
					if (
						(field.kind === "single_select" || field.kind === "multi_select") &&
						field.optionsSource.kind === "inline"
					) {
						const entries: Array<readonly [string, string]> = [];
						for (const option of field.optionsSource.options) {
							const { template, slot } = workerChoiceProse(
								field,
								option,
								textForm,
								this.device.platform,
							);
							const label = await resolveLabelAsync(
								template,
								resolve(optionProseSlot(field, option.uuid, slot)),
							);
							if (label !== undefined) entries.push([option.uuid, label]);
						}
						if (entries.length > 0) nextOptions = Object.fromEntries(entries);
					}
					if (
						nextLabel !== resolvedLabel ||
						nextHint !== resolvedHint ||
						nextHelp !== resolvedHelp ||
						!stringRecordsEqual(nextLabelTexts, resolvedLabelTexts) ||
						nextAddFirst !== resolvedAddFirstLabel ||
						nextAdd !== resolvedAddLabel ||
						!stringRecordsEqual(nextOptions, resolvedOptionLabels)
					) {
						resolvedLabel = nextLabel;
						resolvedHint = nextHint;
						resolvedHelp = nextHelp;
						resolvedLabelTexts = nextLabelTexts;
						resolvedAddFirstLabel = nextAddFirst;
						resolvedAddLabel = nextAdd;
						resolvedOptionLabels = nextOptions;
						changed = true;
					}
					break;
				}
				case "choices": {
					const field = this.findField(path);
					if (
						field === undefined ||
						(field.kind !== "single_select" && field.kind !== "multi_select") ||
						field.optionsSource.kind === "inline"
					) {
						break;
					}
					const next =
						phase === "compared"
							? choices
							: field.optionsSource.kind === "query"
								? await this.computeQueriedChoicesAsync(
										field.optionsSource,
										field.uuid,
										path,
										updates,
										evaluateAsync,
									)
								: field.optionsSource.kind === "lookup"
									? this.computeLookupChoices(
											field.optionsSource,
											this.createEvalContext(path, updates),
										)
									: await this.computeCaseChoicesAsync(
											field.optionsSource,
											path,
											evaluateAsync,
										);
					if (next === undefined) break;
					if (!lookupChoicesEqual(next, choices)) {
						choices = next;
						changed = true;
					}
					if (phase === "compare-choices") break;
					const retained = retainSelection(field.kind, value, next);
					if (retained !== value) {
						this.instance.set(path, retained);
						value = retained;
						changed = true;
					}
					break;
				}
			}
			if (changed) {
				updates[path] = {
					...current,
					visible,
					...this.projectRequired(
						current.authoredRequired === undefined
							? undefined
							: this.findField(path),
						required,
					),
					value,
					resolvedLabel,
					resolvedHint,
					resolvedHelp,
					resolvedLabelTexts,
					resolvedAddFirstLabel,
					resolvedAddLabel,
					resolvedOptionLabels,
					choices,
					rowConditions,
				};
			}
		}

		if (changed) {
			updates[path] = {
				...current,
				visible,
				...this.projectRequired(
					current.authoredRequired === undefined
						? undefined
						: this.findField(path),
					required,
				),
				value,
				resolvedLabel,
				resolvedHint,
				resolvedHelp,
				resolvedLabelTexts,
				resolvedAddFirstLabel,
				resolvedAddLabel,
				resolvedOptionLabels,
				choices,
				rowConditions,
			};
		}
	}

	private async evaluateWorkAsync(
		work: EvaluationWork,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		const updates: EngineStoreState = {};
		const evaluateWithUpdates = ((
			source: string,
			path: string,
			resultMode: FormEngineAsyncResultMode = "scalar",
		) =>
			evaluateAsync(
				source,
				path,
				resultMode as "nodeset-values-or-scalar",
				updates,
			)) as FormEngineAsyncEvaluator;
		const constraints = new Set<string>();
		for (const [path, phase, shared] of this.evaluationOrder(work, updates)) {
			if (phase === "android-app" || typeof phase === "object") {
				await this.readAndroidTextAsync(path, phase, evaluateWithUpdates);
				continue;
			}
			const result = shared && (await evaluateWithUpdates(shared.source, path));
			for (const target of shared?.targets ?? [path])
				await this.evaluateAndCollectAsync(
					target,
					updates,
					evaluateWithUpdates,
					constraints,
					phase,
					result,
				);
		}
		for (const path of constraints) {
			const state = updates[path] ?? this.store.getState()[path];
			if (this.checkedWebAnswer(work, state)) continue;
			await this.evaluateValidationAndCollectAsync(
				path,
				state,
				updates,
				evaluateWithUpdates,
			);
		}
		if (Object.keys(updates).length > 0) this.store.setState(updates);
	}

	/** Evaluate an expression for a path and add it to `updates` only if the
	 *  result differs from the current store state. This is the mechanism that
	 *  makes Zustand's selector-based subscriptions surgical: unchanged paths
	 *  keep their old reference, so their subscribers skip re-rendering. */
	private evaluateAndCollect(
		path: string,
		updates: EngineStoreState,
		constraints: Set<string>,
		phase: EvaluationPhase,
		sharedResult?: XPathValue,
	): void {
		if (this.asyncRuntime) return;
		const row = this.queryConditionRow(path);
		if (row !== undefined) {
			if (phase !== "relevant") return;
			const source = this.dag
				.getExpressions(row.repeatPath)
				.find(({ type }) => type === "relevant")?.expr;
			if (source === undefined) return;
			this.writeRowCondition(
				row,
				toBoolean(evaluate(source, this.createEvalContext(path, updates))),
				updates,
			);
			return;
		}
		const current = updates[path] ?? this.store.getState()[path];
		if (!current) {
			for (const { type, expr } of this.generatedRules(path)) {
				if (type !== phase) continue;
				const initialized =
					type === "calculate" ? this.generatedRepeatCaseId(path) : undefined;
				const result =
					initialized ?? evaluate(expr, this.createEvalContext(path, updates));
				if (type === "relevant")
					this.instance.setGeneratedRelevance(path, toBoolean(result));
				else this.storeGeneratedCalculation(path, result);
			}
			return;
		}

		const expressions = this.expressionsForEvaluation(path, current).filter(
			({ type }) => inPhase(type, phase),
		);
		if (expressions.length === 0) return;

		const ctx = this.createEvalContext(path, updates);
		let changed = false;
		let visible = current.visible;
		let required = current.authoredRequired ?? current.required;
		let value = current.value;
		let resolvedLabel = current.resolvedLabel;
		let resolvedHint = current.resolvedHint;
		let resolvedHelp = current.resolvedHelp;
		let resolvedLabelTexts = current.resolvedLabelTexts;
		let resolvedAddFirstLabel = current.resolvedAddFirstLabel;
		let resolvedAddLabel = current.resolvedAddLabel;
		let resolvedOptionLabels = current.resolvedOptionLabels;
		let choices = current.choices;
		let rowConditions = current.rowConditions;

		for (const { type, expr } of expressions) {
			switch (type) {
				case "calculate": {
					const result = sharedResult ?? evaluate(expr, ctx);
					const field = this.findField(path);
					if (field === undefined) break;
					const v = this.storeCalculatedValue(field, path, result);
					if (v !== value) {
						value = v;
						changed = true;
					}
					break;
				}
				case "relevant": {
					if (this.isQueryRepeatPath(path)) {
						// A query repeat's condition belongs to each of its rows.
						const next = Array.from(
							{ length: this.instance.getRepeatCount(path) },
							(_, index) =>
								toBoolean(
									evaluate(
										expr,
										this.createEvalContext(`${path}[${index}]`, updates),
									),
								),
						);
						if (!booleanListsEqual(next, rowConditions)) {
							rowConditions = next;
							changed = true;
						}
						break;
					}
					const v = toBoolean(sharedResult ?? evaluate(expr, ctx));
					if (v !== visible) {
						visible = v;
						changed = true;
					}
					break;
				}
				case "required": {
					const v = toBoolean(sharedResult ?? evaluate(expr, ctx));
					if (v !== required) {
						required = v;
						changed = true;
					}
					break;
				}
				case "validation": {
					constraints.add(path);
					break;
				}
				case "output": {
					const f = this.findField(path);
					if (f) {
						const template = this.displayedProse(f, path, phase);
						const resolve =
							(slot: ProseSlotRef) =>
							(part: ProseAtomPart): string =>
								xpathToString(
									evaluate(this.expressions.prose(part, slot), ctx),
								);
						const rl = resolveLabel(
							template("label"),
							resolve(fieldProseSlot(f, "label")),
						);
						const textForm = this.printDoc.forms[this.inputFormUuid] ?? {};
						const hintSlot = workerFieldProseSlot(
							f,
							"hint",
							textForm,
							this.device.platform,
						);
						const helpSlot = workerFieldProseSlot(
							f,
							"help",
							textForm,
							this.device.platform,
						);
						const rh = resolveLabel(
							template(hintSlot),
							resolve(fieldProseSlot(f, hintSlot)),
						);
						const rhelp = resolveLabel(
							template(helpSlot),
							resolve(fieldProseSlot(f, helpSlot)),
						);
						const rtexts = resolvedLabelTextsOf((slot) =>
							resolveLabel(template(slot), resolve(fieldProseSlot(f, slot))),
						);
						const rfirst =
							f.kind === "repeat"
								? resolveLabel(
										template("addFirstLabel"),
										resolve(fieldProseSlot(f, "addFirstLabel")),
									)
								: undefined;
						const radd =
							f.kind === "repeat"
								? resolveLabel(
										template("addLabel"),
										resolve(fieldProseSlot(f, "addLabel")),
									)
								: undefined;
						const roptions =
							(f.kind === "single_select" || f.kind === "multi_select") &&
							f.optionsSource.kind === "inline"
								? Object.fromEntries(
										f.optionsSource.options.flatMap((option) => {
											const { template, slot } = workerChoiceProse(
												f,
												option,
												textForm,
												this.device.platform,
											);
											const value = resolveLabel(
												template,
												resolve(optionProseSlot(f, option.uuid, slot)),
											);
											return value === undefined
												? []
												: [[option.uuid, value] as const];
										}),
									)
								: undefined;
						const normalizedOptions =
							roptions && Object.keys(roptions).length > 0
								? roptions
								: undefined;
						if (
							rl !== resolvedLabel ||
							rh !== resolvedHint ||
							rhelp !== resolvedHelp ||
							!stringRecordsEqual(rtexts, resolvedLabelTexts) ||
							rfirst !== resolvedAddFirstLabel ||
							radd !== resolvedAddLabel ||
							!stringRecordsEqual(normalizedOptions, resolvedOptionLabels)
						) {
							resolvedLabel = rl;
							resolvedHint = rh;
							resolvedHelp = rhelp;
							resolvedLabelTexts = rtexts;
							resolvedAddFirstLabel = rfirst;
							resolvedAddLabel = radd;
							resolvedOptionLabels = normalizedOptions;
							changed = true;
						}
					}
					break;
				}
				case "choices": {
					const f = this.findField(path);
					if (
						f !== undefined &&
						(f.kind === "single_select" || f.kind === "multi_select") &&
						f.optionsSource.kind !== "inline"
					) {
						const next =
							phase === "compared"
								? choices
								: f.optionsSource.kind === "query"
									? this.computeQueriedChoices(f.optionsSource, f.uuid, ctx)
									: f.optionsSource.kind === "lookup"
										? this.computeLookupChoices(f.optionsSource, ctx)
										: this.computeCaseChoices(f.optionsSource, ctx);
						/* `undefined` is the typed loading state: no snapshot captured
						 * yet (the cold-load race before the builder session's fetch
						 * settles). The renderer shows loading, and the controller's
						 * first-arrival rebuild recomputes; nothing is unselected on
						 * unknown — unknown is not empty. */
						if (next === undefined) break;
						if (!lookupChoicesEqual(next, choices)) {
							choices = next;
							changed = true;
						}
						if (phase === "compare-choices") break;
						/* Unselect-on-removal: a selected value no longer among the
						 * filtered choices is dropped (multi-select token-wise). The
						 * DAG cascade already covers downstream readers — the seed's
						 * BFS closure includes this field's own dependents, and topo
						 * order evaluates them after this write lands. */
						const retained = retainSelection(f.kind, value, next);
						if (retained !== value) {
							this.instance.set(path, retained);
							value = retained;
							changed = true;
						}
					}
					break;
				}
			}
			if (changed) {
				updates[path] = {
					...current,
					visible,
					...this.projectRequired(
						current.authoredRequired === undefined
							? undefined
							: this.findField(path),
						required,
					),
					value,
					resolvedLabel,
					resolvedHint,
					resolvedHelp,
					resolvedLabelTexts,
					resolvedAddFirstLabel,
					resolvedAddLabel,
					resolvedOptionLabels,
					choices,
					rowConditions,
				};
			}
		}

		if (changed) {
			updates[path] = {
				...current,
				visible,
				...this.projectRequired(
					current.authoredRequired === undefined
						? undefined
						: this.findField(path),
					required,
				),
				value,
				resolvedLabel,
				resolvedHint,
				resolvedHelp,
				resolvedLabelTexts,
				resolvedAddFirstLabel,
				resolvedAddLabel,
				resolvedOptionLabels,
				choices,
				rowConditions,
			};
		}
	}

	/** Evaluate all expressions and write results directly to the store.
	 *  Used during init and schema rebuild. */
	private evaluateAllInto(drawAndroidApps = false): void {
		const allPaths = this.dag.getAllPaths(this.repeatCounts);
		this.evaluateWork({
			values: allPaths,
			required: allPaths,
			drawAndroidApps,
		});
		this.settleLiveRepeats();
	}

	// ── Private: validation ──────────────────────────────────────────

	/** Android checks constraints on Next and Submit. Web Apps also checks
	 * each answer before committing it. Keep a rejected edit visible without
	 * letting its warning or advisory checks seed blanks for other reads.
	 * Swapping this map also resets the worker's copy on its next expression. */
	private isolateValidationReads(
		path: string,
		state: FieldState,
		mode: ValidationReadMode,
	): (() => void) | undefined {
		if (mode === "commit" || !state.value || !this.dag.presentsCases(path))
			return;
		const root = this.secondaryInstances.get("casedb")?.root();
		if (!root) return;
		const blanks = casePropertyBlanks(root);
		setCasePropertyBlanks(root, structuredClone(blanks));
		return () => setCasePropertyBlanks(root, blanks);
	}

	/** Blur and App Test inspection observe the latest answer verdict. The
	 * response tree may already have read other properties since that check.
	 * A new answer, a document edit or Submit still runs its own validation. */
	private hasWebAnswerVerdict(state: FieldState): boolean {
		return (
			this.rules.recalculation === "every-request" &&
			!!state.edited &&
			!!state.value &&
			this.dag.presentsCases(state.path)
		);
	}

	private async validateWhereAsync(
		include: (path: string) => boolean,
		evaluateAsync: FormEngineAsyncEvaluator,
		mode: "commit" | "observe" = "commit",
		submitting = false,
	): Promise<boolean> {
		if (mode === "commit") {
			for (const path of this.messagesToConfirm(include)) {
				await this.setValueAsync(path, "OK", evaluateAsync);
			}
		}
		let valid = true;
		const updates: EngineStoreState = {};
		const currentState = this.store.getState();
		const effectivelyVisible = this.workerRelevantPaths(currentState);
		for (const [path, state] of Object.entries(currentState)) {
			if (state === DEFAULT_ENGINE_STATE) continue;
			if (!include(path) || !effectivelyVisible.has(path)) continue;
			if (mode === "observe" && this.hasWebAnswerVerdict(state)) {
				if (!state.valid) valid = false;
				continue;
			}
			if (
				submitting &&
				this.webAnswerReadsChoices(path, state.value) &&
				(await this.webChoiceMovedAsync(path, state.value, evaluateAsync))
			) {
				updates[path] = this.refusedWebChoice(state);
				valid = false;
				continue;
			}
			if (submitting && this.acceptUnchangedOnSubmit(state, updates)) continue;
			const touched =
				mode === "observe" || state.touched
					? state
					: { ...state, touched: true };
			if (touched !== state) updates[path] = touched;
			await this.validateAndCollectAsync(
				path,
				updates[path] ?? touched,
				updates,
				evaluateAsync,
				mode,
			);
			if (!(updates[path] ?? touched).valid) valid = false;
		}
		if (Object.keys(updates).length > 0) this.store.setState(updates);
		return valid;
	}

	/** On a required blank, Core skips the constraint. FormEntryActivity
	 * still asks for getConstraintText before showConstraintWarning replaces
	 * it with the required message. For a calculated warning Core reads the
	 * bind's constraint message when no alert is present. */
	private requiredWarningField(
		path: string,
		mode: ValidationReadMode,
	): Field | undefined {
		if (mode !== "commit" || this.rules.recalculation !== "on-change") return;
		const field = this.findField(path);
		if (!field || !fieldProseTemplate(field, this.validationMessageSlot(field)))
			return;
		const validate = this.expressions.expression({
			entity: "field",
			uuid: field.uuid,
			slot: "validate",
		});
		if (
			bindCarriesConstraint(field.kind, validate, this.scalarTextGuardOf(field))
		)
			return field;
	}

	private async validateAndCollectAsync(
		path: string,
		state: FieldState,
		updates: EngineStoreState,
		evaluateAsync: FormEngineAsyncEvaluator,
		mode: "observe" | "commit" = "observe",
	): Promise<void> {
		if (state.required && !state.value) {
			const warning = this.requiredWarningField(path, mode);
			if (warning) await this.constraintTextAsync(warning, path, evaluateAsync);
			const requiredMessage = runtimeMessage(
				this.presentationLanguage,
				"required",
			);
			if (state.valid || state.errorMessage !== requiredMessage) {
				updates[path] = {
					...state,
					valid: false,
					errorMessage: requiredMessage,
				};
			}
			return;
		}
		await this.evaluateValidationAndCollectAsync(
			path,
			state,
			updates,
			evaluateAsync,
			mode,
		);
	}

	private async evaluateValidationAndCollectAsync(
		path: string,
		state: FieldState,
		updates: EngineStoreState,
		evaluateAsync: FormEngineAsyncEvaluator,
		mode: ValidationReadMode = "observe",
	): Promise<void> {
		let restore = this.isolateValidationReads(path, state, mode);
		try {
			await this.evaluateConstraintAsync(path, state, updates, evaluateAsync);
			if (mode === "answer" && (updates[path] ?? state).valid)
				restore = undefined;
		} finally {
			restore?.();
		}
	}

	private async evaluateConstraintAsync(
		path: string,
		state: FieldState,
		updates: EngineStoreState,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		const shapeError = this.answerShapeError(path, state);
		if (shapeError !== undefined) {
			if (state.valid || state.errorMessage !== shapeError) {
				updates[path] = { ...state, valid: false, errorMessage: shapeError };
			}
			return;
		}
		const validationExpr = this.dag
			.getExpressions(path)
			.find((expression) => expression.type === "validation");
		const field = this.findField(path);
		const guard = this.scalarTextGuardOf(field);
		if ((!validationExpr && guard === undefined) || !state.value) {
			if (!state.valid || state.errorMessage !== undefined) {
				updates[path] = { ...state, valid: true, errorMessage: undefined };
			}
			return;
		}
		const valid =
			(validationExpr === undefined ||
				toBoolean(await evaluateAsync(validationExpr.expr, path))) &&
			scalarTextGuardHolds(state.value, guard);
		const errorMessage = valid
			? undefined
			: ((field
					? await this.constraintTextAsync(field, path, evaluateAsync)
					: undefined) ?? runtimeMessage(this.presentationLanguage, "invalid"));
		if (valid !== state.valid || errorMessage !== state.errorMessage) {
			updates[path] = { ...state, valid, errorMessage };
		}
	}

	private constraintTextAsync(
		field: Field,
		path: string,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<string | undefined> {
		const slot = this.validationMessageSlot(field);
		const ref = fieldProseSlot(field, slot);
		return resolveConstraintMessageAsync(
			async () =>
				(await resolveLabelAsync(
					fieldProseTemplate(field, slot),
					async (part) =>
						xpathToString(
							await evaluateAsync(this.expressions.prose(part, ref), path),
						),
				)) ?? proseSource(field, slot, this.printDoc),
		);
	}

	private validateAndCollect(
		path: string,
		state: FieldState,
		updates: EngineStoreState,
		mode: ValidationReadMode = "observe",
	): void {
		if (state.required && !state.value) {
			const warning = this.requiredWarningField(path, mode);
			if (warning) this.constraintText(warning, this.createEvalContext(path));
			const requiredMessage = runtimeMessage(
				this.presentationLanguage,
				"required",
			);
			if (state.valid || state.errorMessage !== requiredMessage) {
				updates[path] = {
					...state,
					valid: false,
					errorMessage: requiredMessage,
				};
			}
			return;
		}
		this.evaluateValidationAndCollect(path, state, updates, mode);
	}

	private evaluateValidationAndCollect(
		path: string,
		state: FieldState,
		updates: EngineStoreState,
		mode: ValidationReadMode = "observe",
	): void {
		if (this.asyncRuntime) return;
		let restore = this.isolateValidationReads(path, state, mode);
		try {
			this.evaluateConstraint(path, state, updates);
			if (mode === "answer" && (updates[path] ?? state).valid)
				restore = undefined;
		} finally {
			restore?.();
		}
	}

	private evaluateConstraint(
		path: string,
		state: FieldState,
		updates: EngineStoreState,
	): void {
		const shapeError = this.answerShapeError(path, state);
		if (shapeError !== undefined) {
			if (state.valid || state.errorMessage !== shapeError) {
				updates[path] = { ...state, valid: false, errorMessage: shapeError };
			}
			return;
		}

		const expressions = this.dag.getExpressions(path);
		const validationExpr = expressions.find((e) => e.type === "validation");
		const field = this.findField(path);
		const guard = this.scalarTextGuardOf(field);
		if ((!validationExpr && guard === undefined) || !state.value) {
			if (!state.valid || state.errorMessage !== undefined) {
				updates[path] = { ...state, valid: true, errorMessage: undefined };
			}
			return;
		}

		const ctx = this.createEvalContext(path);
		const valid =
			(validationExpr === undefined ||
				toBoolean(evaluate(validationExpr.expr, ctx))) &&
			scalarTextGuardHolds(state.value, guard);
		const errorMessage = valid
			? undefined
			: ((field ? this.constraintText(field, ctx) : undefined) ??
				runtimeMessage(this.presentationLanguage, "invalid"));

		if (valid !== state.valid || errorMessage !== state.errorMessage) {
			updates[path] = { ...state, valid, errorMessage };
		}
	}

	private constraintText(field: Field, ctx: EvalContext): string | undefined {
		const slot = this.validationMessageSlot(field);
		const ref = fieldProseSlot(field, slot);
		return resolveConstraintMessage(
			() =>
				resolveLabel(fieldProseTemplate(field, slot), (part) =>
					xpathToString(evaluate(this.expressions.prose(part, ref), ctx)),
				) ?? proseSource(field, slot, this.printDoc),
		);
	}

	/**
	 * Check typed answers before authored rules, on blur and at submission.
	 * Empty answers belong to requiredness. Readable temporal values may use
	 * older storage spellings; numeric text must describe the entire answer.
	 * A number keypad's message answers only what the worker typed and the
	 * platform refused (`keypadRefused`): a starting value or a preloaded case
	 * value is never checked against the keypad, as neither runtime checks
	 * one (Web Apps' `PhoneEntry` checks only in `onPreProcess`, which a
	 * seeded answer never reaches).
	 */
	private answerShapeError(
		path: string,
		state: Pick<FieldState, "value" | "keypadRefused" | "webChoiceRefused">,
	): string | undefined {
		if (state.webChoiceRefused)
			return runtimeMessage(this.presentationLanguage, "selectionUnavailable");
		const { value } = state;
		if (value === "") return undefined;
		if (state.keypadRefused === true)
			return runtimeMessage(this.presentationLanguage, "numberKeypadAnswer");
		const field = this.findField(path);
		const kind = field?.kind;
		if (kind === "int" || kind === "decimal") {
			const parsed = readNumericAnswer(kind, value, this.presentationLanguage);
			return parsed.ok ? undefined : parsed.error;
		}
		if (kind !== "date" && kind !== "time" && kind !== "datetime") {
			return undefined;
		}
		if (isReadableTemporalValue(kind, value)) return undefined;
		switch (kind) {
			case "date":
				return runtimeMessage(this.presentationLanguage, "date", { value });
			case "time":
				return clockShapeMessage(value, this.presentationLanguage);
			case "datetime":
				return datetimeShapeMessage(value, this.presentationLanguage);
		}
	}

	// ── Private: state initialization ────────────────────────────────

	/** Build initial FieldState objects into the provided record. */
	private initStatesInto(
		states: EngineStoreState,
		tree: FieldTreeNode[],
		prefix = this.rootPath,
	): void {
		for (const node of tree) {
			const f = node.field;
			const path = `${prefix}/${f.id}`;

			if (isContainer(f)) {
				const insertRefusal = this.repeatInsertRefusals.get(path);
				const queryResultCount = this.queryResultCount(f, path);
				states[path] =
					f.kind === "repeat"
						? {
								...this.initialContainerState(path, f.kind),
								repeatCount: this.instance.getRepeatCount(path),
								...(insertRefusal === undefined ? {} : { insertRefusal }),
								...(queryResultCount === undefined ? {} : { queryResultCount }),
							}
						: this.initialContainerState(path, f.kind);
				if (node.children) {
					if (f.kind === "repeat") {
						for (
							let index = 0;
							index < this.instance.getRepeatCount(path);
							index += 1
						) {
							this.initStatesInto(states, node.children, `${path}[${index}]`);
						}
					} else {
						this.initStatesInto(states, node.children, path);
					}
				}
			} else {
				states[path] = {
					path,
					value: this.instance.get(path) ?? "",
					visible: true,
					...this.projectRequired(f, this.requiredAlways(f)),
					valid: true,
					touched: false,
				};
			}
		}
	}

	private async computeDefaultAsync(
		field: Field,
		path: string,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<string | undefined> {
		const source = this.startingValueSource(field);
		if (!source) return undefined;
		const value = this.startingValueText(
			field,
			path,
			await evaluateAsync(source, path),
			"starting-value",
		);
		return value === "" ? undefined : value;
	}

	// ── Private: XPath evaluation context ────────────────────────────

	private createEvalContext(
		path: string,
		stateOverrides?: Readonly<EngineStoreState>,
	): EvalContext {
		/* Form references lower to index-free paths, while repeat children
		 * live at indexed paths. Bind reads to the evaluating row; reads
		 * outside the context's repeats pass through. */
		const read = (p: string): string | undefined =>
			this.instance.get(rebaseOntoContext(p, path));
		const session = previewSessionValues(this.previewIdentity, this.device);
		const relevance = this.effectiveRelevanceByPath(stateOverrides);
		const isRelevant = (candidatePath: string) =>
			relevance.get(candidatePath) ?? true;
		const template = this.expressions.deviceProgram()?.template;
		const device =
			template === undefined
				? undefined
				: this.instance.asDeviceXPathInstance(template, isRelevant);
		const mainInstance = device ?? this.instance.asXPathInstance(isRelevant);
		const nodeAt = (valuePath: string) =>
			device === undefined
				? xpathNodeAtPath(mainInstance, valuePath)
				: device.contextAt(valuePath);
		const carrier = this.initializationContext;
		const carrierParent =
			carrier === undefined ? undefined : nodeAt(carrier.parentPath);
		if (carrier !== undefined && carrierParent === undefined)
			throw new Error("Missing initialization parent.");
		const contextNode =
			carrier !== undefined && carrierParent !== undefined
				? initializationContextNode(carrierParent, carrier)
				: nodeAt(path);

		const formText = this.formText();
		return {
			dayNumberEpoch: this.rules.dayNumberEpoch,
			invokeGeneratedFunction: invokeGeneratedJavaRosaFunction,
			...(this.presentationLanguage === undefined
				? {}
				: { locale: this.presentationLanguage }),
			...(formText === undefined ? {} : { formText }),
			getValue: read,
			mainInstance,
			...(contextNode === undefined
				? {}
				: { contextNode, originalContextNode: contextNode }),
			resolveXPathInstance: (instanceId) =>
				this.secondaryInstances.get(instanceId),
			resolveInstance: (instanceId, instancePath) =>
				instanceId === "commcaresession"
					? {
							kind: "supported",
							value: sessionInstancePathValue(
								instancePath,
								session,
								this.sessionData,
							),
						}
					: { kind: "unsupported" },
			contextPath: path,
			// Predicate evaluation supplies its own 1-based context position.
			// Everywhere else JavaRosa position() reads the context reference's
			// zero-based final multiplicity through contextNode.
			position: undefined,
		};
	}

	private *initializeCaseId(
		create: NonNullable<FormEngineInput["rootCaseCreates"]>[number],
		path: string,
	): Generator<InitializationRead, void, InitializationValue> {
		const source = create.exact
			? this.expressions.source({
					entity: "form",
					uuid: this.inputFormUuid,
					slot: "case_operation_target_expression",
					member: { operationUuid: create.uuid },
				})
			: create.datum === undefined
				? "uuid()"
				: undefined;
		let caseId = this.sessionData[create.datum ?? ""] ?? "";
		if (source !== undefined) {
			const value = yield { source, path };
			if (isAsyncNodesetValues(value)) throw new Error("Expected one case ID.");
			caseId = setvalueText(value, "untyped") ?? "";
			this.openingCreateIds.set(create.uuid, caseId);
		}
		this.openingOperationIdBindings.set(create.uuid, w.str(caseId));
	}

	/** Defaults and query snapshots retain authored action order. Live counts
	 * follow settled calculations and primary case preloads, appended last
	 * by the export boundary. Calculation writes cascade between actions.
	 * This program is shared by synchronous and worker-backed execution. */
	private *initializePhysicalCaseValue(
		action: {
			readonly path: string;
			readonly source: string;
			readonly createdCase?: Uuid;
		},
		calculated: Set<string>,
	): Generator<InitializationRead, void, InitializationValue> {
		const { path, source } = action;
		const result = yield { source, path };
		if (isAsyncNodesetValues(result))
			throw new Error("Expected a scalar generated case value.");
		const value =
			action.createdCase === undefined
				? xpathToString(result)
				: (setvalueText(result, "untyped") ?? "");
		this.instance.set(path, value);
		if (action.createdCase !== undefined) {
			this.openingCreateIds.set(action.createdCase, value);
			this.openingOperationIdBindings.set(action.createdCase, w.str(value));
		}
		yield* this.initializeExpressions(
			this.dag.getAffectedInitialization([path], this.repeatCounts),
			calculated,
		);
	}

	private *initializeAuthoredCaseReady(
		action: AuthoredReadyAction,
		calculated: Set<string>,
	): Generator<InitializationRead, void, InitializationValue> {
		if ("selection" in action) {
			const { selection, assign } = action;
			const selected = this.selectedCases[selection.instance] ?? [];
			const path = selection[assign];
			this.instance.set(
				path,
				assign === "ids"
					? selected.join(" ")
					: String(selectedCaseEffectTargets(selected).length),
			);
			yield* this.initializeExpressions(
				this.dag.getAffectedInitialization([path], this.repeatCounts),
				calculated,
			);
		} else yield* this.initializePhysicalCaseValue(action, calculated);
	}

	private *initializeSelectedCaseRows(
		scope: DeviceSelectedCaseScope,
		parent: string,
		calculated: Set<string>,
	): Generator<InitializationRead, void, InitializationValue> {
		const row = rebaseOntoContext(scope.row, parent);
		const selection = this.selectedCases[scope.instance] ?? [];
		const selected = selectedCaseEffectTargets(selection);
		const ids = rebaseOntoContext(scope.ids, parent);
		const count = rebaseOntoContext(scope.count, parent);
		if (scope.currentIndex === undefined) {
			this.instance.set(ids, selection.join(" "));
			this.instance.set(count, String(selected.length));
		}
		this.instance.setRepeatCount(row, 0);
		for (const [index, choice] of selected.entries()) {
			const position = this.instance.addRepeatInstance(row);
			const context = `${row}[${position}]`;
			const id = rebaseOntoContext(scope.id, context);
			const ordinal = rebaseOntoContext(scope.index, context);
			this.instance.set(id, choice);
			this.instance.set(ordinal, String(index));
			yield* this.initializeExpressions(
				this.dag.getRootedInitialization(context, this.repeatCounts),
				calculated,
			);
		}
		const changed = [ids, count];
		if (scope.currentIndex !== undefined) {
			const index = rebaseOntoContext(scope.currentIndex, parent);
			this.instance.set(index, String(selected.length));
			changed.push(index);
		}
		yield* this.initializeExpressions(
			this.dag.getAffectedInitialization(changed, this.repeatCounts),
			calculated,
		);
	}

	private *initializeScope(
		tree: readonly FieldTreeNode[],
		prefix = this.rootPath,
		insertedPath?: string,
		identity?: Readonly<Record<string, string>>,
		healing = false,
	): Generator<InitializationRead, void, InitializationValue> {
		const fields: Array<{ node: FieldTreeNode; path: string }> = [];
		const collect = (nodes: readonly FieldTreeNode[], parent: string): void => {
			for (const node of nodes) {
				const path = `${parent}/${node.field.id}`;
				fields.push({ node, path });
				if (this.initializationStates)
					this.initializationStates[path] = {
						...DEFAULT_ENGINE_STATE,
						// XFormParser applies a literal false relevance before ready
						// actions. Other conditions start relevant until triggered.
						visible:
							this.expressions.expression({
								entity: "field",
								uuid: node.field.uuid,
								slot: "relevant",
							})?.kind !== "match-none",
					};
				if (node.field.kind === "repeat") {
					if (!healing) this.instance.setRepeatCount(path, 0);
				} else if (node.children) collect(node.children, path);
			}
		};
		collect(tree, prefix);
		if (healing) {
			for (const { node, path } of fields) {
				const previous = this.store.getState()[path];
				if (!isContainer(node.field) && !previous?.edited && !previous?.touched)
					this.instance.set(path, "");
			}
		}
		const calculated = new Set<string>();
		const insertTargets: string[] = [];
		if (identity) {
			this.instance.setElementAttributes(prefix, identity);
			const attributes = Object.keys(identity).map(
				(key) => `${prefix}/@${key}`,
			);
			if (insertedPath) insertTargets.push(...attributes);
			yield* this.initializeExpressions(
				this.dag.getAffectedInitialization(attributes, this.repeatCounts),
				calculated,
			);
		}
		const snapshots = new Map<string, RepeatInitializationSnapshot>();
		const freshRoot =
			prefix === this.rootPath && insertedPath === undefined && !healing;
		const readyCaseIds = new Map<
			Uuid,
			NonNullable<FormEngineInput["rootCaseCreates"]>[number][]
		>();
		const program = freshRoot ? this.expressions.deviceProgram() : undefined;
		const creates = (this.#rootCaseCreates ?? []).filter(
			({ uuid }) => !program?.readyCaseOperations.has(uuid),
		);
		if (freshRoot) {
			this.openingCreateIds.clear();
			this.openingOperationIdBindings.clear();
			// Entry datums are already available. The default generated
			// operation group precedes all authored questions in the XForm.
			for (const create of creates)
				if (create.datum !== undefined && !create.exact)
					yield* this.initializeCaseId(create, prefix);
			for (const create of creates) {
				if ((create.datum !== undefined && !create.exact) || create.atEnd)
					continue;
				if (create.atField === undefined)
					yield* this.initializeCaseId(create, prefix);
				else {
					const at = readyCaseIds.get(create.atField) ?? [];
					at.push(create);
					readyCaseIds.set(create.atField, at);
				}
			}
		}
		for (const { node, path } of fields) {
			const field = node.field;
			for (const action of program?.authoredCaseReady.get(path) ?? [])
				yield* this.initializeAuthoredCaseReady(action, calculated);
			for (const create of readyCaseIds.get(field.uuid) ?? [])
				yield* this.initializeCaseId(create, prefix);
			const source = this.startingValueSource(field);
			const previous = this.store.getState()[path];
			if (
				source !== undefined &&
				!(healing && (previous?.edited || previous?.touched))
			) {
				const value = yield { source, path };
				if (isAsyncNodesetValues(value))
					throw new Error("Expected a scalar default.");
				this.instance.set(
					path,
					this.startingValueText(
						field,
						path,
						value,
						insertedPath === undefined ? "starting-value" : "repeat-insert",
						insertedPath,
					),
				);
				if (insertedPath) insertTargets.push(path);
				yield* this.initializeExpressions(
					this.dag.getAffectedInitialization([path], this.repeatCounts),
					calculated,
				);
			}
			if (
				field.kind === "repeat" &&
				field.repeat_mode === "query_bound" &&
				// Context recovery recaptures an unvisited section's membership,
				// model iteration's among it (`healEntryContext`).
				(!healing || this.pendingSectionRepeats.has(path))
			) {
				const ids = yield* this.readQueryIds(field, path);
				const snapshot =
					this.queryPlacement(field) === "model-iteration"
						? yield* this.captureOpeningRows(path, ids, calculated)
						: { count: ids.length, ids };
				snapshots.set(path, snapshot);
			}
		}
		if (freshRoot) {
			for (const action of program?.trailingCaseReady ?? [])
				yield* this.initializeAuthoredCaseReady(action, calculated);
			for (const create of creates)
				if (create.atEnd && (create.datum === undefined || create.exact))
					yield* this.initializeCaseId(create, prefix);
			const managedReady = program?.managedCaseReady ?? [];
			let nextReady = 0;

			// HQ appends its case reads after the authored ready actions. At
			// this event a repeat template alone does not supply a target.
			// SetValueAction applies the answer cast and fires dependents before
			// evaluating the next read, including another read into this field.
			const destinations = new Map(
				fields.map(({ node, path }) => [
					node.field.uuid,
					{ field: node.field, path },
				]),
			);
			for (const [index, assignment] of this.openingAssignments.entries()) {
				while (
					nextReady < managedReady.length &&
					managedReady[nextReady].afterPreloads <= index
				) {
					yield* this.initializePhysicalCaseValue(
						managedReady[nextReady],
						calculated,
					);
					nextReady += 1;
				}
				const destination = destinations.get(assignment.field);
				if (!destination) continue;
				const { field, path } = destination;
				const value = this.castSetvalue(field, path, assignment.value, {
					cause: "preload",
					property: assignment.property,
					caseType: assignment.caseType,
					...(assignment.caseId && { caseId: assignment.caseId }),
				});
				this.instance.set(path, value);
				yield* this.initializeExpressions(
					this.dag.getAffectedInitialization([path], this.repeatCounts),
					calculated,
				);
			}
			for (const action of managedReady.slice(nextReady))
				yield* this.initializePhysicalCaseValue(action, calculated);
		}
		if (insertedPath) {
			// Core excludes only the triggerables directly indexed by each
			// jr-insert setvalue target from the final rooted pass.
			const initializedByActions = new Set(
				this.dag
					.getAffectedInitialization(insertTargets, this.repeatCounts, "direct")
					.map(({ path, type }) => `${path}:${type}`),
			);
			// What the new row triggers, then what it roots, each narrowed to
			// the row (`FormDef.java::createNewRepeat`: `triggerTriggerables`
			// of the row, then `initTriggerablesRootedBy`, which leaves out
			// what the row's `jr-insert` setvalues already ran).
			yield* this.initializeExpressions(
				this.dag.getAffectedInitialization([prefix], this.repeatCounts),
				calculated,
			);
			yield* this.initializeExpressions(
				this.dag
					.getRootedInitialization(prefix, this.repeatCounts)
					.filter(
						({ path, type }) => !initializedByActions.has(`${path}:${type}`),
					),
				calculated,
			);
		} else
			yield* this.initializeExpressions(
				[
					...this.dag.triggerables(
						this.dag.getAllWork(this.repeatCounts),
						this.repeatCounts,
					),
				].filter(({ path }) => path.startsWith(`${prefix}/`)),
				calculated,
			);
		// A ready action sets a model repeat's count. Core then creates
		// its rows when navigation reaches that control, alongside every
		// live authored repeat in the same physical control order.
		const deviceProgram = this.expressions.deviceProgram();
		const repeats: (
			| { node: FieldTreeNode; path: string }
			| { selection: DeviceSelectedCaseScope; path: string }
		)[] = fields.filter(({ node }) => node.field.kind === "repeat");
		if (!healing) {
			for (const selection of deviceProgram?.selectedScopes ?? []) {
				if (selection.context !== stripIndices(prefix)) continue;
				repeats.push({
					selection,
					path: rebaseOntoContext(selection.row, prefix),
				});
			}
		}
		const controlOrder = deviceProgram?.repeatControlOrder;
		if (controlOrder !== undefined)
			repeats.sort(
				(a, b) =>
					(controlOrder.get(stripIndices(a.path)) ?? Number.MAX_SAFE_INTEGER) -
					(controlOrder.get(stripIndices(b.path)) ?? Number.MAX_SAFE_INTEGER),
			);
		for (const repeat of repeats) {
			if ("selection" in repeat) {
				yield* this.initializeSelectedCaseRows(
					repeat.selection,
					prefix,
					calculated,
				);
				continue;
			}
			const { node, path } = repeat;
			if (node.field.kind !== "repeat") continue;
			if (healing && !this.pendingSectionRepeats.has(path)) {
				for (
					let index = 0;
					index < this.instance.getRepeatCount(path);
					index++
				) {
					yield* this.initializeScope(
						node.children ?? [],
						`${path}[${index}]`,
						undefined,
						undefined,
						true,
					);
				}
				continue;
			}
			const snapshot = snapshots.get(path) ??
				this.pendingSectionRepeats.get(path) ?? {
					count:
						node.field.repeat_mode === "count_bound"
							? yield* this.readLiveRepeatCount(node.field, path)
							: 0,
				};
			if (
				prefix === this.rootPath &&
				this.controls.some(
					(root) =>
						root.field.kind === "section" &&
						this.containsControl(controlValuePath(root, this.rootPath), path),
				)
			) {
				this.pendingSectionRepeats.set(path, snapshot);
			} else if (
				snapshot.ids !== undefined &&
				this.queryPlacement(node.field) === "count"
			) {
				yield* this.materializeQueryResult(node, path, snapshot.ids, true);
			} else {
				yield* this.materializeInitializedRepeat(node, path, snapshot);
			}
		}
	}

	/** A query repeat's IDs evaluate at the carrier of its placement. Core
	 * splits a scalar result by the same rule as `DataUtil.splitOnSpaces`. */
	private *readQueryIds(
		field: Field & { kind: "repeat" },
		path: string,
	): Generator<InitializationRead, readonly string[], InitializationValue> {
		const physical =
			this.expressions.deviceProgram()?.template === undefined
				? undefined
				: this.expressions.projection.step({
						kind: "repeat",
						repeat: field.uuid,
						role: "query-ids",
					});
		const result = yield {
			source: this.expressionSource(field, "ids_query") ?? "",
			path:
				physical === undefined
					? path
					: `${path}/${physical.attribute ? "@" : ""}${physical.name}`,
			nodeset: true,
			...(physical === undefined && {
				carrier: {
					parentPath: path.slice(0, path.lastIndexOf("/")),
					name: field.id,
					attributes: { ids: "", count: "", current_index: "" },
					attribute: "ids",
				},
			}),
		};
		// The emitted ids bind joins the nodes into ONE space-separated
		// value. A case ID containing a space participates in that spelling.
		return javaRosaSplitOnSpaces(
			isAsyncNodesetValues(result)
				? result.values.join(" ")
				: xpathToString(result),
		);
	}

	/** Vellum's model iteration writes @ids, then separately assigns
	 * count-selected(@ids). Each write triggers dependent formulas. An
	 * irrelevant ancestor can therefore hide the IDs from the count even
	 * though the assignment itself stored them. Neither value is recalculated
	 * when a worker later changes an answer or enters the repeat's page. */
	private *captureOpeningRows(
		path: string,
		query: readonly string[],
		calculated: Set<string>,
	): Generator<
		InitializationRead,
		RepeatInitializationSnapshot,
		InitializationValue
	> {
		const joined = query.join(" ");
		this.instance.setElementAttributes(path, { ids: joined, count: "" });
		yield* this.initializeExpressions(
			this.dag.getAffectedInitialization([`${path}/@ids`], this.repeatCounts),
			calculated,
		);
		const ids = javaRosaSplitOnSpaces(joined);
		const parent = path.slice(0, path.lastIndexOf("/"));
		const count =
			this.effectiveRelevanceByPath().get(parent) === false ? 0 : ids.length;
		this.instance.setElementAttributes(path, {
			ids: joined,
			count: String(count),
		});
		yield* this.initializeExpressions(
			this.dag.getAffectedInitialization([`${path}/@count`], this.repeatCounts),
			calculated,
		);
		return { ids, count };
	}

	/** Where a query repeat's rows come from: model iteration takes them when
	 * the form opens, the count placement follows its query
	 * (`lib/domain/queryRepeatPlacement.ts`). */
	private queryPlacement(field: Field): QueryRepeatPlacement {
		const form = this.expressions.context({
			entity: "field",
			uuid: field.uuid,
			slot: "ids_query",
		}).form;
		if (form === undefined)
			throw new Error("The query repeat has no owning form.");
		return effectiveQueryRepeatPlacement(form, field.uuid);
	}

	private isQueryRepeatPath(path: string): boolean {
		if (path.endsWith("]")) return false;
		const field = this.findField(path);
		return field?.kind === "repeat" && field.repeat_mode === "query_bound";
	}

	/** The number of records a count-placement query repeat's current result
	 * holds (its wrapper's `@count`), or undefined for any other repeat and
	 * before its first result. */
	private queryResultCount(
		field: Field,
		repeatPath: string,
	): number | undefined {
		if (
			field.kind !== "repeat" ||
			field.repeat_mode !== "query_bound" ||
			this.queryPlacement(field) !== "count"
		)
			return undefined;
		const count = this.instance.elementAttributesAt(repeatPath).count;
		return count === undefined || count === "" ? undefined : Number(count);
	}

	/** Whether a row of a count-placement query repeat sits at or past the end
	 * of the current result. Such a row is not relevant, as the emitted guard
	 * `position() < ../nova_query_count_r` makes it: its answers stay in the
	 * form, it is not submitted and it has no case-operation iteration. A row
	 * of any other repeat is never beyond its result. */
	queryRowBeyondResult(path: string): boolean {
		const open = path.lastIndexOf("[");
		if (open < 0 || !path.endsWith("]")) return false;
		const repeatPath = path.slice(0, open);
		const index = Number(path.slice(open + 1, -1));
		const field = this.findField(repeatPath);
		if (field === undefined) return false;
		const count = this.queryResultCount(field, repeatPath);
		return count !== undefined && index >= count;
	}

	/** A repeat row's own relevance: the query repeat's condition evaluated at
	 * the row, and, in the count placement, the row's place in the result. */
	private repeatRowRelevant(
		field: Field,
		repeatPath: string,
		index: number,
		state: FieldState | undefined,
	): boolean {
		if (state?.rowConditions?.[index] === false) return false;
		const count = this.queryResultCount(field, repeatPath);
		return count === undefined || index < count;
	}

	/** Write a query repeat's result: set the wrapper's `@ids` and `@count`,
	 * give each existing row of the count placement the id at its stored
	 * place (blank past the end), run what those reach, then grow rows up to
	 * the count (never removing one) when `grow`. Returns whether anything
	 * changed.
	 *
	 * The result is written before any row is made. Core computes the count
	 * placement's ids, count and row ids in the cascade of the answer the
	 * query reads, before a new row exists (`FormDef.java::createNewRepeat`
	 * runs later), so a new row is within the result, and relevant, while
	 * its own starting values are set, and what reads the result runs before
	 * the new rows are there. */
	private *materializeQueryResult(
		node: FieldTreeNode,
		path: string,
		ids: readonly string[],
		grow: boolean,
	): Generator<InitializationRead, boolean, InitializationValue> {
		let changed = this.writeQueryWrapper(path, ids);
		if (
			node.field.kind === "repeat" &&
			this.queryPlacement(node.field) === "count"
		)
			for (let index = 0; index < this.instance.getRepeatCount(path); index++) {
				const rowPath = `${path}[${index}]`;
				const current = this.instance.elementAttributesAt(rowPath);
				const id = ids[index] ?? "";
				const position = String(index);
				if (current.id === id && current.index === position) continue;
				this.instance.setElementAttributes(rowPath, {
					...current,
					id,
					index: position,
				});
				changed = true;
			}
		if (changed)
			yield* this.initializeExpressions(
				this.dag.getAffectedInitialization([`${path}/@ids`], this.repeatCounts),
				new Set(),
			);
		if (grow && ids.length > this.instance.getRepeatCount(path))
			changed =
				(yield* this.materializeInitializedRepeat(node, path, {
					count: ids.length,
					ids,
				})) || changed;
		return changed;
	}

	/** A new query row's `@id` and `@index`, as its `jr-insert` setvalues give
	 * them. The count placement stores the row's own place, `position(..)`,
	 * while the new row is relevant. Model iteration reads
	 * `int(@current_index)`, the relevant rows before the new one, since the
	 * setvalue runs before `@current_index` is calculated again
	 * (`FormDef.java::createNewRepeat`), and an earlier row a condition hides
	 * leaves it short: the new row then takes an earlier row's place and
	 * record. */
	private newRowIdentity(
		field: Field,
		path: string,
		index: number,
		ids: readonly string[],
	): Record<string, string> {
		let place = index;
		if (this.queryPlacement(field) === "model-iteration") {
			const relevance = this.effectiveRelevanceByPath();
			place = 0;
			for (let row = 0; row < index; row++)
				if (relevance.get(`${path}[${row}]`) ?? true) place += 1;
		}
		return { id: ids[place] ?? "", index: String(place) };
	}

	/** Set a query repeat's wrapper attributes for `ids`. Returns whether
	 * either changed. The wrapper's `@current_index` is no stored value: the
	 * instance counts the relevant rows as it is read
	 * (`DataInstance.relevantRowCount`). */
	private writeQueryWrapper(path: string, ids: readonly string[]): boolean {
		const wrapper = { ids: ids.join(" "), count: String(ids.length) };
		const current = this.instance.elementAttributesAt(path);
		if (current.ids === wrapper.ids && current.count === wrapper.count)
			return false;
		this.instance.setElementAttributes(path, wrapper);
		return true;
	}

	/** Follow a count-placement query repeat's query once, as the settle loop
	 * does after every change to a dependency of the query. */
	refreshQueryRepeat(path: string): void {
		if (this.asyncRuntime)
			throw new Error("A query refresh requires the asynchronous evaluator.");
		const node = this.findTreeNode(path);
		const field = node?.field;
		if (
			node === undefined ||
			field?.kind !== "repeat" ||
			field.repeat_mode !== "query_bound" ||
			this.queryPlacement(field) !== "count"
		)
			throw new Error(
				`${path} is not a query repeat whose rows follow its query.`,
			);
		if (
			!this.runInitialization(
				this.followQuery(node, path, this.queryRowsMayGrow(path)),
			)
		)
			return;
		this.commitInitialization();
		this.settleLiveRepeats();
	}

	/** Read the query and write its result. Rows wait for their root
	 * section's page to be entered before they grow, as a count-bound
	 * repeat's do; the ids of rows that exist follow the query wherever the
	 * worker is, since the XForm computes them with calculates. */
	private *followQuery(
		node: FieldTreeNode,
		path: string,
		entered: boolean,
		beforeInsertion?: () => void,
	): Generator<InitializationRead, boolean, InitializationValue> {
		if (node.field.kind !== "repeat") return false;
		const ids = yield* this.readQueryIds(node.field, path);
		if (entered) {
			this.pendingSectionRepeats.delete(path);
			if (ids.length > this.instance.getRepeatCount(path)) beforeInsertion?.();
		} else if (ids.length > this.instance.getRepeatCount(path))
			this.pendingSectionRepeats.set(path, { count: ids.length, ids });
		else this.pendingSectionRepeats.delete(path);
		return yield* this.materializeQueryResult(node, path, ids, entered);
	}

	/** A root section's rows grow only once its page is entered. */
	private queryRowsMayGrow(path: string): boolean {
		const section = this.controls.find(
			(root) =>
				root.field.kind === "section" &&
				this.containsControl(controlValuePath(root, this.rootPath), path),
		);
		return (
			section === undefined ||
			this.allSectionsEntered ||
			section.field.uuid === this.activeSectionUuid
		);
	}

	/** The calculation's context is a sibling of the repeat, including when
	 * that repeat has no rows. Direct references retain the same parent row. */
	private *readLiveRepeatCount(
		field: Field & { kind: "repeat"; repeat_mode: "count_bound" },
		path: string,
	): Generator<InitializationRead, number, InitializationValue> {
		const parentPath = path.slice(0, path.lastIndexOf("/"));
		const name = this.repeatCountName(field);
		const carrier = this.expressions.repeatCountCarriers.get(field.uuid);
		if (carrier !== undefined) {
			const held = this.instance.get(`${parentPath}/${carrier}`);
			if (held !== undefined) return Math.max(0, Number(held));
		}
		const source = this.expressionSource(field, "repeat_count") ?? "0";
		const result = yield { source, path, carrier: { parentPath, name } };
		if (isAsyncNodesetValues(result))
			throw new Error("Expected a scalar count.");
		const countContext = this.expressions.context({
			entity: "field",
			uuid: field.uuid,
			slot: "repeat_count",
		});
		const form = countContext.form;
		if (form === undefined)
			throw new Error("The repeat count has no owning form.");
		// An integer question, an integer single select and a Hidden Value
		// calculated as a whole number are named by `jr:count` directly and read
		// by the lexical rule; every other count reads its `xsd:int` carrier.
		const direct = directRepeatCountReference(
			field.repeat_count,
			form,
			countContext.facts,
		);
		// Numeric inputs retain incomplete keystrokes until blur. Core only sees
		// committed integer answers; do not turn a draft such as "-" into a crash.
		if (
			direct !== undefined &&
			form.fields.get(direct)?.kind === "int" &&
			!readNumericAnswer("int", xpathToString(result)).ok
		)
			return 0;
		return materializedRepeatCount(direct !== undefined, result);
	}

	/** Visit only the current page. Existing rows are never replayed or removed.
	 * Newly inserted rows run the ordinary scoped initialization program. */
	private *growLiveRepeats(
		tree: readonly FieldTreeNode[] = this.tree,
		prefix = this.rootPath,
		entered = true,
		visible: ReadonlySet<string> = this.effectivelyVisiblePaths(
			this.initializationStates,
		),
		beforeInsertion?: () => void,
	): Generator<InitializationRead, boolean, InitializationValue> {
		let grew = false;
		for (const node of tree) {
			const field = node.field;
			const path = `${prefix}/${field.id}`;
			const inEnteredScope =
				entered &&
				(field.kind !== "section" ||
					this.allSectionsEntered ||
					field.uuid === this.activeSectionUuid);
			if (!visible.has(path)) continue;
			if (field.kind === "repeat") {
				if (
					field.repeat_mode === "query_bound" &&
					this.queryPlacement(field) === "count"
				) {
					grew =
						(yield* this.followQuery(
							node,
							path,
							inEnteredScope,
							beforeInsertion,
						)) || grew;
				} else if (
					field.repeat_mode === "query_bound" &&
					inEnteredScope &&
					!this.pendingSectionRepeats.has(path)
				) {
					// Model iteration's membership is fixed when the form opens,
					// and its `@count` with it; a row its condition kept from
					// being made is made once the condition holds at its place
					// (`rowPromptRelevant`).
					const captured = this.instance.elementAttributesAt(path);
					const count = Number(captured.count ?? 0);
					if (count > this.instance.getRepeatCount(path)) {
						const ids = javaRosaSplitOnSpaces(captured.ids ?? "");
						beforeInsertion?.();
						grew =
							(yield* this.materializeInitializedRepeat(node, path, {
								count,
								ids,
							})) || grew;
					}
				} else if (field.repeat_mode === "count_bound") {
					const count = yield* this.readLiveRepeatCount(field, path);
					if (!inEnteredScope) {
						if (count > this.instance.getRepeatCount(path))
							this.pendingSectionRepeats.set(path, { count });
						else this.pendingSectionRepeats.delete(path);
					} else {
						this.pendingSectionRepeats.delete(path);
						if (count > this.instance.getRepeatCount(path)) {
							beforeInsertion?.();
							grew =
								(yield* this.materializeInitializedRepeat(node, path, {
									count,
								})) || grew;
						}
					}
				}
				for (
					let index = 0;
					index < this.instance.getRepeatCount(path);
					index++
				) {
					grew =
						(yield* this.growLiveRepeats(
							node.children ?? [],
							`${path}[${index}]`,
							inEnteredScope,
							visible,
							beforeInsertion,
						)) || grew;
				}
			} else if (node.children)
				grew =
					(yield* this.growLiveRepeats(
						node.children,
						path,
						inEnteredScope,
						visible,
						beforeInsertion,
					)) || grew;
		}
		return grew;
	}

	private growingLiveRepeats = false;
	private settleLiveRepeats(): void {
		if (this.asyncRuntime || this.growingLiveRepeats) return;
		this.growingLiveRepeats = true;
		try {
			while (this.runInitialization(this.growLiveRepeats()))
				this.commitInitialization();
		} finally {
			this.growingLiveRepeats = false;
		}
		this.refuseOwnerRowWithoutPlace();
	}

	/** Refuse the entry once a row exists whose case block Core refuses as it
	 * calculates it: one that moves the case to the place of a worker assigned
	 * nowhere, or one that reads a worker-data key the device lacks. */
	private refuseOwnerRowWithoutPlace(): void {
		const repeats = this.refusedRowRepeats;
		if (repeats.size === 0) return;
		const refusedRow = (
			nodes: readonly FieldTreeNode[],
			prefix: string,
		): PreviewDataRefusalReason | undefined => {
			for (const node of nodes) {
				const field = node.field;
				const path = `${prefix}/${field.id}`;
				if (field.kind === "group" || field.kind === "section") {
					const found = refusedRow(node.children ?? [], path);
					if (found !== undefined) return found;
					continue;
				}
				if (field.kind !== "repeat") continue;
				const count = this.instance.getRepeatCount(path);
				const reason = repeats.get(field.uuid);
				if (count > 0 && reason !== undefined) return reason;
				for (let index = 0; index < count; index++) {
					const found = refusedRow(node.children ?? [], `${path}[${index}]`);
					if (found !== undefined) return found;
				}
			}
			return undefined;
		};
		const reason = refusedRow(this.tree, this.rootPath);
		if (reason !== undefined) throw new PreviewDataRefusal(reason);
	}

	private async settleLiveRepeatsAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
		beforeInsertion?: () => void,
	): Promise<void> {
		while (
			await this.runInitializationAsync(
				this.growLiveRepeats(
					this.tree,
					this.rootPath,
					true,
					undefined,
					beforeInsertion,
				),
				evaluateAsync,
			)
		)
			await this.commitInitializationAsync(evaluateAsync);
		this.refuseOwnerRowWithoutPlace();
	}

	/** Materialize rows up to the snapshot's count. Returns whether a row was
	 * added: a refused insert adds none, so a live count that keeps asking
	 * for it does not spin. */
	private *materializeInitializedRepeat(
		node: FieldTreeNode,
		path: string,
		snapshot: RepeatInitializationSnapshot,
	): Generator<InitializationRead, boolean, InitializationValue> {
		const before = this.instance.getRepeatCount(path);
		for (
			let index = this.instance.getRepeatCount(path);
			index < snapshot.count;
			index++
		) {
			this.instance.setRepeatCount(path, index + 1);
			if (!(yield* this.rowPromptRelevant(node.field, path, index))) {
				this.instance.setRepeatCount(path, index);
				break;
			}
			try {
				yield* this.initializeScope(
					node.children ?? [],
					`${path}[${index}]`,
					path,
					snapshot.ids
						? this.newRowIdentity(node.field, path, index, snapshot.ids)
						: undefined,
				);
			} catch (error) {
				if (
					!(error instanceof SetvalueRefusal) ||
					error.details.cause !== "repeat-insert"
				)
					throw error;
				// Core's insert fails as a whole (`FormDef.createNewRepeat` fires
				// the row's setvalues after copying it), so the row and every row
				// after it stay out. Calculations the partial row reached settle
				// again in the caller's next full pass.
				this.instance.setRepeatCount(path, index);
				const rowPrefix = `${path}[${index}]`;
				if (this.initializationStates)
					for (const key of Object.keys(this.initializationStates))
						if (key === rowPrefix || key.startsWith(`${rowPrefix}/`))
							delete this.initializationStates[key];
				this.recordInsertRefusal(path, error.details);
				return index > before;
			}
			this.clearInsertRefusal(path);
		}
		return this.instance.getRepeatCount(path) > before;
	}

	/** Whether form entry makes a query repeat's row at `index`. Core's walk
	 * reaches a row that is not made yet as a prompt for it, and makes it only
	 * where the repeat's condition holds at that row's place
	 * (`FormEntryModel.java::isIndexRelevant` → `FormDef.isRepeatRelevant`,
	 * before `FormEntryController.java::getAdjacentIndex` expands it); one
	 * that does not hold steps past the repeat (`incrementHelper` exits a
	 * repeat whose row does not exist), so no later row is made in that walk.
	 * The row is in the instance, empty, while its condition is read here, as
	 * the unmade row reads in Core: its own values blank, `position()` its
	 * place. */
	private *rowPromptRelevant(
		field: Field,
		path: string,
		index: number,
	): Generator<InitializationRead, boolean, InitializationValue> {
		if (field.kind !== "repeat" || field.repeat_mode !== "query_bound")
			return true;
		const condition = this.dag
			.getExpressions(path)
			.find(({ type }) => type === "relevant")?.expr;
		if (condition === undefined) return true;
		const value = yield { source: condition, path: `${path}[${index}]` };
		if (isAsyncNodesetValues(value))
			throw new Error("Expected a scalar row condition.");
		return toBoolean(value);
	}

	/** A model-iteration query repeat's membership is captured at form start;
	 * count targets and a count-placement query are live. Row insertion is
	 * delayed until the section is visited; its nested actions then see
	 * answers entered on previous pages. */
	private *initializeSection(
		sectionUuid: Uuid,
	): Generator<InitializationRead, void, InitializationValue> {
		const section = this.controls.find(
			(node) =>
				node.field.kind === "section" && node.field.uuid === sectionUuid,
		);
		if (!section) return;
		this.activeSectionUuid = sectionUuid;
		const sectionPath = controlValuePath(section, this.rootPath);
		for (const [path, snapshot] of this.pendingSectionRepeats) {
			if (
				!this.containsControl(sectionPath, path) ||
				!this.workerRelevantPaths(this.initializationStates).has(path)
			)
				continue;
			const node = this.findTreeNode(path);
			if (!node) throw new Error("Section repeat is unavailable.");
			const field = node.field;
			if (
				field.kind === "repeat" &&
				field.repeat_mode === "query_bound" &&
				this.queryPlacement(field) === "count"
			) {
				const ids = yield* this.readQueryIds(field, path);
				yield* this.materializeQueryResult(node, path, ids, true);
			} else {
				const current =
					field.kind === "repeat" && field.repeat_mode === "count_bound"
						? { count: yield* this.readLiveRepeatCount(field, path) }
						: snapshot;
				yield* this.materializeInitializedRepeat(node, path, current);
			}
			this.pendingSectionRepeats.delete(path);
		}
	}

	/** Publish the instance and what the last initialization program
	 * computed: each value, row and repeat count, and each condition it ran
	 * (`lastInitializationStates`), over the states the store holds. */
	private publishInitializedSections(): void {
		const states: EngineStoreState = {};
		this.initStatesInto(states, this.tree);
		const previous = this.store.getState();
		const computed = this.lastInitializationStates;
		this.lastInitializationStates = undefined;
		for (const [path, state] of Object.entries(states)) {
			if (previous[path])
				states[path] =
					state.repeatCount === undefined
						? { ...previous[path], value: state.value }
						: withInsertRefusal(
								{
									...previous[path],
									repeatCount: state.repeatCount,
									queryResultCount: state.queryResultCount,
								},
								state.insertRefusal,
							);
			const ran = computed?.[path];
			if (ran !== undefined) {
				const published = states[path] ?? state;
				states[path] = {
					...published,
					visible: ran.visible,
					...this.projectRequired(
						published.authoredRequired === undefined
							? undefined
							: this.findField(path),
						ran.authoredRequired ?? ran.required,
					),
					...(ran.rowConditions === undefined
						? {}
						: { rowConditions: ran.rowConditions }),
				};
			}
		}
		this.store.setState(states, true);
	}

	hasPendingSectionInitialization(): boolean {
		return (
			this.activeSectionUuid !== undefined &&
			this.pendingRepeatsInSection(this.activeSectionUuid).length > 0
		);
	}

	currentSectionUuid(): Uuid | undefined {
		return this.activeSectionUuid;
	}

	private pendingRepeatsInSection(sectionUuid: Uuid): string[] {
		const section = this.controls.find(
			(node) =>
				node.field.kind === "section" && node.field.uuid === sectionUuid,
		);
		if (!section) throw new Error("Section is unavailable.");
		const sectionPath = controlValuePath(section, this.rootPath);
		const visible = this.workerRelevantPaths();
		return [...this.pendingSectionRepeats.keys()].filter(
			(path) => this.containsControl(sectionPath, path) && visible.has(path),
		);
	}

	/** The pager enters the current page again on mount and before Next.
	 * Keep the widgets already drawn unless the page has changed or there
	 * are newly relevant repeat rows awaiting initialization. */
	private beginSection(sectionUuid: Uuid): boolean {
		if (this.rules.formScreens === "field-list-or-question") {
			if (
				this.activeSectionUuid === sectionUuid &&
				this.activeScreenPath &&
				!this.hasPendingSectionInitialization() &&
				this.sectionScreens().some(
					(page) =>
						page.uuid === sectionUuid &&
						page.path === this.activeScreenPath &&
						page.hasVisibleQuestions,
				)
			)
				return false;
			// A section's deferred rows settle before the new widgets are drawn.
			this.activeScreenPath = undefined;
		}
		this.activeSectionUuid = sectionUuid;
		return true;
	}

	enterSection(sectionUuid: Uuid): void {
		if (this.asyncRuntime)
			throw new Error("Section entry requires the asynchronous evaluator.");
		if (!this.beginSection(sectionUuid)) return;
		while (this.pendingRepeatsInSection(sectionUuid).length > 0) {
			this.runInitialization(this.initializeSection(sectionUuid));
			this.commitInitialization();
		}
		this.settleLiveRepeats();
		const resolved = resolveCurrentPage(
			this.sectionScreens(),
			sectionUuid,
			pageUuid,
		);
		if (!resolved) this.activeSectionUuid = undefined;
		else if (resolved.uuid !== sectionUuid) {
			this.enterSection(resolved.uuid);
			return;
		}
		this.drawScreen(resolved?.path);
	}

	async enterSectionAsync(
		sectionUuid: Uuid,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		if (!this.beginSection(sectionUuid)) return;
		while (this.pendingRepeatsInSection(sectionUuid).length > 0) {
			await this.runInitializationAsync(
				this.initializeSection(sectionUuid),
				evaluateAsync,
			);
			await this.commitInitializationAsync(evaluateAsync);
		}
		await this.settleLiveRepeatsAsync(evaluateAsync);
		const resolved = resolveCurrentPage(
			this.sectionScreens(),
			sectionUuid,
			pageUuid,
		);
		if (!resolved) this.activeSectionUuid = undefined;
		else if (resolved.uuid !== sectionUuid)
			return this.enterSectionAsync(resolved.uuid, evaluateAsync);
		await this.drawScreenAsync(resolved?.path, evaluateAsync);
	}

	/** Nova context recovery re-evaluates untouched defaults with retained row
	 * identities already installed. Only unvisited section snapshots recapture
	 * the newly available context; consumed membership, including zero, stays. */
	private healEntryContext(): void {
		if (!this.allSectionsEntered) this.activeScreenPath = undefined;
		this.runInitialization(
			this.initializeScope(
				this.tree,
				this.rootPath,
				undefined,
				undefined,
				true,
			),
		);
		this.publishInitializedSections();
		this.evaluateAllInto();
		if (this.allSectionsEntered) this.enterAllSections();
		else if (this.activeSectionUuid) this.enterSection(this.activeSectionUuid);
		else this.enterFirstScreen();
	}

	private async healEntryContextAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		if (!this.allSectionsEntered) this.activeScreenPath = undefined;
		await this.runInitializationAsync(
			this.initializeScope(
				this.tree,
				this.rootPath,
				undefined,
				undefined,
				true,
			),
			evaluateAsync,
		);
		this.publishInitializedSections();
		await this.evaluateAllIntoAsync(evaluateAsync);
		if (this.allSectionsEntered)
			await this.enterAllSectionsAsync(evaluateAsync);
		else if (this.activeSectionUuid)
			await this.enterSectionAsync(this.activeSectionUuid, evaluateAsync);
		else await this.enterFirstScreenAsync(evaluateAsync);
	}

	/** FormEntryActivityUIController.showNextView stops on EVENT_PROMPT_NEW_REPEAT
	 * before building any widget. Even a question with no case-backed wording
	 * can read cases when WidgetFactory builds its Android app inputs. */
	private firstScreen() {
		const pages = this.formScreens();
		const first = resolveCurrentPage(pages, undefined);
		if (
			first &&
			repeatPromptsBetween(this.repeatPromptPoints(), -1, pages.indexOf(first))
				.length
		)
			return;
		return first;
	}

	private enterFirstScreen(): void {
		const first = this.firstScreen();
		if (first) this.enterScreen(first.path);
	}

	private async enterFirstScreenAsync(
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<void> {
		const first = this.firstScreen();
		if (first) await this.enterScreenAsync(first.path, evaluateAsync);
	}

	private *initializeExpressions(
		expressions: readonly InitializationExpression[],
		calculated: Set<string>,
	): Generator<InitializationRead, void, InitializationValue> {
		for (const { path, type, shared } of expressions) {
			const source = this.dag
				.getExpressions(path)
				.find((entry) => entry.type === type)?.expr;
			const row =
				type === "relevant" ? this.queryConditionRow(path) : undefined;
			if (row !== undefined) {
				// One row's condition, where the change named that row.
				const condition = this.dag
					.getExpressions(row.repeatPath)
					.find((entry) => entry.type === "relevant")?.expr;
				if (condition === undefined) continue;
				const value = yield { source: condition, path };
				if (isAsyncNodesetValues(value))
					throw new Error("Expected a scalar row condition.");
				if (this.initializationStates) {
					const current =
						this.initializationStates[row.repeatPath] ?? DEFAULT_ENGINE_STATE;
					this.initializationStates[row.repeatPath] = {
						...current,
						rowConditions: Array.from(
							{ length: this.instance.getRepeatCount(row.repeatPath) },
							(_, index) =>
								index === row.index
									? toBoolean(value)
									: (current.rowConditions?.[index] ?? true),
						),
					};
				}
				calculated.add(`${path}:${type}`);
				continue;
			}
			const field = this.findField(path);
			if (source === undefined) continue;
			if (field === undefined) {
				if (
					(type === "calculate" && this.instance.hasCountCarrier(path)) ||
					this.expressions.deviceProgram()?.rules.has(stripIndices(path))
				) {
					const initialized =
						type === "calculate" ? this.generatedRepeatCaseId(path) : undefined;
					const value = initialized ?? (yield { source, path });
					if (isAsyncNodesetValues(value))
						throw new Error("Expected a scalar generated value.");
					if (type === "relevant")
						this.instance.setGeneratedRelevance(path, toBoolean(value));
					else this.storeGeneratedCalculation(path, value);
					calculated.add(`${path}:${type}`);
				}
				continue;
			}
			if (type === "relevant" && this.isQueryRepeatPath(path)) {
				// A query repeat's condition belongs to each of its rows.
				const rowConditions: boolean[] = [];
				for (
					let index = 0;
					index < this.instance.getRepeatCount(path);
					index++
				) {
					const value = yield { source, path: `${path}[${index}]` };
					if (isAsyncNodesetValues(value))
						throw new Error("Expected a scalar row condition.");
					rowConditions.push(toBoolean(value));
				}
				if (this.initializationStates)
					this.initializationStates[path] = {
						...(this.initializationStates[path] ?? DEFAULT_ENGINE_STATE),
						rowConditions,
					};
				calculated.add(`${path}:${type}`);
				continue;
			}
			const value = yield { source, path };
			if (isAsyncNodesetValues(value))
				throw new Error("Expected a scalar initialization value.");
			for (const target of shared?.targets ?? [path]) {
				const targetField = target === path ? field : this.findField(target);
				if (!targetField) continue;
				if (type === "calculate")
					this.storeCalculatedValue(targetField, target, value);
				else if (this.initializationStates)
					this.initializationStates[target] = {
						...(this.initializationStates[target] ?? DEFAULT_ENGINE_STATE),
						...(type === "required"
							? this.projectRequired(targetField, toBoolean(value))
							: { visible: toBoolean(value) }),
					};
				calculated.add(`${target}:${type}`);
			}
		}
	}

	private initializeModel(
		tree: readonly FieldTreeNode[],
		prefix = this.rootPath,
		insertedPath?: string,
	): void {
		if (this.asyncRuntime) return;
		if (prefix === this.rootPath) {
			this.pendingSectionRepeats.clear();
			this.repeatInsertRefusals.clear();
			this.activeSectionUuid = undefined;
			this.activeScreenPath = undefined;
			this.allSectionsEntered = false;
		}
		this.runInitialization(
			this.initializeScope(tree, prefix, insertedPath),
			prefix === this.rootPath,
		);
	}

	private runInitialization<T>(
		steps: Generator<InitializationRead, T, InitializationValue>,
		fresh = false,
	): T {
		this.initializationStates = fresh ? {} : { ...this.store.getState() };
		try {
			let step = steps.next();
			while (!step.done) {
				const { source, path, nodeset, carrier } = step.value;
				this.initializationContext = carrier;
				const context = this.createEvalContext(path);
				if (nodeset) {
					const result = evaluateRuntime(source, context);
					step = steps.next(
						isXPathNodeSet(result)
							? {
									kind: "nodeset-values",
									values: result.nodes.map((node) =>
										xpathToString(node.value()),
									),
								}
							: unpackXPathRuntimeValue(result),
					);
				} else step = steps.next(evaluate(source, context));
			}
			return step.value;
		} finally {
			this.lastInitializationStates = this.initializationStates;
			this.initializationStates = undefined;
			this.initializationContext = undefined;
		}
	}

	private async initializeModelAsync(
		tree: readonly FieldTreeNode[],
		evaluateAsync: FormEngineAsyncEvaluator,
		prefix = this.rootPath,
		insertedPath?: string,
	): Promise<void> {
		if (prefix === this.rootPath) {
			this.pendingSectionRepeats.clear();
			this.repeatInsertRefusals.clear();
			this.activeSectionUuid = undefined;
			this.activeScreenPath = undefined;
			this.allSectionsEntered = false;
		}
		await this.runInitializationAsync(
			this.initializeScope(tree, prefix, insertedPath),
			evaluateAsync,
			prefix === this.rootPath,
		);
	}

	private async runInitializationAsync<T>(
		steps: Generator<InitializationRead, T, InitializationValue>,
		evaluateAsync: FormEngineAsyncEvaluator,
		fresh = false,
	): Promise<T> {
		this.initializationStates = fresh ? {} : { ...this.store.getState() };
		try {
			let step = steps.next();
			while (!step.done) {
				const { source, path, nodeset, carrier } = step.value;
				this.initializationContext = carrier;
				step = steps.next(
					nodeset
						? await evaluateAsync(source, path, "nodeset-values-or-scalar")
						: await evaluateAsync(source, path),
				);
			}
			return step.value;
		} finally {
			this.lastInitializationStates = this.initializationStates;
			this.initializationStates = undefined;
			this.initializationContext = undefined;
		}
	}

	// ── Private: lookup-carrier evaluation ───────────────────────────

	/** Whether any field in the active tree carries a lookup-backed
	 *  options source — the signal the controller uses to decide if a
	 *  late-arriving lookup snapshot warrants a rebuild. */
	usesLookupData(): boolean {
		let found = false;
		const walk = (nodes: FieldTreeNode[]): void => {
			for (const node of nodes) {
				const f = node.field;
				if (
					(f.kind === "single_select" || f.kind === "multi_select") &&
					(f.optionsSource.kind === "lookup" ||
						choiceSourceExpressions(f.optionsSource).some(
							(expression) => !expressionLookupsCovered(expression, undefined),
						))
				) {
					found = true;
					return;
				}
				if (node.children) walk(node.children);
				if (found) return;
			}
		};
		walk(this.tree);
		return found;
	}

	/** Whether this engine captured a lookup snapshot at construction. */
	hasLookupData(): boolean {
		return this.lookupData !== null;
	}

	/** Does the CAPTURED snapshot cover every lookup identity this
	 *  form's carriers reference? False when none was captured or when
	 *  a validly committed edit outran the captured referenced set —
	 *  the controller's rebuild-on-arrival heal keys on it, so ordinary
	 *  data refreshes (covered) preserve per-form-session stability
	 *  while an identity gap rebuilds the moment fresh data lands. */
	lookupDataCoversForm(): boolean {
		const data = this.lookupData ?? undefined;
		if (!formLogicLookupsCovered(this.printDoc, this.inputFormUuid, data))
			return false;
		let covered = true;
		const walk = (nodes: FieldTreeNode[]): void => {
			for (const node of nodes) {
				const f = node.field;
				if (
					(f.kind === "single_select" || f.kind === "multi_select") &&
					((f.optionsSource.kind === "lookup" &&
						!lookupOptionsSourceCovered(
							f.optionsSource,
							data,
							f.optionsSource.sortColumnId,
						)) ||
						choiceSourceExpressions(f.optionsSource).some(
							(expression) => !expressionLookupsCovered(expression, data),
						))
				) {
					covered = false;
					return;
				}
				if (node.children) walk(node.children);
				if (!covered) return;
			}
		};
		walk(this.tree);
		return covered;
	}

	/** `undefined` while the captured snapshot doesn't cover this
	 *  source's identities — no snapshot at all, or a validly committed
	 *  edit referencing a table/column the snapshot predates. Both are
	 *  the typed loading state the renderer presents; the controller's
	 *  coverage-keyed rebuild resolves them when fresh data arrives.
	 *  Only a COVERED snapshot evaluates, so `lookupChoicesFromNodeset`'s
	 *  identity throws stay a genuine validation-bypass surface. */
	private caseChoiceDataCovered(source: DeviceCaseOptionsSource): boolean {
		return (
			source.kind === "available-cases" ||
			source.filter === undefined ||
			predicateLookupsCovered(source.filter, this.lookupData ?? undefined)
		);
	}

	private choiceContext(path: string) {
		const field = this.findField(path);
		if (field === undefined)
			throw new Error(`The choice question at ${path} no longer exists.`);
		return this.expressions.context({
			entity: "field",
			uuid: field.uuid,
			slot: "lookup_options_source",
		});
	}

	/**
	 * The bindings a choice list's filter prints with: form logic's own, but
	 * with each answer read relative to the question. Itemset predicates
	 * change the context to a candidate row, so an earlier answer stays
	 * anchored on the question's own repeat iteration through `current()`.
	 */
	private choiceBindings(questionPath: string): WireTermBindings {
		const from = stripIndices(questionPath).split("/").filter(Boolean);
		const fieldReference = (path: string) => {
			const to = path.split("/").filter(Boolean);
			let shared = 0;
			while (
				shared < from.length &&
				shared < to.length &&
				from[shared] === to[shared]
			)
				shared++;
			const steps = [
				...Array.from({ length: from.length - shared }, () => w.parent()),
				...to.slice(shared).map((name) => w.step(name)),
			];
			return w.current(steps.length === 0 ? [w.self()] : steps);
		};
		const session = formSessionBindings(this.printDoc, this.inputFormUuid);
		return {
			formFields: new Map(
				[...this.fieldPathsByUuid()].map(([uuid, path]) => [
					uuid,
					fieldReference(path),
				]),
			),
			datumId: session.datumId,
			formCaseProperty: this.formCaseProperty(session.formCaseProperty),
			workerProperty: this.workerProperty,
			userPropertySlugs: previewUserPropertySlugMap(
				previewSessionValues(this.previewIdentity, this.device),
			),
		};
	}

	private caseChoiceQuery(
		source: DeviceCaseOptionsSource,
		questionPath: string,
	): string {
		return serializeWire(
			source.kind === "available-cases"
				? availableCasesNodeset(source)
				: caseOptionsNodeset(
						source,
						this.choiceContext(questionPath),
						{
							...this.choiceBindings(questionPath),
							...(this.lookupData && {
								lookup: {
									naming: this.lookupData.naming,
									instanceScope: "xform" as const,
								},
							}),
						},
						this.expressions.projection,
					),
			{ target: "preview" },
		).text;
	}

	private caseChoicesForIds(
		source: DeviceCaseOptionsSource,
		ids: readonly string[],
	): readonly LookupChoice[] {
		const labelPath = emitCasePropertyWirePath(
			source.labelProperty ?? "case_name",
		);
		const sortPath =
			source.sortProperty === undefined
				? undefined
				: emitCasePropertyWirePath(source.sortProperty);
		const choices = ids.map((value) => {
			const node = this.choiceCaseNodes.get(value);
			if (!node)
				throw new Error(
					`Case choice ${value} is missing from the captured case database.`,
				);
			const readText = (path: string) => {
				const leaf = path.startsWith("@")
					? node.attributes(path.slice(1))[0]
					: node.children(path)[0];
				return xpathToString(leaf?.value() ?? "");
			};
			return {
				choice: { key: value, value, label: readText(labelPath) },
				sortText: sortPath === undefined ? "" : readText(sortPath),
			};
		});
		if (sortPath !== undefined)
			choices.sort((a, b) =>
				a.sortText < b.sortText ? -1 : a.sortText > b.sortText ? 1 : 0,
			);
		return choices.map(({ choice }) => choice);
	}

	private computeCaseChoices(
		source: DeviceCaseOptionsSource,
		ctx: EvalContext,
	): readonly LookupChoice[] | undefined {
		if (!this.hasCaseSnapshot || !this.caseChoiceDataCovered(source))
			return undefined;
		const result = evaluateRuntime(
			`${this.caseChoiceQuery(source, ctx.contextPath ?? this.rootPath)}/@case_id`,
			ctx,
		);
		if (!isXPathNodeSet(result))
			throw new Error("Case choices did not produce a nodeset.");
		return this.caseChoicesForIds(
			source,
			result.nodes.map((node) => xpathToString(node.value())),
		);
	}

	private async computeCaseChoicesAsync(
		source: DeviceCaseOptionsSource,
		path: string,
		evaluateAsync: FormEngineAsyncEvaluator,
	): Promise<readonly LookupChoice[] | undefined> {
		if (!this.hasCaseSnapshot || !this.caseChoiceDataCovered(source))
			return undefined;
		const result = await evaluateAsync(
			`${this.caseChoiceQuery(source, path)}/@case_id`,
			path,
			"nodeset-values-or-scalar",
		);
		if (
			typeof result !== "object" ||
			result === null ||
			!("kind" in result) ||
			result.kind !== "nodeset-values"
		)
			throw new Error("Case choices did not produce a nodeset.");
		return this.caseChoicesForIds(source, result.values);
	}

	private queriedChoices(source: QueriedOptionsSource, field: Uuid) {
		const data = this.lookupData ?? undefined;
		if (
			choiceSourceExpressions(source).some(
				(expression) =>
					!expressionLookupsCovered(expression, data) ||
					(!this.hasCaseSnapshot &&
						expressionReadsCaseDatabase(expression, this.printDoc)),
			)
		)
			return undefined;
		const { rows, label, value, sort } = queriedChoicePaths(
			source,
			field,
			this.expressions.lower,
		);
		if (
			source.rows.kind === "table-rows" &&
			data?.rowsByTable.get(source.rows.tableId)?.length === 0
		)
			throw new PreviewDataRefusal({
				kind: "empty-choice-table",
				tableId: source.rows.tableId,
				fieldUuid: field,
			});
		const columns = [source.rowValue, source.rowLabel, source.rowSort].some(
			(read) => read?.kind === "filtered-nodes",
		)
			? undefined
			: choiceTableColumns(source);
		const tableId =
			source.rows.kind === "table-rows" ? source.rows.tableId : undefined;
		const checked = (choices: readonly LookupChoice[]) => {
			if (!tableId || !data) return choices;
			const positions = choices.map((choice) => Number(choice.key));
			const rows = columns
				? checkedChoiceColumns(columns, data, positions, columns.sortColumnId)
						.rows
				: data.rowsByTable.get(tableId);
			if (!rows)
				throw new Error(
					"The signed lookup snapshot is missing the table used by this question.",
				);
			return choices.map((choice, index) => ({
				...choice,
				key: rows[positions[index]].id,
			}));
		};
		return {
			rows,
			checked,
			projection: {
				kind: "choice-rows",
				label,
				value,
				sort,
				...(tableId && { lookupRows: true as const }),
			} as const,
		};
	}

	private computeQueriedChoices(
		source: QueriedOptionsSource,
		field: Uuid,
		ctx: EvalContext,
	) {
		const query = this.queriedChoices(source, field);
		if (!query) return undefined;
		const nodes = evaluateRuntime(query.rows, ctx);
		const reads = projectChoices(nodes, ctx, query.projection);
		let step = reads.next();
		while (!step.done)
			step = reads.next(
				xpathToString(evaluateRuntime(step.value.source, step.value.context)),
			);
		return query.checked(step.value);
	}

	private async computeQueriedChoicesAsync(
		source: QueriedOptionsSource,
		field: Uuid,
		path: string,
		updates: Readonly<EngineStoreState>,
		evaluate: FormEngineAsyncEvaluator,
	) {
		const query = this.queriedChoices(source, field);
		if (!query) return undefined;
		return query.checked(
			await evaluate(query.rows, path, query.projection, updates),
		);
	}

	private computeLookupChoices(
		source: LookupOptionsSource,
		ctx: EvalContext,
	): readonly LookupChoice[] | undefined {
		const data = this.lookupData;
		if (
			data === null ||
			!lookupOptionsSourceCovered(source, data, source.sortColumnId)
		) {
			return undefined;
		}
		const questionPath = ctx.contextPath ?? this.rootPath;
		const nodeset = serializeWire(
			lookupOptionsNodeset(source, {
				target: "preview",
				types: this.choiceContext(questionPath),
				naming: data.naming,
				instanceScope: "xform",
				form: this.expressions.projection,
				bindings: this.choiceBindings(questionPath),
			}),
			{ target: "preview" },
		).text;
		try {
			return lookupChoicesFromNodeset(
				source,
				data,
				evaluateRuntime(nodeset, ctx),
				source.sortColumnId,
			);
		} catch (error) {
			/* A table with no rows refuses this question on a device; the
			 * refusal names it so Preview can say which. */
			if (
				error instanceof PreviewDataRefusal &&
				error.reason.kind === "empty-choice-table"
			) {
				const field = this.findField(questionPath);
				throw new PreviewDataRefusal(
					{
						...error.reason,
						...(field === undefined ? {} : { fieldUuid: field.uuid }),
					},
					error.stage,
				);
			}
			throw error;
		}
	}

	/** uuid → generic path over the live tree, cached per tree identity —
	 *  the `formFields` binding surface lookup filters emit against
	 *  (generic paths; the outer context's rebasing read materializes the
	 *  evaluating node's own instance). */
	private fieldPathsByUuid(): ReadonlyMap<Uuid, string> {
		if (this.fieldPathsCacheTree !== this.tree) {
			const paths = new Map<Uuid, string>();
			this.calendarPathTemplates = [];
			this.androidAppPaths.clear();
			const walk = (nodes: FieldTreeNode[], prefix: string): void => {
				for (const node of nodes) {
					const nodePath = `${prefix}/${node.field.id}`;
					paths.set(node.field.uuid, nodePath);
					if ("androidApp" in node.field && node.field.androidApp)
						this.androidAppPaths.add(nodePath);
					// An Android app replaces the normal picker and its suggested value.
					if (
						(node.field.kind === "date" || node.field.kind === "datetime") &&
						node.field.androidApp === undefined
					)
						this.calendarPathTemplates.push({
							path: nodePath,
							kind: node.field.kind,
						});
					if (node.children) walk(node.children, nodePath);
				}
			};
			walk(this.tree, this.rootPath);
			this.fieldPathsCache = paths;
			this.fieldPathsCacheTree = this.tree;
		}
		return this.fieldPathsCache;
	}

	private findField(path: string): Field | undefined {
		return this.findTreeNode(path)?.field;
	}

	/**
	 * The case-scalar guard a question's constraint carries on the device: a
	 * visible question a basic case write reads as a case name (`reject`) or
	 * an external id (`allow`). A Hidden Value source takes no constraint, so
	 * it has none here either.
	 */
	private scalarTextGuardOf(
		field: Field | undefined,
		guards: Readonly<Record<string, CaseScalarTextGuard>> = this
			.scalarTextGuards,
	): CaseScalarTextGuard | undefined {
		if (field === undefined || !caseScalarTextGuardIsChecked(field.kind))
			return undefined;
		return Object.hasOwn(guards, field.uuid) ? guards[field.uuid] : undefined;
	}

	/**
	 * Adopt the input's guards and required case-name questions. Retain the
	 * authored required state so moving the case name restores the field's
	 * own rule, including one that has changed as the worker answers.
	 */
	private adoptCaseQuestionRules(input: FormEngineInput): string[] {
		const previous = this.scalarTextGuards;
		const next = input.caseScalarTextGuards ?? {};
		this.scalarTextGuards = next;
		const previousNames = this.caseCreateNames;
		this.caseCreateNames = input.caseCreateNames ?? new Set();
		const sameNames =
			previousNames.size === this.caseCreateNames.size &&
			[...previousNames].every((uuid) => this.caseCreateNames.has(uuid));
		const guardKeys = new Set([...Object.keys(previous), ...Object.keys(next)]);
		if (
			sameNames &&
			[...guardKeys].every((uuid) => previous[uuid] === next[uuid])
		)
			return [];
		const updates: EngineStoreState = {};
		for (const [path, state] of Object.entries(this.store.getState())) {
			const field = this.findField(path);
			if (field === undefined) continue;
			const changedName =
				field.kind !== "hidden" &&
				previousNames.has(field.uuid) !== this.caseCreateNames.has(field.uuid);
			if (
				!changedName &&
				this.scalarTextGuardOf(field, previous) ===
					this.scalarTextGuardOf(field, next)
			)
				continue;
			const reprojected = changedName
				? this.reprojectRequired(field, state)
				: state;
			if (changedName) updates[path] = reprojected;
			if (state.touched) this.validateAndCollect(path, reprojected, updates);
			else this.evaluateValidationAndCollect(path, reprojected, updates);
		}
		const changedPaths = Object.keys(updates);
		if (changedPaths.length > 0) this.store.setState(updates);
		return changedPaths;
	}

	/** Locate the tree node a concrete OR generic path addresses —
	 *  instance indices are stripped on both sides before comparing. */
	private findTreeNode(
		path: string,
		tree?: FieldTreeNode[],
		prefix = this.rootPath,
	): FieldTreeNode | undefined {
		const target = stripIndices(path);
		for (const node of tree ?? this.tree) {
			const f = node.field;
			const fPath = `${prefix}/${f.id}`;
			if (stripIndices(fPath) === target) return node;
			if (node.children) {
				const childPrefix = f.kind === "repeat" ? `${fPath}[0]` : fPath;
				const found = this.findTreeNode(path, node.children, childPrefix);
				if (found) return found;
			}
		}
		return undefined;
	}
}

// ── Submission-mutation helpers ──────────────────────────────────────

/** The one sentence a clock that isn't a clock gets, wherever it appears. */
function clockShapeMessage(clock: string, language?: LanguageTag): string {
	return runtimeMessage(language, "time", { value: clock });
}

/**
 * What to tell someone whose date-and-time answer isn't one yet.
 *
 * A datetime is edited as two halves and stored as one string, so the
 * string can be incomplete in two different ways and the person needs to
 * hear which. Quoting the whole value would put the join's own spelling
 * (`T09:15:00.000-04:00`) in front of them — internal punctuation they
 * never typed, about a field they can see is simply missing its date.
 */
function datetimeShapeMessage(value: string, language?: LanguageTag): string {
	const separator = value.indexOf("T");
	const datePart = separator === -1 ? value : value.slice(0, separator);
	const clock = separator === -1 ? "" : value.slice(separator + 1);
	if (clock !== "" && !isReadableTemporalValue("time", clock)) {
		return clockShapeMessage(clock, language);
	}
	if (clock === "") return runtimeMessage(language, "missingTime");
	if (datePart === "") return runtimeMessage(language, "missingDate");
	return runtimeMessage(language, "dateTime", { value });
}

/** Triggerables in bind order within each dependency layer, then on-demand reads. */
type EvaluationPhase =
	| InitializationExpression["type"]
	| "presentation"
	| "validation"
	| "compare-choices"
	| "compared"
	| "caption"
	| "invitation";

function inPhase(type: string, phase: EvaluationPhase): boolean {
	if (phase === "caption" || phase === "invitation") return type === "output";
	if (phase === "compare-choices") return type === "choices";
	if (phase !== "presentation" && phase !== "compared") return type === phase;
	return type === "output" || type === "choices" || type === "validation";
}

function booleanListsEqual(
	left: readonly boolean[],
	right: readonly boolean[] | undefined,
): boolean {
	return (
		right !== undefined &&
		left.length === right.length &&
		left.every((value, index) => value === right[index])
	);
}

function withInsertRefusal(
	state: FieldState,
	insertRefusal: SetvalueRefusalDetails | undefined,
): FieldState {
	if (insertRefusal !== undefined) return { ...state, insertRefusal };
	if (state.insertRefusal === undefined) return state;
	const { insertRefusal: _cleared, ...rest } = state;
	return rest;
}
