import {
	appendedRootCaseOperations,
	planFormCaseWire,
} from "@/lib/commcare/casePlacementPlan";
import {
	CASE_TYPE_REGEX,
	MAX_CASE_INDEX_IDENTIFIER_LENGTH,
	MAX_CASE_TYPE_LENGTH,
} from "@/lib/commcare/constants";
import { inertLookupWireNaming } from "@/lib/commcare/lookup/naming";
import {
	caseCreateNameMissingMessage,
	ownCaseOperationFindings,
} from "@/lib/commcare/ownCaseOperationFindings";
import {
	isManagedSelectedCasePlacement,
	placementIneligibility,
	planPlacements,
} from "@/lib/commcare/placement";
import {
	findOnDeviceDateAddIssue,
	type OnDeviceDateAddIssue,
} from "@/lib/commcare/validator/onDeviceCompatibility";
import { rethrowWorkStop } from "@/lib/commcare/workMeter";
import { formNodeProjection } from "@/lib/commcare/xpath/formNodeProjection";
import { w } from "@/lib/commcare/xpath/wire/builders";
import { toWire } from "@/lib/commcare/xpath/wire/fromExpression";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import {
	analyzeCaseOperationTargetOrder,
	caseOperationDependencyUuids,
	caseOperationsInSubmissionOrder,
	caseOperationWireOrderViolations,
	sameCaseOperationTargetIdentity,
} from "@/lib/doc/caseOperationOrder";
import {
	type BlueprintDoc,
	CASE_FACET_OF_ONLY_IF_CHANGED,
	CASE_LOADING_FORM_TYPES,
	CASE_OPERATION_IDENTIFIER_FORMAT_MESSAGE,
	CASE_OPERATION_LINK_IDENTIFIER_FORMAT_MESSAGE,
	CASE_OPERATION_PROPERTY_FORMAT_MESSAGE,
	type CaseChangeField,
	type CaseFacetOnlyIfChanged,
	type CaseOperation,
	type CaseOperationWrite,
	type CasePlacement,
	type CasePropertyDataType,
	type CaseTarget,
	type CaseWriteVia,
	caseCreateHasNoManagedIdentity,
	caseDataTypeForFieldKind,
	caseLinkUsesLookup,
	caseOperationRunsPerSelectedCase,
	casePropertyNameFitsHqSubmission,
	caseSelectionCardinality,
	caseTypeChoiceRunConditionReason,
	caseWriteKeyOf,
	concreteCasePropertyWriterTypes,
	effectiveCaseTypes,
	type Form,
	fixedCaseTypeOf,
	formFieldCanKeyCreate,
	formFieldCorrelatesWithCreate,
	formFieldSharesCreateKey,
	formSelectsSeveralCases,
	HQ_CASE_PROPERTY_NAME_LENGTH_MESSAGE,
	hasUpdateOnlyCaseFacets,
	heldOnlyCaseWriteNameSentence,
	isAdvancedCaseIndexIdentifier,
	isCaseOperationIdentifier,
	isCaseOperationLinkIdentifier,
	isCaseOperationProperty,
	isDeviceOnlySavedCaseUpdateProperty,
	isFacetWriteThroughIndex,
	isHeldOnlyCaseWriteName,
	isParentUserWritePath,
	isReservedCaseOperationWrite,
	isSavedCasePropertySharingMetadata,
	isStandardCaseListProperty,
	isWritableStandardCaseOperationProperty,
	isWritableStandardCaseProperty,
	laterOwnerIneligibility,
	linkKeepsNativeIndex,
	linkRequiresTypeGuard,
	MAX_CASE_SCALAR_TEXT_LENGTH,
	type Module,
	operationCanReadFormField,
	operationCaseType,
	operationSavesOnlyChanged,
	operationTarget,
	orderedCaseOperations,
	parentUserWriteCaseTypes,
	placementIneligibilitySentence,
	prepareCaseScalarTextValue,
	prepareNativeCaseScalarTextValue,
	RESERVED_CASE_OPERATION_TYPES,
	sameCaseWriteKey,
	type TargetedCaseOperation,
	targetsCaseIdWithoutTypeAssertion,
	USERCASE_CASE_TYPE,
	type Uuid,
} from "@/lib/domain";
import {
	chainLoadOfTarget,
	entryOperationCaseType,
	formCaseSelections,
	menuEmittedAdvanced,
} from "@/lib/domain/advancedEntryDatums";
import { documentAnswerBy, partAnswer } from "@/lib/domain/answers";
import {
	basicOwnExternalIdDayValue,
	caseSlotFacts,
	externalIdCalendarDayField,
	isKeyedRootCreate,
	isWorkerRecordUpdate,
	retainedExternalIdDayRead,
} from "@/lib/domain/basicCaseSlots";
import { CASE_CLAIM_CASE_TYPE } from "@/lib/domain/caseClaim";
import {
	automaticCarriedTypes,
	caseEntryTypes,
	caseLinkEntriesOf,
	directLinkEffects,
	savedWriteTypesDependOnLayout,
} from "@/lib/domain/caseLinkOwners";
import { NUMERIC_DATA_TYPES } from "@/lib/domain/casePropertyTypes";
import {
	possibleCaseOperationWriteTypes,
	preservesAuthoredCreateType,
	severalTypesOfBlockWrites,
	textHeldBesideNumber,
	textHoldDeclaration,
} from "@/lib/domain/caseTypeFormula";
import {
	casePropertyIn,
	casePropertyOf,
	caseTypeIn,
} from "@/lib/domain/caseTypes";
import {
	openingDayNeedsSlotCheck,
	slotTypeErrors,
} from "@/lib/domain/caseWriteMark";
import {
	caseWriteCalendarDayRead,
	caseWriteValueField,
	isCaseWriteConnection,
	isLinkedRecordWritePath,
} from "@/lib/domain/caseWriteViews";
import {
	activeRowScope,
	type ExpressionContext,
	formExpressionFacts,
	slotContext,
} from "@/lib/domain/expression/context";
import { formNodeGraph } from "@/lib/domain/expression/formNodes";
import {
	dayProperties,
	directHiddenDayWriter,
	inferExpressionTypes,
} from "@/lib/domain/expression/inference";
import { scalarRepeatPathFrom } from "@/lib/domain/expression/openingRepeat";
import { resolveRelationDestination } from "@/lib/domain/expression/relationDestination";
import { textWritesHeldBesideNumber } from "@/lib/domain/expression/textHeldBesideNumber";
import {
	checkExpression,
	expressionContextAtPath,
} from "@/lib/domain/expression/typeChecker";
import type {
	Expression,
	FormExpressionSlotRef,
	Term,
} from "@/lib/domain/expression/types";
import {
	walkExpression,
	walkExpressionNodes,
	walkExpressionTerms,
} from "@/lib/domain/expression/walk";
import { keepsHiddenClock } from "@/lib/domain/fieldValueType";
import { fixedRetypeGuardType, operationGuardKinds } from "@/lib/domain/forms";
import {
	caseOperationIdNameProblem,
	caseOperationLinkNameProblem,
	caseOperationNameSentence,
	freeCaseOperationName,
} from "@/lib/domain/questionId";
import { expressionSlotValues } from "@/lib/domain/referenceSlots";
import {
	generatedCaseTypes,
	saveToCaseActions,
} from "@/lib/domain/saveToCaseActions";
import {
	CASE_OPENED_DAY_PROPERTY,
	WRITABLE_STANDARD_CASE_PROPERTY_WORDS,
} from "@/lib/domain/standardCaseProperties";
import { formSubmissionLayout } from "@/lib/domain/submissionLayout";
import { workerRecordWriteNameAllowed } from "@/lib/domain/usercase";
import { addressesWorkerRecord } from "@/lib/domain/workerRecordRequirements";
import { guardTypeExpressionHasCheck } from "@/lib/domain/workerRecordTarget";
import {
	entryDatumIdResolver,
	entryDatumIds,
	formLinkProjectionContext,
} from "../../formLinkProjection";
import { type ValidationError, validationError } from "../errors";
import { withFormChildren } from "../formLogicFindings";
import { checkErrorDetails, type LookupTypeIndex } from "../lookupTypeContext";

interface OperationFieldContext {
	readonly dataType: ReturnType<typeof caseDataTypeForFieldKind>;
	readonly repeat: Uuid | undefined;
	/** Repeat ancestry, outermost first. Root fields carry `[]`. */
	readonly repeatPath: readonly Uuid[];
	readonly kind: string;
}

interface OperationRuleContext {
	readonly doc: BlueprintDoc;
	readonly form: Form;
	readonly module: Module;
	readonly formUuid: Uuid;
	readonly moduleUuid: Uuid;
	readonly fields: ReadonlyMap<Uuid, OperationFieldContext>;
	readonly caseTypes: ReturnType<typeof effectiveCaseTypes>;
	readonly caseTypesByName: ReadonlyMap<
		string,
		ReturnType<typeof effectiveCaseTypes>[number]
	>;
	/** A follow-up or close form always receives a selected case before the
	 * XForm opens. Whether CommCare hoists that selection ahead of the module's
	 * form menu is only a navigation-order concern. */
	readonly sessionCaseAvailable: boolean;
	readonly writerTypes: ReturnType<typeof concreteCasePropertyWriterTypes>;
	readonly lookupTables?: LookupTypeIndex;
}

/** The reasons the worker's record rule (`workerRecordFindings`) gives, in
 *  `CASE_OPERATION_TARGET_INVALID`'s `details.reason`. */
export type WorkerRecordReason = "worker-record-type" | "worker-record-facet";

/** The reasons `CASE_OPERATION_TARGET_INVALID` gives in `details.reason`:
 *  the worker's record rule's, a create keyed by an answer that is no key
 *  (`create-key`), a case id that is a blank literal (`blank-target`), and a
 *  case id expression that reads a create's id (`id-of-target`). */
export type TargetInvalidReason =
	| WorkerRecordReason
	| "create-key"
	| "blank-target"
	| "before-managed-create"
	| "id-of-target";

/** The reasons `CASE_WRITE_DUPLICATE_PROPERTY` gives in `details.reason`: a
 *  property one operation writes twice (`validateWrites`), or one a
 *  registration's own arm writes that another operation writes on the own
 *  case before the case is created (`ownCaseIndependenceFindings`). */
export type CaseWriteDuplicateReason = "operation" | "own-case";

/** The reasons `CASE_OPERATION_RESERVED_PROPERTY` gives in `details.reason`:
 *  a name CommCare keeps for a case's own information that the reading did
 *  not mark (`held-only`, `isHeldOnlyCaseWriteName`), or one of the change's
 *  own facets (`facet`). */
export type ReservedPropertyReason = "held-only" | "facet";

/** The reasons `CASE_OPERATION_TARGET_TYPE_MISMATCH` gives in `details.reason`:
 *  `type-change` where the type the case holds there is one a change of the
 *  form gave it, or may have (a retype, a create of a case that may exist);
 *  `declared-type` where an operation or a link names a case by a type other
 *  than the one it came into the form with (its menu's, its create's, or the
 *  type another change names it by), with no type change behind it
 *  (`CaseOperationTargetTypeOrderViolation.retyped`). */
export type TargetTypeMismatchReason = "type-change" | "declared-type";

/** The reasons `CASE_OPERATION_LINK_INVALID` gives in `details.reason`. */
export type LinkInvalidReason =
	| "format"
	| "too-long"
	| "duplicate"
	| "name"
	| "target-kind"
	| "shared-lookup"
	| "relationship-question"
	| "self-link";

/** The reasons `CASE_OPERATION_SESSION_UNAVAILABLE` gives in
 *  `details.reason`: the operation's own target is the case a menu chooses,
 *  a link's target is, or an expression of the operation reads that case. */
export type SessionUnavailableReason = "target" | "link-target" | "case-read";

// Every form sees the same effective catalog. Preserve the operation rule's
// last declaration on a repeated type name while checking a candidate.
const operationCaseTypes = partAnswer(
	"operation case types by name",
	(caseTypes: ReturnType<typeof effectiveCaseTypes>) =>
		new Map(caseTypes.map((caseType) => [caseType.name, caseType])),
);

function operationProperty(
	ctx: OperationRuleContext,
	caseType: string,
	property: string,
) {
	const type = ctx.caseTypesByName.get(caseType);
	return type && casePropertyOf(type, property);
}

function operationRuleContext(
	doc: BlueprintDoc,
	form: Form,
	module: Module,
	formUuid: Uuid,
	moduleUuid: Uuid,
	lookupTables?: LookupTypeIndex,
): OperationRuleContext {
	const caseTypes = effectiveCaseTypes(doc);
	const fields = collectFormFields(doc, formUuid);
	return {
		doc,
		form,
		module,
		formUuid,
		moduleUuid,
		fields,
		caseTypes,
		caseTypesByName: operationCaseTypes(caseTypes),
		sessionCaseAvailable:
			module.caseType !== undefined && CASE_LOADING_FORM_TYPES.has(form.type),
		writerTypes: concreteCasePropertyWriterTypes(doc),
		lookupTables,
	};
}

/** The one XForm keeps its expression slots. An entry that puts another case
 * type into a slot must also admit those writes on the record that receives them. */
export function sharedEntryWriteFindings(
	doc: BlueprintDoc,
	entry: Form,
	menuUuid: Uuid,
	lookupTables?: LookupTypeIndex,
): ValidationError[] {
	const shared = entry.shadowOf;
	const parent = shared && doc.forms[shared.form];
	if (!parent || parent.shadowOf) return [];
	return entryWriteFindings(doc, parent, entry, () =>
		operationRuleContext(
			doc,
			entry,
			doc.modules[menuUuid],
			parent.uuid,
			menuUuid,
			lookupTables,
		),
	);
}

/** An Advanced action uses the opening ID directly. The same target in
 * Save to Case can have a type filter. Use the actual plan even before
 * publish has recorded a placement in the document. */
function placedOperations(
	operations: readonly CaseOperation[],
	placements: ReturnType<typeof planPlacements>["placements"],
): CaseOperation[] {
	return operations.map((op) => {
		const placement = placements.get(op.uuid)?.placement;
		return placement && placement !== op.placement ? { ...op, placement } : op;
	});
}

/** On either the original form or a shared entry an automatic choice
 * checks that the ID exists. Its label cannot protect a worker record
 * or prevent another case from becoming one. Only direct targets take
 * the chosen ID without a further case type check. */
function entryWriteFindings(
	doc: BlueprintDoc,
	parent: Form,
	entry: Form,
	context: () => OperationRuleContext,
	operations = placedOperations(
		orderedCaseOperations(parent),
		planPlacements(doc, parent.uuid).placements,
	),
): ValidationError[] {
	const choices = caseEntryTypes(doc, parent.uuid, entry.uuid, operations);
	const changed = operations.flatMap((op) => {
		const declared = operationCaseType(doc, parent.uuid, op);
		const types = new Set<string>();
		if (entry.shadowOf) {
			const label = entryOperationCaseType(doc, entry.uuid, op);
			if (label !== undefined && label !== declared) types.add(label);
		}
		for (const type of choices.get(op.uuid) ?? [])
			if ((type === USERCASE_CASE_TYPE) !== (declared === USERCASE_CASE_TYPE))
				types.add(type);
		return types.size ? [{ op, declared, types }] : [];
	});
	if (!changed.length) return [];
	const ctx = context();
	const errors: ValidationError[] = [];
	for (const { op, declared, types } of changed) {
		const worker = types.has(USERCASE_CASE_TYPE);
		if (worker || declared === USERCASE_CASE_TYPE) {
			const placements = planPlacements(doc, parent.uuid).placements;
			const block = placements.get(op.uuid);
			if (block?.placement.kind === "save-to-case" && !block.sharesWith) {
				const target = op.target;
				const { implicitType, guardCaseType } = generatedCaseTypes(
					op,
					parent.type,
					declared,
					{
						severalOwn: caseSlotFacts(doc, parent.uuid).severalCases,
						sharesClose: placements.get("own-close")?.sharesWith === op.uuid,
						producer:
							target?.kind === "op"
								? operations.find(({ uuid }) => uuid === target.opUuid)
								: undefined,
						severalTypes: analyzeCaseOperationTargetOrder(
							doc,
							parent.uuid,
							operations,
							placements,
						).directTargetTypes.has(op.uuid),
					},
				);
				if (implicitType !== undefined || guardCaseType !== undefined)
					errors.push(
						opError(
							ctx,
							op,
							"CASE_OPERATION_TARGET_INVALID",
							worker
								? `“${entry.name}” would change the worker record’s case type. You can choose a case with the type this change expects.`
								: `“${entry.name}” would turn the selected case into a worker record. You can choose a worker record for this change.`,
						),
					);
			}
		}
		if (worker && op.action === "own") {
			validateOwnWorkerFacets(ctx, op, errors);
			if (entry.type === "close")
				errors.push(
					opError(
						ctx,
						op,
						"CASE_OPERATION_TARGET_INVALID",
						`“${entry.name}” opens the worker’s own record. You can save worker details or choose a record this form can close.`,
					),
				);
		} else if (worker && op.action !== "own") {
			errors.push(
				...workerRecordFindings(ctx, [
					{
						...op,
						caseType: USERCASE_CASE_TYPE,
						target: { kind: "worker-record" },
					},
				]),
			);
		}
		for (const actual of types)
			validateWrites(
				ctx,
				op,
				op.retype ?? actual,
				actual === USERCASE_CASE_TYPE,
				errors,
			);
	}
	return errors.map((finding) => ({
		...finding,
		location: {
			...finding.location,
			formUuid: entry.uuid,
			formName: entry.name,
		},
	}));
}

/** Each operation's planned placement, as the submitted layout reads it. */
function submittedPlacements(
	operations: readonly CaseOperation[],
	placements: ReturnType<typeof planPlacements>["placements"],
): ReadonlyMap<Uuid, CasePlacement> {
	return new Map(
		operations.flatMap(({ uuid }) => {
			const placement = placements.get(uuid)?.placement;
			return placement === undefined ? [] : [[uuid, placement] as const];
		}),
	);
}

export function validateCaseOperations(
	doc: BlueprintDoc,
	formUuid: Uuid,
	moduleUuid: Uuid,
	lookupTables?: LookupTypeIndex,
): ValidationError[] {
	const form = doc.forms[formUuid];
	const module = doc.modules[moduleUuid];
	const operations = orderedCaseOperations(form);
	const ownFindings = ownCaseOperationFindings({
		form,
		formUuid,
		moduleUuid,
		moduleName: module.name,
		caseType: module.caseType,
	});
	const positions = new Set<Uuid>();
	// Position checks need submitted order and the enclosing repeat, even
	// when an ID in that tree cannot yet be used as an XForm element name.
	const { children } = formSubmissionLayout(doc, formUuid);
	const caseChangeLocations = new Map<
		Uuid,
		{ field: CaseChangeField; repeat: Uuid | undefined }
	>();
	const walkPositions = (parent: Uuid, repeat: Uuid | undefined) => {
		for (const uuid of children.get(parent) ?? []) {
			const field = doc.fields[uuid];
			if (field === undefined) continue;
			if (field.kind === "case_change")
				caseChangeLocations.set(uuid, { field, repeat });
			walkPositions(uuid, field.kind === "repeat" ? uuid : repeat);
		}
	};
	walkPositions(formUuid, undefined);
	if (operations.length === 0 && caseChangeLocations.size === 0)
		return ownFindings;
	const positioned = new Set(
		[...caseChangeLocations.values()].map(({ field }) => field.operationUuid),
	);
	const placements = planPlacements(doc, formUuid).placements;
	let appendedRoot: readonly Uuid[] | undefined;
	const needsSubmittedOrder =
		positioned.size > 0 ||
		operations.some(
			(op) =>
				op.action === "create" &&
				op.target.kind === "new" &&
				(op.target.idFrom !== undefined || op.target.expr !== undefined),
		);
	if (needsSubmittedOrder) {
		try {
			appendedRoot = appendedRootCaseOperations(
				doc,
				formUuid,
				operations,
				planFormCaseWire(doc, formUuid),
				placements,
			);
		} catch (error) {
			rethrowWorkStop(error);
			// Invalid operations still go through the validator's own findings.
		}
	}
	const byUuid = new Map(
		operations.map((operation) => [operation.uuid, operation]),
	);
	for (const [uuid, { field, repeat }] of caseChangeLocations) {
		const operation = byUuid.get(field.operationUuid);
		const invalid =
			operation === undefined
				? {
						reason: "missing-operation",
						message: "Choose a case change from this form.",
					}
				: positions.has(field.operationUuid)
					? {
							reason: "duplicate-position",
							message: "Keep just one position for this case change.",
						}
					: operation.forEach?.repeat !== repeat
						? {
								reason: "repeat-scope",
								message:
									"Place this case change in the section it repeats over.",
							}
						: operation.action === "own" ||
								isKeyedRootCreate(operation) ||
								operation.condition !== undefined ||
								operationSavesOnlyChanged(operation) ||
								operation.writes?.some((write) => write.via !== undefined)
							? {
									reason: "direct-change",
									message:
										"Choose a direct create, update or close for this position.",
								}
							: caseOperationRunsPerSelectedCase(operation) &&
									caseSelectionCardinality(module) === "multiple"
								? {
										reason: "selected-cases",
										message:
											"Keep the case change that runs for each selected case in the form's case settings.",
									}
								: undefined;
		positions.add(field.operationUuid);
		if (invalid !== undefined)
			ownFindings.push(
				validationError(
					"CASE_CHANGE_POSITION_INVALID",
					"field",
					invalid.message,
					{
						moduleUuid,
						moduleName: module.name,
						formUuid,
						formName: form.name,
						fieldUuid: uuid,
						fieldId: field.id,
					},
					{
						operationUuid: field.operationUuid,
						reason: invalid.reason,
					},
				),
			);
	}
	if (operations.length === 0) return ownFindings;

	const ctx = operationRuleContext(
		doc,
		form,
		module,
		formUuid,
		moduleUuid,
		lookupTables,
	);

	const errors: ValidationError[] = [...ownFindings];
	const seenUuids = new Set<Uuid>();
	const seenIds = new Set<string>();
	const priorCreates = new Map<Uuid, CaseOperation>();
	errors.push(...ownCaseIndependenceFindings(ctx, operations));
	const placed = placedOperations(operations, placements);
	errors.push(...workerRecordFindings(ctx, placed));
	errors.push(...entryWriteFindings(doc, form, form, () => ctx, placed));
	const targetOrder = analyzeCaseOperationTargetOrder(
		doc,
		formUuid,
		operations,
		placements,
	);
	const { targets, comparisons } = savedWriteTargets(
		ctx,
		placed,
		placements,
		targetOrder,
	);
	for (const violation of targetOrder.violations) {
		const operation = operations.find(
			(candidate) => candidate.uuid === violation.operationUuid,
		);
		const subject =
			violation.slot === "target"
				? "The operation target"
				: violation.slot === "ordinary"
					? "This form's own case"
					: `The link "${violation.slot.slice(5)}" target`;
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_TARGET_TYPE_MISMATCH",
				violation.kind === "known-identity"
					? `${subject} is ${violation.actualType} at this point in the operation sequence, not ${violation.expectedType}.`
					: violation.kind === "repeat-alias"
						? `Repeated retype operation "${operation?.id ?? violation.operationUuid}" may address the same case in more than one iteration. After the first ${violation.actualType} transition, a later iteration could no longer consume it as ${violation.expectedType}; use a correlated generated create whose id is fresh per iteration.`
						: `${subject} may resolve to the same concrete case as an earlier transition that leaves it as ${violation.actualType}, not ${violation.expectedType}. Use the same typed target reference, or a target Nova can prove is distinct.`,
				{
					reason: (violation.retyped
						? "type-change"
						: "declared-type") satisfies TargetTypeMismatchReason,
					...(violation.slot === "ordinary" && { subject: "own-case" }),
				},
			),
		);
	}
	const wireOrderViolations = new Set(
		caseOperationWireOrderViolations(
			doc,
			formUuid,
			operations,
			appendedRoot,
			submittedPlacements(operations, placements),
		),
	);
	for (const operation of caseOperationsInSubmissionOrder(
		doc,
		formUuid,
		operations,
	)) {
		if (wireOrderViolations.has(operation.uuid))
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_EXECUTION_ORDER",
					`Case operation "${operation.id}" crosses back to an earlier multiplicity scope, so CommCare's document-order executor cannot preserve the declared operation order.`,
				),
			);
		if (seenUuids.has(operation.uuid)) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_DUPLICATE_UUID",
					`Case operation UUID "${operation.uuid}" is used more than once.`,
				),
			);
		}
		seenUuids.add(operation.uuid);
		if (!isCaseOperationIdentifier(operation.id)) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_INVALID_ID",
					`Case operation id "${operation.id}" is invalid. ${CASE_OPERATION_IDENTIFIER_FORMAT_MESSAGE}`,
				),
			);
		}
		const idNameProblem = caseOperationIdNameProblem(operation.id);
		if (idNameProblem !== undefined) {
			// The free name avoids every operation id of the form.
			const suggestedId = freeCaseOperationName(
				operation.id,
				new Set(operations.map((other) => other.id)),
			);
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_INVALID_ID",
					`Case operation "${operation.id}" in "${ctx.form.name}": ${caseOperationNameSentence(operation.id, idNameProblem, suggestedId)}`,
					{ problem: idNameProblem, suggestedId },
				),
			);
		}
		if (seenIds.has(operation.id)) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_DUPLICATE_ID",
					`Case operation id "${operation.id}" is used more than once in this form.`,
				),
			);
		}
		seenIds.add(operation.id);
		validateOperation(ctx, operation, priorCreates, errors);
		const writtenTypes = typesWrittenBy(operation, targets.get(operation.uuid));
		if (
			writtenTypes !== undefined &&
			writtenTypes.size > 1 &&
			!writesFitCaseTypes(
				ctx,
				comparisons.get(operation.uuid) ?? operation,
				writtenTypes,
				undefined,
				true,
			)
		)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_TARGET_TYPE_MISMATCH",
					"A property written through this case ID must have the same meaning in every case type this change can reach.",
					{ reason: "type-change" satisfies TargetTypeMismatchReason },
				),
			);
		if (
			operation.action === "create" ||
			(operation.action === "own" && form.type === "registration")
		) {
			priorCreates.set(operation.uuid, operation);
		}
	}
	return errors;
}

function validateOperation(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	priorCreates: ReadonlyMap<Uuid, CaseOperation>,
	errors: ValidationError[],
): void {
	const editorCaseType =
		operation.placement?.kind === "save-to-case"
			? operation.placement.editorCaseType
			: undefined;
	const directlySelected =
		(ctx.form.type === "followup" || ctx.form.type === "close") &&
		!menuEmittedAdvanced(ctx.doc, ctx.moduleUuid) &&
		((operation.action === "own" &&
			caseSelectionCardinality(ctx.module) === "multiple") ||
			((operation.action === "update" || operation.action === "close") &&
				operation.target.kind === "session"));
	const directSelectionId =
		operation.placement?.kind === "save-to-case" &&
		operation.placement.directSelectionId === true;
	const keepTargetId =
		operation.placement?.kind === "save-to-case" &&
		operation.placement.keepTargetId === true;
	if (
		keepTargetId &&
		(directSelectionId ||
			(operation.action !== "update" && operation.action !== "close") ||
			operation.target.kind !== "expression")
	)
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_TARGET_INVALID",
				"This saved case ID is calculated by an update or close. Keep a calculation as this change’s target.",
			),
		);
	const directlyChosen =
		(operation.action === "update" || operation.action === "close") &&
		operation.target.kind === "expression" &&
		operation.target.expr.kind === "term" &&
		operation.target.expr.term.kind === "session-datum" &&
		menuEmittedAdvanced(ctx.doc, ctx.moduleUuid) &&
		(chainLoadOfTarget(ctx.doc, ctx.formUuid, operation.target) !== undefined ||
			(operation.target.expr.term.datum.kind === "worker-record" &&
				formCaseSelections(ctx.doc, ctx.formUuid).some(
					(row) => row.source.kind === "worker-record",
				)));
	if (directSelectionId && !directlyChosen)
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_TARGET_TYPE_MISMATCH",
				"This case change uses the case chosen at one of this form’s opening steps.",
				{ reason: "declared-type" satisfies TargetTypeMismatchReason },
			),
		);
	const directlyCreated =
		(operation.action === "update" || operation.action === "close") &&
		operation.target.kind === "op" &&
		priorCreates.has(operation.target.opUuid);
	const selectedByExpression =
		(operation.action === "update" || operation.action === "close") &&
		operation.target.kind === "expression";
	const workerRecord = addressesWorkerRecord(
		ctx.form,
		operation,
		ctx.module.caseType,
	);
	const directWorker =
		operation.action === "update" && operation.target.kind === "worker-record";
	const directOpeningChoice = directSelectionId && directlyChosen;
	// A create's label is HQ's form builder's alone: the editor reads the
	// create's type from its own calculation in place of it
	// (`Vellum/src/saveToCase.js::parseBindElement`), and neither runtime
	// reads it, so any label in the case type grammar keeps the create as it is.
	if (
		editorCaseType !== undefined &&
		operation.action !== "create" &&
		(!(
			directlyCreated ||
			directlySelected ||
			selectedByExpression ||
			directOpeningChoice ||
			directWorker ||
			keepTargetId
		) ||
			(RESERVED_CASE_OPERATION_TYPES.has(editorCaseType) &&
				!keepTargetId &&
				!(
					editorCaseType === USERCASE_CASE_TYPE &&
					operation.action === "update" &&
					!operation.closeAfter &&
					!operation.links?.length
				)) ||
			(operation.caseType !== undefined &&
				RESERVED_CASE_OPERATION_TYPES.has(operation.caseType) &&
				!(workerRecord && (directOpeningChoice || directWorker))))
	)
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_TARGET_TYPE_MISMATCH",
				"This saved case type label belongs to a case this form identifies. Keep that target when editing the change.",
				{ reason: "declared-type" satisfies TargetTypeMismatchReason },
			),
		);
	if (operation.action === "own") {
		validateOwnOperation(ctx, operation, errors);
		return;
	}
	if (operation.action === "create" && operation.typeExpression !== undefined) {
		if (
			operation.caseType !== "" ||
			operation.typeCalculation ||
			operation.typeChoice
		)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_TYPE_CALCULATION_MISMATCH",
					"Choose a calculated case type or a named case type for this case change.",
				),
			);
		validateExpressionSlot(
			ctx,
			operation,
			operation.typeExpression,
			{
				entity: "form",
				uuid: ctx.formUuid,
				slot: "case_operation_type_expression",
				member: { operationUuid: operation.uuid },
			},
			errors,
		);
	} else if (
		(!workerRecord || operation.caseType !== USERCASE_CASE_TYPE) &&
		!(targetsCaseIdWithoutTypeAssertion(operation) && operation.caseType === "")
	)
		validateCaseType(ctx, operation, operation.caseType, errors);
	if (
		operation.action === "create" &&
		operation.typeCalculation !== undefined &&
		fixedCaseTypeOf(operation.typeCalculation) !== operation.caseType
	)
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_TYPE_CALCULATION_MISMATCH",
				"The case type calculation must give the case type named by this create.",
			),
		);

	if (operation.action === "create" && operation.typeChoice !== undefined)
		validateCreateTypeChoice(ctx, operation, errors);
	if (
		operation.action === "create" &&
		operation.keepNameText &&
		!(
			operation.placement?.kind === "save-to-case" &&
			operation.placement.createScalars?.rawName
		)
	) {
		const calculation = operation.name;
		const nameParts =
			calculation?.kind === "concat" && calculation.parts.length === 2
				? calculation.parts.filter(
						(part) =>
							part.kind !== "term" ||
							part.term.kind !== "literal" ||
							typeof part.term.value !== "string",
					)
				: undefined;
		const answer = nameParts?.length === 1 ? nameParts[0] : calculation;
		const name = answer?.kind === "term" ? answer.term : undefined;
		if (
			ctx.form.type !== "survey" ||
			ctx.module.caseType ||
			menuEmittedAdvanced(ctx.doc, ctx.moduleUuid) ||
			operation.target.kind !== "new" ||
			operation.target.idFrom !== undefined ||
			operation.target.expr !== undefined ||
			operation.forEach !== undefined ||
			operation.typeCalculation !== undefined ||
			operation.typeChoice !== undefined ||
			operation.links?.length ||
			name?.kind !== "field" ||
			name.filters !== undefined ||
			name.role !== undefined ||
			!ctx.doc.fieldOrder[ctx.formUuid]?.includes(name.uuid) ||
			ctx.fields.get(name.uuid)?.kind !== "text"
		)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_TARGET_INVALID",
					"An unchanged case name needs a root Text question in a standalone Survey. It can add fixed text before or after the answer.",
				),
			);
	}

	// A retype of the worker's record is refused as a facet it can't carry
	// (`workerRecordFindings`), so no retype plan is asked of it.
	if (operation.retypeCondition !== undefined && !workerRecord) {
		if (
			operation.retype === undefined &&
			operation.retypeExpression === undefined
		)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_TYPE_CALCULATION_MISMATCH",
					"Choose a new case type for this condition.",
				),
			);
		validateExpressionSlot(
			ctx,
			operation,
			operation.retypeCondition,
			{
				entity: "form",
				uuid: ctx.formUuid,
				slot: "case_operation_retype_condition",
				member: { operationUuid: operation.uuid },
			},
			errors,
		);
	}
	if (operation.retypeExpression !== undefined && !workerRecord) {
		if (operation.retype !== undefined)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_TYPE_CALCULATION_MISMATCH",
					"Choose a named type or a calculation for the case’s new type.",
				),
			);
		validateExpressionSlot(
			ctx,
			operation,
			operation.retypeExpression,
			{
				entity: "form",
				uuid: ctx.formUuid,
				slot: "case_operation_retype_expression",
				member: { operationUuid: operation.uuid },
			},
			errors,
		);
	}
	const activeGuards = operationGuardKinds(operation);
	const formulaGuards = new Set<string>();
	for (const { guard, value } of operation.guardTypeExpressions ?? []) {
		if (
			!guardTypeExpressionHasCheck(ctx.form, operation, guard) ||
			formulaGuards.has(guard)
		) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_TYPE_CALCULATION_MISMATCH",
					"This case type calculation needs one matching case check.",
				),
			);
			continue;
		}
		formulaGuards.add(guard);
		validateExpressionSlot(
			ctx,
			operation,
			value,
			{
				entity: "form",
				uuid: ctx.formUuid,
				slot: "case_operation_guard_type_expression",
				member: { operationUuid: operation.uuid, guard },
			},
			errors,
		);
	}
	const guardedTypes = new Set(
		activeGuards.map((kind) => fixedRetypeGuardType(operation, kind)),
	);
	for (const guardType of guardedTypes) {
		if (guardType === undefined || guardType === operation.retype) continue;
		if (workerRecord)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_TARGET_INVALID",
					"The worker's record keeps its case type.",
					{
						reason: "worker-record-facet" satisfies WorkerRecordReason,
						facet: "retype",
					},
				),
			);
		else validateCaseType(ctx, operation, guardType, errors);
	}
	if (operation.retype !== undefined && !workerRecord) {
		validateCaseType(ctx, operation, operation.retype, errors);
		const producer =
			operation.target.kind === "op"
				? priorCreates.get(operation.target.opUuid)
				: undefined;
		if (
			producer?.action === "create" &&
			producer.target.kind === "new" &&
			producer.target.idFrom !== undefined &&
			operation.retype !== producer.caseType &&
			!preservesAuthoredCreateType(operation, producer)
		) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_RETYPE_UNSAFE",
					`Case operation "${operation.id}" cannot retype the deterministic-key case created by "${producer.id}". CommCare can apply those blocks in a different order after a restore, so the final case type can change.`,
				),
			);
		}
	}

	const repeat = operation.forEach?.repeat;
	if (repeat !== undefined && ctx.fields.get(repeat)?.kind !== "repeat") {
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_REPEAT_INVALID",
				`Case operation repeat "${repeat}" is not a repeat in this form.`,
			),
		);
	}

	validateTarget(
		ctx,
		operation,
		operation.target,
		priorCreates,
		operationSlot(ctx, operation, "case_operation_target_expression"),
		errors,
	);
	if (
		operation.target.kind === "new" &&
		operation.target.idFrom !== undefined
	) {
		const field = ctx.fields.get(operation.target.idFrom);
		const share = operation.target.shareKeyAcrossRows === true;
		if (field === undefined || !formFieldCanKeyCreate(field)) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_TARGET_INVALID",
					"Choose a question with an answer for the case key.",
					{ reason: "create-key" satisfies TargetInvalidReason },
				),
			);
		} else if (
			share
				? !formFieldSharesCreateKey(
						field.repeat,
						repeat,
						repeat === undefined
							? undefined
							: ctx.fields.get(repeat)?.repeatPath,
					)
				: !formFieldCorrelatesWithCreate(field.repeat, repeat)
		) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_REPEAT_CORRELATION",
					"Choose a key from this case change’s repeat, or share its case across rows using an answer from its outer repeat or the form.",
				),
			);
		}
	}

	validatePredicateSlot(
		ctx,
		operation,
		operation.condition,
		operationSlot(ctx, operation, "case_operation_condition"),
		errors,
	);
	if (
		operation.action === "update" &&
		operation.closeAfter === true &&
		!hasUpdateOnlyCaseFacets(operation)
	)
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_CLOSE_ACTION_REQUIRED",
				"Choose the close action for a case that closes after saving its properties.",
			),
		);
	if (operation.closeCondition !== undefined) {
		if (operation.action !== "close" && operation.closeAfter !== true)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_CLOSE_CONDITION_INVALID",
					"Choose to close the case before setting when it closes.",
				),
			);
		validatePredicateSlot(
			ctx,
			operation,
			operation.closeCondition,
			operationSlot(ctx, operation, "case_operation_close_condition"),
			errors,
		);
	}
	if (operation.ownerCondition !== undefined) {
		const reason =
			operation.action === "update" && operation.owner === undefined
				? "missing-owner"
				: undefined;
		if (reason !== undefined)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_OWNER_CONDITION_INVALID",
					"The owner condition requires an eligible owner write.",
					{ reason },
				),
			);
		validatePredicateSlot(
			ctx,
			operation,
			operation.ownerCondition,
			operationSlot(ctx, operation, "case_operation_owner_condition"),
			errors,
		);
	}
	if (operation.ownerAfterCreate !== undefined) {
		const laterOwner = operation.ownerAfterCreate;
		const name =
			operation.name?.kind === "term" ? operation.name.term : undefined;
		const answer =
			laterOwner.value.kind === "term" ? laterOwner.value.term : undefined;
		const sharedRootText =
			operation.action === "create" &&
			operation.keepNameText !== true &&
			(operation.writes?.length ?? 0) > 0 &&
			name?.kind === "field" &&
			name.filters === undefined &&
			name.role === undefined &&
			answer?.kind === "field" &&
			answer.filters === undefined &&
			answer.role === undefined &&
			name.uuid === answer.uuid &&
			ctx.doc.fieldOrder[ctx.formUuid]?.includes(name.uuid) === true &&
			ctx.fields.get(name.uuid)?.kind === "text";
		if (laterOwner.keepOwnerTextAfterWrites && !sharedRootText)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_OWNER_CONDITION_INVALID",
					"An unchanged later owner needs the same root Text answer as the case name and a saved property before it.",
					{ reason: "keep-owner-text" },
				),
			);
		const ineligibility = laterOwnerIneligibility(
			operation,
			ctx.form.type,
			ctx.form.caseOperations?.length === 1,
		);
		if (ineligibility !== undefined) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_OWNER_CONDITION_INVALID",
					ineligibility === "save-to-case"
						? "A later owner saved in CommCare HQ's Save to Case needs its change to stay a Save to Case change."
						: "Changing the owner after creation requires one fresh case created outside a repeat.",
					ineligibility === "save-to-case"
						? { reason: "save-to-case" }
						: { reason: "standalone-fresh-create", cause: ineligibility },
				),
			);
		}
		validateTextExpression(
			ctx,
			operation,
			operation.ownerAfterCreate.value,
			"owner",
			operationSlot(ctx, operation, "case_operation_later_owner"),
			errors,
		);
		validatePredicateSlot(
			ctx,
			operation,
			operation.ownerAfterCreate.condition,
			operationSlot(ctx, operation, "case_operation_later_owner_condition"),
			errors,
		);
	}
	validateNameExpression(ctx, operation, operation.name, "create name", errors);
	validateTextExpression(
		ctx,
		operation,
		operation.owner,
		"owner",
		operationSlot(ctx, operation, "case_operation_owner"),
		errors,
	);
	validateTextExpression(
		ctx,
		operation,
		operation.rename,
		"rename",
		operationSlot(ctx, operation, "case_operation_rename"),
		errors,
	);
	if (operation.renameCondition !== undefined && operation.rename === undefined)
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_EXPRESSION_TYPE",
				"Give the case a new name for this condition.",
			),
		);
	validatePredicateSlot(
		ctx,
		operation,
		operation.renameCondition,
		operationSlot(ctx, operation, "case_operation_rename_condition"),
		errors,
	);

	validateWrites(
		ctx,
		operation,
		operation.retype ?? operation.caseType,
		workerRecord,
		errors,
	);
	validateFacetOnlyIfChanged(ctx, operation, errors);
	validateLinks(ctx, operation, priorCreates, errors);
}

/** A shared update cannot emit a guarded lookup. Its saved expression
 * links predate the explicit lookup marker and already clear on a miss.
 * Admit edits of those links without changing their behavior, but never
 * turn a new guard into a removal (or vice versa on a menu change). */
export function implicitSharedLookupChange(
	before: BlueprintDoc,
	after: BlueprintDoc,
): ValidationError | undefined {
	if (
		before.forms === after.forms &&
		before.modules === after.modules &&
		before.formOrder === after.formOrder
	)
		return;
	for (const moduleUuid of after.moduleOrder) {
		const menu = after.modules[moduleUuid];
		if (!menu) continue;
		const sameMenu =
			menu === before.modules[moduleUuid] &&
			before.formOrder[moduleUuid] === after.formOrder[moduleUuid];
		for (const formUuid of after.formOrder[moduleUuid] ?? []) {
			const form = after.forms[formUuid];
			const previous = before.forms[formUuid];
			if (!form || (sameMenu && form === previous)) continue;
			const own = form.caseOperations?.find(
				(operation) => operation.action === "own",
			);
			if (!own?.links?.some(linkRequiresTypeGuard)) continue;
			const shared = formSelectsSeveralCases(after, formUuid);
			if (!shared && !formSelectsSeveralCases(before, formUuid)) continue;
			const prior = previous?.caseOperations?.find(
				(operation) => operation.uuid === own.uuid,
			);
			for (const link of own.links) {
				if (!linkRequiresTypeGuard(link)) continue;
				const held = prior?.links?.find(
					({ identifier }) => identifier === link.identifier,
				);
				const wasLookup =
					!!prior &&
					!!held &&
					caseLinkUsesLookup(before, formUuid, prior, held);
				if (shared === wasLookup) continue;
				return caseOperationError(
					"CASE_OPERATION_LINK_INVALID",
					shared
						? "To check a calculated connection for each selected case, you can add a separate case change for the cases this form opened."
						: "This change would stop the form from saving when a calculated connection finds no case. You can keep multiple selection or remove the connection first.",
					{ moduleUuid, moduleName: menu.name, formUuid, formName: form.name },
					own,
					{
						linkIdentifier: link.identifier,
						reason: "shared-lookup" satisfies LinkInvalidReason,
					},
				);
			}
		}
	}
}

function validateLinks(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	priorCreates: ReadonlyMap<Uuid, CaseOperation>,
	errors: ValidationError[],
): void {
	const links = operation.links ?? [];
	if (links.length === 0) return;
	const linkIds = new Set<string>();
	const allLinkIds = new Set(links.map((link) => link.identifier));
	let plan: ReturnType<typeof planPlacements> | undefined;
	const placementsOfForm = () =>
		(plan ??= planPlacements(ctx.doc, ctx.formUuid));
	let advancedOpen: boolean | undefined;
	let followsEarlierOpen = false;
	for (const link of links) {
		if (link.relationshipQuestion !== undefined) {
			const field = ctx.doc.fields[link.relationshipQuestion];
			const scope = ctx.fields.get(link.relationshipQuestion);
			const allowed =
				link.relationship === "child" &&
				((operation.action === "create" &&
					operation.target.kind === "new" &&
					operation.target.idFrom === undefined &&
					operation.target.expr === undefined) ||
					(operation.action === "own" &&
						ctx.doc.forms[ctx.formUuid]?.type === "registration")) &&
				operation.ownerCondition === undefined &&
				operation.ownerAfterCreate === undefined &&
				placementsOfForm().advanced?.opens.some(
					(open) => open.operationUuid === operation.uuid,
				) &&
				!followsEarlierOpen &&
				chainLoadOfTarget(ctx.doc, ctx.formUuid, link.target) !== undefined &&
				field !== undefined &&
				field.kind !== "group" &&
				field.kind !== "repeat" &&
				field.kind !== "section" &&
				scope !== undefined &&
				scope.repeat === undefined;
			if (!allowed)
				errors.push(
					opError(
						ctx,
						operation,
						"CASE_OPERATION_LINK_INVALID",
						"Choose a question outside a repeat to set the relationship to a selected case. Keep this connection before any connection to a case opened by the form.",
						{
							reason: "relationship-question" satisfies LinkInvalidReason,
							linkIdentifier: link.identifier,
						},
					),
				);
		}
		followsEarlierOpen ||= link.target?.kind === "op";
		const standardName = isCaseOperationLinkIdentifier(link.identifier);
		const advancedName =
			!standardName && isAdvancedCaseIndexIdentifier(link.identifier);
		if (advancedName)
			advancedOpen ??=
				placementsOfForm().advanced?.opens.some(
					(open) => open.operationUuid === operation.uuid,
				) === true;
		const placement = advancedName
			? placementsOfForm().placements.get(operation.uuid)?.placement
			: undefined;
		const basicSubcase =
			placement?.kind === "basic" &&
			(placement.slot === "subcase" || placement.slot === "subcase-row");
		const validFormat =
			standardName || (advancedName && (advancedOpen === true || basicSubcase));
		const formatMessage = advancedName
			? "This connection name needs a Case Management action. Keep the change in that action or choose a name using unaccented letters, digits, underscores, and hyphens."
			: CASE_OPERATION_LINK_IDENTIFIER_FORMAT_MESSAGE;
		const invalidLinkFormat = !validFormat;
		const linkTooLong =
			link.identifier.length > MAX_CASE_INDEX_IDENTIFIER_LENGTH;
		const duplicateLink = linkIds.has(link.identifier);
		if (invalidLinkFormat || linkTooLong || duplicateLink) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_LINK_INVALID",
					invalidLinkFormat
						? `Link identifier "${link.identifier}" is invalid. ${formatMessage}`
						: linkTooLong
							? `Link identifier "${link.identifier}" is longer than ${MAX_CASE_INDEX_IDENTIFIER_LENGTH} characters.`
							: `Link identifier "${link.identifier}" is used more than once by this operation.`,
					{
						linkIdentifier: link.identifier,
						reason: (invalidLinkFormat
							? "format"
							: linkTooLong
								? "too-long"
								: "duplicate") satisfies LinkInvalidReason,
					},
				),
			);
		}
		let linkNameProblem = invalidLinkFormat
			? undefined
			: caseOperationLinkNameProblem(link.identifier);
		if (linkNameProblem !== undefined) {
			const { placements } = placementsOfForm();
			const placement = placements.get(operation.uuid)?.placement;
			if (placement?.kind === "basic" || placement?.kind === "advanced") {
				// HQ's build writes this element. Vellum opens the form source,
				// where the generated Case Management block is absent.
				linkNameProblem = undefined;
			} else if (placement?.kind === "save-to-case") {
				const actions = saveToCaseActions(
					operation,
					ctx.form.type,
					placements.get("own-close")?.sharesWith === operation.uuid,
				);
				linkNameProblem = caseOperationLinkNameProblem(
					link.identifier,
					(action) => actions[action],
				);
			}
		}
		if (linkNameProblem !== undefined) {
			// The free name avoids every link identifier of the operation.
			const suggestedId = freeCaseOperationName(link.identifier, allLinkIds);
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_LINK_INVALID",
					`Link identifier "${link.identifier}" of case operation "${operation.id}": ${caseOperationNameSentence(link.identifier, linkNameProblem, suggestedId)}`,
					{
						reason: "name" satisfies LinkInvalidReason,
						linkIdentifier: link.identifier,
						problem: linkNameProblem,
						suggestedId,
					},
				),
			);
		}
		linkIds.add(link.identifier);
		const savedBlankLabel =
			link.targetType === "" &&
			operation.placement?.kind === "save-to-case" &&
			(link.target === null ||
				link.keepTargetId === true ||
				typeof link.nativeIndex === "object");
		// A connection references the worker's record without writing to it.
		if (link.targetType !== USERCASE_CASE_TYPE && !savedBlankLabel)
			validateCaseType(ctx, operation, link.targetType, errors);
		if (
			typeof link.nativeIndex === "object" &&
			link.nativeIndex.lookupType !== USERCASE_CASE_TYPE
		)
			validateCaseType(ctx, operation, link.nativeIndex.lookupType, errors);
		if (
			link.nativeIndex !== undefined &&
			(link.keepTargetId ||
				(typeof link.nativeIndex === "object" &&
					link.nativeIndex.lookupType === link.targetType) ||
				!linkKeepsNativeIndex(link.nativeIndex, link.target) ||
				placementsOfForm().placements.get(operation.uuid)?.placement.kind !==
					"save-to-case")
		)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_LINK_INVALID",
					"This calculation needs its original connection in Save to Case. You can choose a new target for the connection.",
					{ reason: "target-kind" satisfies LinkInvalidReason },
				),
			);
		if (
			link.keepTargetId &&
			(placementsOfForm().placements.get(operation.uuid)?.placement.kind !==
				"save-to-case" ||
				(link.target?.kind !== "expression" &&
					link.target?.kind !== "op" &&
					link.target?.kind !== "session" &&
					link.target?.kind !== "worker-record"))
		)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_LINK_INVALID",
					"A directly saved case ID in Save to Case needs a selected case, an earlier create, or an expression.",
					{ reason: "target-kind" satisfies LinkInvalidReason },
				),
			);
		if (link.target !== null) {
			if (link.target.kind === "new") {
				errors.push(
					opError(
						ctx,
						operation,
						"CASE_OPERATION_LINK_INVALID",
						"A link target must be an existing/session/runtime case or an earlier create.",
						{ reason: "target-kind" satisfies LinkInvalidReason },
					),
				);
			} else if (link.target.kind !== "worker-record") {
				validateTarget(
					ctx,
					operation,
					link.target,
					priorCreates,
					{
						entity: "form",
						uuid: ctx.formUuid,
						slot: "case_operation_link_target_expression",
						member: {
							operationUuid: operation.uuid,
							identifier: link.identifier,
						},
					},
					errors,
				);
			}
			if (targetsOperationCase(ctx.form.type, operation, link.target)) {
				errors.push(
					opError(
						ctx,
						operation,
						"CASE_OPERATION_LINK_INVALID",
						"A case operation cannot link its case to itself.",
						{ reason: "self-link" satisfies LinkInvalidReason },
					),
				);
			}
		}
	}
}

/**
 * The form's own case: its case type is the module's and its target is the
 * form's, so neither is checked here. A registration's own arm names the
 * case it creates (`CASE_CREATE_NAME_MISSING` without one); on a follow-up or
 * close form a name renames the loaded case.
 */
function validateOwnOperation(
	ctx: OperationRuleContext,
	operation: Extract<CaseOperation, { action: "own" }>,
	errors: ValidationError[],
): void {
	const registration = ctx.form.type === "registration";
	if (registration && operation.name === undefined) {
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_CREATE_NAME_MISSING",
				caseCreateNameMissingMessage(ctx.form.name),
			),
		);
	}
	validateNameExpression(
		ctx,
		operation,
		operation.name,
		registration ? "create name" : "rename",
		errors,
	);
	validateTextExpression(
		ctx,
		operation,
		operation.owner,
		"owner",
		operationSlot(ctx, operation, "case_operation_owner"),
		errors,
	);
	const caseType = operationCaseType(ctx.doc, ctx.formUuid, operation);
	// An own arm in a module without a case type is refused at the form
	// (`CASE_OWN_OPERATION`, reason `form-type`); its writes save nowhere.
	if (caseType !== undefined) {
		const worker = caseType === USERCASE_CASE_TYPE;
		validateWrites(ctx, operation, caseType, worker, errors);
		if (worker && ctx.form.type === "followup")
			validateOwnWorkerFacets(ctx, operation, errors);
	}
	validateFacetOnlyIfChanged(ctx, operation, errors);
	validateLinks(ctx, operation, new Map(), errors);
}

function validateOwnWorkerFacets(
	ctx: OperationRuleContext,
	operation: Extract<CaseOperation, { action: "own" }>,
	errors: ValidationError[],
): void {
	for (const [facet, words] of [
		["name", "rename it"],
		["owner", "change its owner"],
		["links", "link it to another case"],
	] as const) {
		const value = operation[facet];
		if (value === undefined || (Array.isArray(value) && value.length === 0))
			continue;
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_TARGET_INVALID",
				`The worker's record belongs to their profile. This form can save a worker detail, but it can't ${words}.`,
				{
					reason: "worker-record-facet" satisfies WorkerRecordReason,
					facet,
				},
			),
		);
	}
}

/**
 * A name or create name. A link to a captured file is never a case's name:
 * CommCare keeps the name as the case's own scalar, and the link is the
 * file's address (`CAPTURE_CASE_WRITE_STANDARD_PROPERTY`).
 */
function validateNameExpression(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	expression: Expression | undefined,
	facet: "create name" | "rename",
	errors: ValidationError[],
): void {
	const read = caseWriteValueField(expression);
	if (read?.link === true) {
		errors.push(
			captureStandardPropertyError(ctx, operation, read.field, "case_name"),
		);
		return;
	}
	validateTextExpression(
		ctx,
		operation,
		expression,
		facet,
		operationSlot(ctx, operation, "case_operation_name"),
		errors,
		{ fieldOwnsAssignment: fieldJudgesItsOwnType(ctx, expression) },
	);
}

function captureStandardPropertyError(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	fieldUuid: Uuid,
	property: string,
): ValidationError {
	const fieldId = ctx.doc.fields[fieldUuid]?.id ?? "a capture question";
	const what = isWritableStandardCaseProperty(property)
		? WRITABLE_STANDARD_CASE_PROPERTY_WORDS[property]
		: "owner";
	return opError(
		ctx,
		operation,
		"CAPTURE_CASE_WRITE_STANDARD_PROPERTY",
		`“${operation.id}” in “${ctx.form.name}” saves the link to the file “${fieldId}” captures as the case's ${what}, which CommCare keeps as the case's own value rather than a link. You can save the link to a property of its own instead.`,
		{ property, questionId: fieldId },
	);
}

/**
 * Every write of one operation: its property on the case its `via` reaches,
 * its value and its condition, and the `via` and `onlyIfChanged` facets.
 * `destination` is the operation's own case type after any retype.
 */
function validateWrites(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	destination: string,
	workerRecord: boolean,
	errors: ValidationError[],
): void {
	const writesByProperty = new Map<string, CaseOperationWrite[]>();
	const computesCaseType =
		(operation.action === "create" && operation.typeExpression !== undefined) ||
		operation.retypeExpression !== undefined;
	const findsTypeById =
		operation.placement?.kind === "save-to-case" &&
		operation.placement.keepTargetId === true;
	for (const write of operation.writes ?? []) {
		if (write.fromLinkedRecord && !write.via)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_WRITE_VIA_INVALID",
					"This change needs the connection that reaches the record.",
				),
			);
		const reached =
			write.via === undefined
				? destination
				: validateVia(ctx, operation, write, write.via, destination, errors);
		validateOnlyIfChanged(ctx, operation, write, errors);
		if (
			retainedExternalIdDayRead(
				externalIdCalendarDayField(operation),
				write,
			) !== undefined
		) {
			const placement = planPlacements(ctx.doc, ctx.formUuid).placements.get(
				operation.uuid,
			)?.placement;
			const stable =
				operation.action === "own" &&
				placement?.kind === "basic" &&
				placement.slot === "own" &&
				basicOwnExternalIdDayValue(
					caseSlotFacts(ctx.doc, ctx.formUuid),
					write,
				) !== undefined &&
				!Object.values(ctx.doc.forms).some(
					(entry) => entry.shadowOf?.form === ctx.formUuid,
				);
			if (!stable)
				errors.push(
					opError(
						ctx,
						operation,
						"CASE_OPERATION_EXPRESSION_TYPE",
						"This question saves its calendar day as the external ID of the case this form opens. You can remove that save before changing how the form opens or saves to the case.",
						{
							property: write.property,
							reason: "external-id-calendar-day-placement",
						},
					),
				);
		}
		const prior = writesByProperty.get(write.property);
		if (
			prior?.some(
				(seen) =>
					sameCaseWriteKey(seen, write) ||
					(isParentUserWritePath(seen.via) && isParentUserWritePath(write.via)),
			)
		) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_WRITE_DUPLICATE_PROPERTY",
					`“${operation.id}” saves ${write.property} twice. You can keep one of them.`,
					{
						reason: "operation" satisfies CaseWriteDuplicateReason,
						property: write.property,
					},
				),
			);
		}
		if (prior) prior.push(write);
		else writesByProperty.set(write.property, [write]);
		if (workerRecord)
			validateWorkerRecordProperty(ctx, operation, write, errors);
		else if (reached !== undefined && !isFacetWriteThroughIndex(write))
			validateWriteProperty(
				ctx,
				operation,
				write,
				reached,
				// A field's answer saved as it is declares the property it saves
				// to. A calculated destination can also declare its property on
				// the reached case, whose type the editor's label cannot tell us.
				caseWriteValueField(write.value) !== undefined ||
					((computesCaseType || findsTypeById) && write.via === undefined),
				errors,
			);
		// A name CommCare keeps for a case's own information is saved only
		// where the reading marked it (`heldReservedWrite`), whether or not a
		// publish has recorded where the change is kept. The name and owner of
		// a case above are writes through `via`
		// (`standardCaseProperties.ts::CASE_FACETS_THROUGH_INDEX`); the own
		// case's are the operation's facets.
		if (!workerRecord) {
			if (isHeldOnlyCaseWriteName(write.property)) {
				if (!heldReservedWrite(write))
					errors.push(
						opError(
							ctx,
							operation,
							"CASE_OPERATION_RESERVED_PROPERTY",
							heldOnlyCaseWriteNameSentence(write.property),
							{
								property: write.property,
								reason: "held-only" satisfies ReservedPropertyReason,
							},
						),
					);
			} else if (isReservedCaseOperationWrite(write))
				errors.push(
					opError(
						ctx,
						operation,
						"CASE_OPERATION_RESERVED_PROPERTY",
						`"${write.property}" is set by this change itself, not saved as a property. You can set it on the change instead.`,
						{
							property: write.property,
							reason: "facet" satisfies ReservedPropertyReason,
						},
					),
				);
		}
		const read = caseWriteValueField(write.value);
		if (write.untypedAnswer) {
			const field =
				read?.link === false ? ctx.doc.fields[read.field] : undefined;
			if (
				field?.kind !== "hidden" ||
				field.answerType !== "datetime" ||
				field.calculate === undefined ||
				isWritableStandardCaseOperationProperty(write.property) ||
				isFacetWriteThroughIndex(write)
			)
				errors.push(
					opError(
						ctx,
						operation,
						"CASE_OPERATION_EXPRESSION_TYPE",
						"Choose a calculated Date and time Hidden Value for this saved answer.",
						{ property: write.property, reason: "untyped-case-answer" },
					),
				);
		}
		const presenceSource =
			read ??
			caseWriteValueField(caseWriteCalendarDayRead(ctx.doc, write.value));
		if (
			write.requiresPresentAnswer &&
			(write.via || presenceSource?.link !== false)
		)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_EXPRESSION_TYPE",
					"Choose a direct question answer for a save that checks whether the question is present.",
					{ property: write.property, reason: "answer-presence" },
				),
			);

		const clockTarget =
			read !== undefined &&
			reached !== undefined &&
			keepsHiddenClock(ctx.doc.fields[read.field])
				? caseTypeIn(ctx.doc.caseTypes, reached)
				: undefined;
		if (
			clockTarget &&
			dayProperties(clockTarget).has(write.property) &&
			planPlacements(ctx.doc, ctx.formUuid).placements.get(operation.uuid)
				?.placement.kind !== "basic"
		) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_EXPRESSION_TYPE",
					"A hidden timestamp can save its day through basic Case Management. You can save the day as a separate calculated answer here.",
					{ property: write.property, reason: "hidden-day-placement" },
				),
			);
		}
		if (
			read?.link === true &&
			(isWritableStandardCaseOperationProperty(write.property) ||
				isFacetWriteThroughIndex(write))
		)
			errors.push(
				captureStandardPropertyError(
					ctx,
					operation,
					read.field,
					write.property,
				),
			);
		const fieldOwnsAssignment =
			!computesCaseType &&
			fieldJudgesItsOwnType(
				ctx,
				write.value,
				write.property,
				reached,
				operation.uuid,
			);
		const writerTypes =
			reached === undefined || fieldOwnsAssignment
				? undefined
				: ctx.writerTypes.get(reached)?.get(write.property);
		if ((writerTypes?.size ?? 0) > 1) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_EXPRESSION_TYPE",
					`Case property "${write.property}" on ${reached} has conflicting writer types: ${[...(writerTypes ?? [])].sort().join(", ")}.`,
				),
			);
		}
		validateExpressionSlot(
			ctx,
			operation,
			write.value,
			{
				entity: "form",
				uuid: ctx.formUuid,
				slot: "case_operation_write_value",
				member: {
					operationUuid: operation.uuid,
					property: write.property,
					...(write.via !== undefined && { via: write.via }),
				},
			},
			errors,
			{ fieldOwnsAssignment },
		);
		validatePredicateSlot(
			ctx,
			operation,
			write.condition,
			{
				entity: "form",
				uuid: ctx.formUuid,
				slot: "case_operation_write_condition",
				member: {
					operationUuid: operation.uuid,
					property: write.property,
					...(write.via !== undefined && { via: write.via }),
				},
			},
			errors,
		);
	}
}

/**
 * Whether `value` is a field's answer saved as it is, by a field whose type
 * agreement with the property a field rule judges: a question whose kind
 * pins a type, or a Hidden Value, whose inferred type the writer-agreement
 * rule reads.
 */
function fieldJudgesItsOwnType(
	ctx: OperationRuleContext,
	value: Expression | undefined,
	property?: string,
	destination?: string,
	operationUuid?: Uuid,
): boolean {
	const read = caseWriteValueField(value);
	if (read === undefined || read.link) return false;
	const field = ctx.fields.get(read.field);
	// The field rule judges the first destination alone. A separate typed
	// assignment must fit its own property, even when the first block can
	// retain text beside a number. A Basic update that saves a clock's day
	// still receives that day on every property it updates.
	if (field?.kind === "hidden" && property && destination) {
		const type = operationProperty(ctx, destination, property)?.data_type;
		// Use the same opening-date assignment check as the reader and
		// replay, including when the clock also saves to another case.
		if (property === CASE_OPENED_DAY_PROPERTY && type === "datetime")
			return !openingDayNeedsSlotCheck(ctx.doc, property, read.field);
		if (type !== undefined && type !== "text") {
			const first = inferExpressionTypes(ctx.doc).hiddenOpinions.get(
				read.field,
			);
			if (
				first?.textBesideNumber ||
				first?.caseType !== destination ||
				first?.property !== property
			)
				return (
					type === "date" &&
					first !== undefined &&
					directHiddenDayWriter(
						ctx.doc,
						{ ...first, caseType: destination, property },
						operationUuid,
					)
				);
		}
	}
	return (
		field !== undefined &&
		!openingDayNeedsSlotCheck(ctx.doc, property, read.field) &&
		(field.kind === "hidden" || field.dataType !== undefined)
	);
}

function validateWriteProperty(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	write: CaseOperationWrite,
	destination: string,
	writerDeclares: boolean,
	errors: ValidationError[],
): void {
	const property = write.property;
	// The reserved-name finding (`validateWrites`) says why an unmarked write
	// of such a name can't be saved; whether it is declared is no second cause.
	if (isHeldOnlyCaseWriteName(property) && !heldReservedWrite(write)) return;
	const declared =
		writerDeclares ||
		casePropertyIn(ctx.doc.caseTypes, destination, property) !== undefined;
	const invalidPropertyFormat = !isCaseOperationProperty(property);
	if (!casePropertyNameFitsHqSubmission(property)) {
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_UNKNOWN_PROPERTY",
				HQ_CASE_PROPERTY_NAME_LENGTH_MESSAGE,
			),
		);
		return;
	}
	if (
		!invalidPropertyFormat &&
		(declared === true ||
			isWritableStandardCaseOperationProperty(property) ||
			((isDeviceOnlySavedCaseUpdateProperty(property) ||
				isSavedCasePropertySharingMetadata(property)) &&
				heldReservedWrite(write)))
	)
		return;
	errors.push(
		opError(
			ctx,
			operation,
			"CASE_OPERATION_UNKNOWN_PROPERTY",
			invalidPropertyFormat
				? `Case property "${property}" is invalid. ${CASE_OPERATION_PROPERTY_FORMAT_MESSAGE}`
				: `Case property "${property}" is not declared on ${destination}.`,
		),
	);
}

/**
 * A form can add case properties independently of the worker's profile.
 * Managed and structural fields have separate behavior and validation.
 */
function validateWorkerRecordProperty(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	write: CaseOperationWrite,
	errors: ValidationError[],
): void {
	const location = { property: write.property, caseType: USERCASE_CASE_TYPE };
	if (
		workerRecordWriteNameAllowed(write.property) ||
		(isSavedCasePropertySharingMetadata(write.property) &&
			heldReservedWrite(write))
	)
		return;
	errors.push(
		opError(
			ctx,
			operation,
			"CASE_OPERATION_UNKNOWN_PROPERTY",
			isSavedCasePropertySharingMetadata(write.property)
				? `“${operation.id}” in “${ctx.form.name}” can't save "${write.property}" on the worker's record. ${heldOnlyCaseWriteNameSentence(write.property)}`
				: `“${operation.id}” in “${ctx.form.name}” cannot save to "${write.property}" on the worker's record. Choose a valid case property name.`,
			location,
		),
	);
}

/**
 * Whether `write` is a Save to Case leaf of a name CommCare keeps for a
 * case's own information (`isHeldOnlyCaseWriteName`) that an app brought in
 * from CommCare HQ saves: the reading marked it (`reservedName`), which no
 * editor can. The planner keeps a change holding such a write in a Save to
 * Case block, the only place either runtime keeps the leaf as written: no
 * slot of Case Management or of an advanced action takes it
 * (`basicCaseSlots.ts::writesHeldOnlyCaseWriteName`,
 * `advancedEntryDatums.ts::loadClause` and `openActionClause`, reason
 * `reserved-property-name`), and a recorded place that would is no longer
 * one it can be kept at (`casePlacement.ts`). Where a publish recorded the
 * change's place is no part of it.
 */
function heldReservedWrite(write: CaseOperationWrite): boolean {
	return write.reservedName === true && isHeldOnlyCaseWriteName(write.property);
}

/** Where the form's own arm takes Save to Case, the first reason the basic
 * own slot can't hold it; `undefined` where Case Management holds it, as
 * the basic own slot or an advanced form's own load. */
function ownSlotRefusal(
	ctx: OperationRuleContext,
	operation: CaseOperation,
): { readonly ineligibility: string; readonly sentence: string } | undefined {
	const planned = planPlacements(ctx.doc, ctx.formUuid).placements.get(
		operation.uuid,
	);
	if (planned !== undefined && planned.placement.kind !== "save-to-case")
		return undefined;
	const first = placementIneligibility(
		ctx.doc,
		ctx.formUuid,
		{ kind: "operation", operationUuid: operation.uuid },
		{ kind: "basic", slot: "own" },
	)[0];
	return first === undefined
		? undefined
		: {
				ineligibility: first.reason,
				sentence: placementIneligibilitySentence(first.reason),
			};
}

/**
 * A save to the case above (`via`): the form's own case or the first
 * explicitly chosen case of an Advanced chain. Basic Case Management also holds a direct user index
 * with one ordinary declared case type at each end. Other writes walk `parent` and `host` steps the catalog resolves,
 * and only while Case Management saves that arm (HQ's update keys
 * `parent/p` and `host/parent/p`, `xform.py::get_case_parent_id_xpath`;
 * Vellum's Save to Case block saves one case, `saveToCase.js`). Returns the
 * case type the write lands on, when it resolves.
 */
function validateVia(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	write: CaseOperationWrite,
	via: CaseWriteVia,
	origin: string,
	errors: ValidationError[],
): string | undefined {
	const refuse = (
		reason: "new-case" | "target" | "step" | "unresolved" | "placement",
		message: string,
		extra?: Record<string, string>,
	): undefined => {
		errors.push(
			opError(ctx, operation, "CASE_WRITE_VIA_INVALID", message, {
				reason,
				property: write.property,
				...extra,
			}),
		);
		return undefined;
	};
	const newCase =
		operation.action === "create" ||
		(operation.action === "own" && ctx.form.type === "registration");
	if (newCase)
		return refuse(
			"new-case",
			`${write.property} is saved to the case above a case this form creates, and that case has no link yet while the form is open. You can save it from a form that opens the existing case.`,
		);
	const directUserIndex = via.length === 1 && via[0].identifier === "user";
	let firstAdvancedUserWrite = false;
	if (operation.action !== "own") {
		const planned = planPlacements(ctx.doc, ctx.formUuid).placements.get(
			operation.uuid,
		);
		const loadIndex =
			operation.action === "update" && operation.target.kind === "expression"
				? chainLoadOfTarget(ctx.doc, ctx.formUuid, operation.target)
				: undefined;
		const source =
			loadIndex === undefined
				? undefined
				: formCaseSelections(ctx.doc, ctx.formUuid)[loadIndex]?.source;
		const independentLoad =
			source !== undefined &&
			source.kind !== "worker-record" &&
			(source.kind !== "choose" || source.under === undefined) &&
			planned?.placement.kind === "advanced";
		firstAdvancedUserWrite =
			independentLoad &&
			source.kind === "choose" &&
			loadIndex === 0 &&
			directUserIndex &&
			write.property !== "case_name" &&
			write.property !== "owner_id";
		if (
			!independentLoad ||
			(!firstAdvancedUserWrite &&
				!write.fromLinkedRecord &&
				via.some(
					(step) => step.identifier !== "parent" && step.identifier !== "host",
				))
		)
			return refuse(
				"target",
				"A change can save through a link from the form’s own case, an independently chosen case, or a case the form opens automatically. You can add a change for the connected case directly.",
			);
	}
	if (write.fromLinkedRecord) {
		const day = caseWriteCalendarDayRead(ctx.doc, write.value);
		const answer = caseWriteValueField(day ?? write.value);
		const placement = planPlacements(ctx.doc, ctx.formUuid).placements.get(
			operation.uuid,
		)?.placement;
		const answerType =
			write.untypedAnswer || answer?.link
				? "text"
				: day
					? "date"
					: answer &&
						formExpressionFacts(ctx.doc, ctx.formUuid)?.fields.get(answer.field)
							?.type;
		const basic =
			operation.action === "own" &&
			(ctx.form.type === "followup" || ctx.form.type === "close") &&
			placement?.kind === "basic";
		const advanced =
			(operation.action === "update" || operation.action === "own") &&
			placement?.kind === "advanced";
		if (
			(!basic && !advanced) ||
			!isLinkedRecordWritePath(via) ||
			(basic && via.some((step) => !isCaseWriteConnection(step.identifier))) ||
			!answer ||
			RESERVED_CASE_OPERATION_TYPES.has(origin) ||
			!isCaseOperationProperty(write.property) ||
			!casePropertyNameFitsHqSubmission(write.property) ||
			!answerType ||
			answerType === "datetime" ||
			(isStandardCaseListProperty(write.property) &&
				!isWritableStandardCaseOperationProperty(write.property) &&
				!isFacetWriteThroughIndex(write))
		)
			return refuse(
				"placement",
				"Choose an answer and a connection path that this form can follow from its selected record.",
			);
		return undefined;
	}
	if (isParentUserWritePath(via)) {
		const types = parentUserWriteCaseTypes(via, origin, ctx.caseTypes);
		if (!types)
			return refuse(
				"unresolved",
				"Saving through this path needs a different ordinary case type for each step, with one declared record type at each link.",
			);
		const placement = planPlacements(ctx.doc, ctx.formUuid).placements.get(
			operation.uuid,
		)?.placement;
		if (
			ctx.form.type !== "followup" ||
			ctx.form.caseSelections !== undefined ||
			caseSelectionCardinality(ctx.module) === "multiple" ||
			(ctx.module.caseListConfig?.additionalCaseTypes?.length ?? 0) > 0 ||
			placement?.kind !== "basic" ||
			orderedCaseOperations(ctx.form).some((other) => other.action !== "own") ||
			(operation.links?.length ?? 0) > 0 ||
			operation.writes?.some(
				(other) => other.via !== undefined && !isParentUserWritePath(other.via),
			) ||
			Object.values(ctx.doc.forms).some(
				(form) => form.shadowOf?.form === ctx.formUuid,
			)
		)
			return refuse(
				"placement",
				"This path needs a basic follow-up that opens one case and uses a single linked update path.",
			);
		return types[1];
	}
	const step = via.find(
		(candidate) =>
			candidate.identifier !== "parent" &&
			candidate.identifier !== "host" &&
			!directUserIndex,
	);
	if (step !== undefined)
		return refuse(
			"step",
			`CommCare HQ saves to a case above only through a parent or host link, and “${step.identifier}” is neither.`,
			{ identifier: step.identifier },
		);
	const reached = resolveRelationDestination(
		{ kind: "ancestor", via: directUserIndex ? [{ identifier: "user" }] : via },
		origin,
		ctx.caseTypes,
	);
	if (
		!reached.ok ||
		(directUserIndex &&
			via[0].throughCaseType !== undefined &&
			via[0].throughCaseType !== reached.caseType)
	)
		return refuse(
			"unresolved",
			`${write.property} is saved through a link that doesn't lead to a case type. You can choose the case above it again.`,
		);
	if (directUserIndex) {
		const planned = planPlacements(ctx.doc, ctx.formUuid).placements.get(
			operation.uuid,
		)?.placement;
		if (
			(!firstAdvancedUserWrite && planned?.kind !== "basic") ||
			(firstAdvancedUserWrite && origin === reached.caseType) ||
			RESERVED_CASE_OPERATION_TYPES.has(origin) ||
			RESERVED_CASE_OPERATION_TYPES.has(reached.caseType)
		)
			return refuse(
				"step",
				"Saving through a user link needs an ordinary case at both ends and a form whose case changes use basic Case Management.",
				{ identifier: "user" },
			);
	}
	const placement = ownSlotRefusal(ctx, operation);
	if (placement !== undefined)
		refuse(
			"placement",
			`This form's case is saved through Save to Case, which saves one case per block. ${placement.sentence} You can save ${write.property} with a case change that updates that case instead.`,
			{
				ineligibility: placement.ineligibility,
				placementSentence: placement.sentence,
			},
		);
	return reached.caseType;
}

/**
 * Saving only an answer that changed: any write Case Management or an
 * advanced form's actions save, as HQ's build applies `update_mode: "edit"`
 * to every update map it writes (`xform.py::XFormCaseBlock.add_case_updates`,
 * over the own update, the worker's record, a child case, a load and an open
 * action). It compares the case's value with the answer, and a case the form
 * creates holds none, so there a blank answer saves nothing. Vellum's Save to
 * Case block has no such setting (`saveToCase.js`), so a change saved through
 * one is refused.
 */
function validateOnlyIfChanged(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	write: CaseOperationWrite,
	errors: ValidationError[],
): void {
	if (write.onlyIfChanged !== true) return;
	const placement =
		operation.action === "own"
			? ownSlotRefusal(ctx, operation)
			: savedThroughSaveToCase(ctx, operation);
	if (placement === undefined) return;
	errors.push(
		opError(
			ctx,
			operation,
			"CASE_WRITE_ONLY_IF_CHANGED_INVALID",
			operation.action === "own"
				? `This form's case is saved through Save to Case, which can't save only changed answers. ${placement.sentence} You can save ${write.property} every time, or change the form so Case Management can hold it.`
				: `“${operation.id}” is saved through Save to Case, which can't save only changed answers. You can save ${write.property} every time instead.`,
			{
				reason: "placement",
				property: write.property,
				...(placement.ineligibility !== undefined && {
					ineligibility: placement.ineligibility,
					placementSentence: placement.sentence,
				}),
			},
		),
	);
}

/**
 * Saving a name or an owner only when changed (`CaseFacetOnlyIfChanged`): HQ's
 * build applies `update_mode: "edit"` to the `name` and `owner_id` keys of an
 * update map as to any other key. It needs the facet it qualifies, and a
 * registration's own name is its `open_case.name_update`, whose mode HQ's
 * build never reads (`xform.py::XForm.create_casexml_2`). Save to Case has no
 * such setting, as for a write.
 */
function validateFacetOnlyIfChanged(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	errors: ValidationError[],
): void {
	const flags = (
		Object.keys(CASE_FACET_OF_ONLY_IF_CHANGED) as CaseFacetOnlyIfChanged[]
	).filter((flag) => operation[flag as keyof CaseOperation] === true);
	if (flags.length === 0) return;
	const property = (flag: CaseFacetOnlyIfChanged) =>
		CASE_FACET_OF_ONLY_IF_CHANGED[flag] === "owner" ? "owner_id" : "case_name";
	const words = (flag: CaseFacetOnlyIfChanged) =>
		CASE_FACET_OF_ONLY_IF_CHANGED[flag] === "owner" ? "owner" : "new name";
	const refuse = (
		flag: CaseFacetOnlyIfChanged,
		reason: "facet" | "never-blank" | "registration-name" | "placement",
		message: string,
		extra: Record<string, string> = {},
	) =>
		errors.push(
			opError(ctx, operation, "CASE_WRITE_ONLY_IF_CHANGED_INVALID", message, {
				reason,
				property: property(flag),
				...extra,
			}),
		);
	let placement:
		| { readonly ineligibility?: string; readonly sentence: string }
		| undefined
		| null = null;
	for (const flag of flags) {
		const facet = CASE_FACET_OF_ONLY_IF_CHANGED[flag];
		if (operation[facet] === undefined) {
			refuse(
				flag,
				"facet",
				`“${operation.id}” saves its ${words(flag)} only when it changed, but it saves no ${words(flag)}. You can choose one, or turn off saving it only when it changed.`,
			);
			continue;
		}
		// The worker and "no one" are never blank, so the owner they give is
		// saved every time, and HQ's build sets either one beside the update
		// map (`autoset_owner_id_for_*`), where no mode applies.
		const ownerKind = operation.owner?.kind;
		if (
			flag === "ownerOnlyIfChanged" &&
			(ownerKind === "acting-user" || ownerKind === "unowned")
		) {
			refuse(
				flag,
				"never-blank",
				`“${operation.id}” saves its owner only when it changed, but ${ownerKind === "acting-user" ? "the worker who submits the form" : "no one"} is never a blank answer, so the owner is saved every time. You can turn off saving it only when it changed.`,
			);
			continue;
		}
		if (
			flag === "nameOnlyIfChanged" &&
			operation.action === "own" &&
			ctx.form.type === "registration"
		) {
			refuse(
				flag,
				"registration-name",
				`“${ctx.form.name}” makes a new case, so its name has no earlier value to compare with. You can save the name every time.`,
			);
			continue;
		}
		if (placement === null)
			placement =
				operation.action === "own"
					? ownSlotRefusal(ctx, operation)
					: savedThroughSaveToCase(ctx, operation);
		if (placement === undefined) continue;
		refuse(
			flag,
			"placement",
			operation.action === "own"
				? `This form's case is saved through Save to Case, which can't save only changed answers. ${placement.sentence} You can save its ${words(flag)} every time, or change the form so Case Management can hold it.`
				: `“${operation.id}” is saved through Save to Case, which can't save only changed answers. You can save its ${words(flag)} every time instead.`,
			placement.ineligibility === undefined
				? {}
				: {
						ineligibility: placement.ineligibility,
						placementSentence: placement.sentence,
					},
		);
	}
}

/** A change other than the own arm that Nova saves through Save to Case. */
function savedThroughSaveToCase(
	ctx: OperationRuleContext,
	operation: CaseOperation,
): { readonly ineligibility?: string; readonly sentence: string } | undefined {
	const planned = planPlacements(ctx.doc, ctx.formUuid).placements.get(
		operation.uuid,
	);
	return planned?.placement.kind === "save-to-case"
		? { sentence: "" }
		: undefined;
}

/**
 * A registration's own arm creates the form's own case, and another change of
 * that case can run only after the create. On a form that loads its case, the
 * own arm and every other change of that case are held as written instead:
 * HQ's build appends Case Management's block after the authored content
 * (`app_manager/xform.py::XForm._create_casexml`), a device applies the
 * blocks in the form's order (Core's `CaseXmlParser`), and HQ's server sorts
 * one case's blocks stably by their first action
 * (`casexml/apps/case/xform.py::order_updates`). Two updates, or an update
 * and a close, of one existing case keep one result in both orders, and the
 * later block's value stands where it is present
 * (`lib/doc/caseOperationOrder.ts::caseEffectOrderDifferences` names the
 * later block, `lib/doc/casePlacements.ts::caseChangeOrderNotes` says so to
 * the builder).
 *
 * On a registration:
 * - a Save to Case update or close of the case Case Management creates
 *   stands before that create (`CASE_OPERATION_TARGET_INVALID` reason
 *   `before-managed-create`), which a device refuses;
 * - an authored block after the authored block that creates the case
 *   changes it in submitted order;
 * - any other change of the case that writes what the own arm writes
 *   (`CASE_WRITE_DUPLICATE_PROPERTY` reason `own-case`) or closes it
 *   (`CASE_OPERATION_CLOSES_OWN_CASE`) stands before the create too. A write
 *   through `via` counts on the case `via` reaches. Where such a change runs
 *   ahead of the create, what happens depends on the create's case id: a
 *   device that does not hold the case stops the submission at the update or
 *   close (Core's `CaseXmlParser.loadCase`); a device holding a case an
 *   earlier submission made under a keyed id applies the change first, and
 *   the create then overwrites the case's type and name
 *   (`CaseXmlParser.createCase` under `acceptCreateOverwrites`); HQ's server
 *   applies the create first (`casexml/apps/case/xform.py::order_updates`).
 *   Nova keeps one write of each property of the own case and lets no other
 *   change close it. No source CommCare HQ holds reaches this rule from a
 *   reading (`lib/commcare/reader/caseManagement/__tests__/ownCaseBeside.test.ts`).
 *
 * A retype of the own case where the own arm writes is the rolling type
 * proof's (`CASE_OPERATION_TARGET_TYPE_MISMATCH`).
 */
function ownCaseIndependenceFindings(
	ctx: OperationRuleContext,
	operations: readonly CaseOperation[],
): ValidationError[] {
	if (ctx.form.type !== "registration") return [];
	const own = operations.find((operation) => operation.action === "own");
	if (own === undefined) return [];
	const placements = planPlacements(ctx.doc, ctx.formUuid).placements;
	const ownPlacement = own.placement ?? placements.get(own.uuid)?.placement;
	const createsManagedCase =
		ownPlacement?.kind === "basic" &&
		ownPlacement.slot === "own" &&
		!operations.some(
			(candidate) =>
				candidate.action === "create" &&
				candidate.target.kind === "new" &&
				candidate.target.expr !== undefined,
		);
	const authoredOrder =
		ownPlacement?.kind === "save-to-case"
			? caseOperationsInSubmissionOrder(
					ctx.doc,
					ctx.formUuid,
					operations,
					new Map(
						operations.flatMap(({ uuid }) => {
							const placement = placements.get(uuid)?.placement;
							return placement === undefined
								? []
								: [[uuid, placement] as const];
						}),
					),
				)
			: [];
	const authoredCreateIndex = authoredOrder.indexOf(own);
	const ownKeys = (own.writes ?? []).map(caseWriteKeyOf);
	const errors: ValidationError[] = [];
	const duplicate = (operation: CaseOperation, property: string) =>
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_WRITE_DUPLICATE_PROPERTY",
				`“${operation.id}” saves ${property} to the case this form creates, before the form creates it. You can save ${property} in the form's own change instead.`,
				{
					reason: "own-case" satisfies CaseWriteDuplicateReason,
					property,
					ownOperationUuid: own.uuid,
				},
			),
		);
	for (const operation of operations) {
		if (operation.action === "own") continue;
		if (operation.target.kind !== "op" || operation.target.opUuid !== own.uuid)
			continue;
		const authored =
			placements.get(operation.uuid)?.placement.kind === "save-to-case";
		if (
			createsManagedCase &&
			(operation.action === "update" || operation.action === "close") &&
			operation.condition?.kind !== "match-none" &&
			authored
		) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_TARGET_INVALID",
					`“${operation.id}” reaches the new case before CommCare creates it. Choose a case the form already has or save this change in the form’s registration settings.`,
					{ reason: "before-managed-create" satisfies TargetInvalidReason },
				),
			);
			continue;
		}
		if (
			authoredCreateIndex >= 0 &&
			authored &&
			authoredOrder.indexOf(operation) > authoredCreateIndex
		) {
			// These are two submitted blocks. The first creates this exact
			// case ID, so the later block can update or close it in place.
			continue;
		}
		if (operation.action === "close" || operation.closeAfter === true)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_CLOSES_OWN_CASE",
					`“${operation.id}” closes the case this form creates, before the form creates it. You can set when the form closes its case in the form's settings instead.`,
					{ formType: ctx.form.type },
				),
			);
		if (own.name !== undefined && operation.rename !== undefined)
			duplicate(operation, "case_name");
		if (own.owner !== undefined && operation.owner !== undefined)
			duplicate(operation, "owner_id");
		for (const write of operation.writes ?? []) {
			const key = caseWriteKeyOf(write);
			if (
				(own.name !== undefined &&
					key.via === undefined &&
					key.property === "case_name") ||
				(own.owner !== undefined &&
					key.via === undefined &&
					key.property === "owner_id") ||
				ownKeys.some((ownKey) => sameCaseWriteKey(ownKey, key))
			)
				duplicate(operation, write.property);
		}
	}
	return errors;
}

/** The facets an update of the worker's record may not carry, each with
 * the words its refusal names it by. */
const WORKER_RECORD_FACETS = [
	["rename", "rename it"],
	["owner", "change its owner"],
	["closeAfter", "close it"],
	["retype", "change its type"],
	["retypeExpression", "change its type"],
	["retypeCondition", "choose when its type changes"],
	["links", "link it to another case"],
	["condition", "run on a condition"],
	["forEach", "run for each row of a repeat"],
] as const;

function directWorkerRecordUpdate(operation: CaseOperation): boolean {
	return (
		isWorkerRecordUpdate(operation) ||
		(operation.action === "update" &&
			operation.placement?.kind === "save-to-case" &&
			operation.placement.directSelectionId === true)
	);
}

/** The worker's record can only receive property updates, which may also
 * rename it or change its owner. Every update that reaches it, directly, by
 * an opening step's load, as an entry's own case or once per repeat row,
 * runs in submitted order: Core applies a form's case blocks block by block
 * (`CaseXmlParser`), and HQ's server keeps that order for one case's updates
 * (`casexml/apps/case/xform.py::get_case_updates` sorts each case's blocks
 * stably by their first action), so any number of updates of it beside one
 * another leave the device and HQ with the same record. */
function workerRecordFindings(
	ctx: OperationRuleContext,
	operations: readonly CaseOperation[],
): ValidationError[] {
	const errors: ValidationError[] = [];
	for (const operation of operations) {
		if (!addressesWorkerRecord(ctx.form, operation, ctx.module.caseType))
			continue;
		if (operation.action === "own") continue;
		if (
			operation.action !== "update" ||
			operation.caseType !== USERCASE_CASE_TYPE
		) {
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_TARGET_INVALID",
					"The worker's record is a commcare-user case, so only an update of commcare-user can save to it.",
					{ reason: "worker-record-type" satisfies WorkerRecordReason },
				),
			);
			continue;
		}
		const index =
			planPlacements(ctx.doc, ctx.formUuid).placements.get(operation.uuid)
				?.placement.kind === "advanced"
				? chainLoadOfTarget(ctx.doc, ctx.formUuid, operation.target)
				: undefined;
		const selectsWorker =
			index !== undefined &&
			formCaseSelections(ctx.doc, ctx.formUuid)[index]?.source.kind ===
				"worker-record";
		for (const [facet, words] of WORKER_RECORD_FACETS) {
			// Only a direct worker-record target can carry its own condition.
			if (facet === "condition" && directWorkerRecordUpdate(operation))
				continue;
			// The native facets can change the same row without changing its worker ID.
			if (
				(facet === "owner" || facet === "rename") &&
				(isWorkerRecordUpdate(operation) || selectsWorker)
			)
				continue;
			if (facet === "forEach" && directWorkerRecordUpdate(operation)) continue;
			const value = operation[facet];
			if (value === undefined || (Array.isArray(value) && value.length === 0))
				continue;
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_TARGET_INVALID",
					`The worker's record can only be updated, so “${operation.id}” can't ${words}.`,
					{ reason: "worker-record-facet" satisfies WorkerRecordReason, facet },
				),
			);
		}
	}
	return errors;
}

/**
 * Why the gate refuses a case type an operation names (its own, its retype's,
 * a link's) by the name alone: outside CommCare's case type grammar, or
 * longer than CommCare keeps (`CASE_OPERATION_INVALID_CASE_TYPE`).
 */
export function caseOperationCaseTypeNameProblem(
	caseType: string,
): "grammar" | "too-long" | undefined {
	if (!CASE_TYPE_REGEX.test(caseType)) return "grammar";
	if (caseType.length > MAX_CASE_TYPE_LENGTH) return "too-long";
	return undefined;
}

/** In this range every alternative takes the same authored writes. No later
 * operation can assume which type the new identity has. */
function validateCreateTypeChoice(
	ctx: OperationRuleContext,
	operation: TargetedCaseOperation,
	errors: ValidationError[],
): void {
	const choice = operation.typeChoice;
	if (choice === undefined) return;
	const runConditionReason = caseTypeChoiceRunConditionReason(choice);
	if (runConditionReason !== undefined && operation.condition !== undefined)
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_TYPE_CHOICE_INVALID",
				runConditionReason,
			),
		);
	const ordinarySystemLabel =
		RESERVED_CASE_OPERATION_TYPES.has(choice.otherwise) &&
		caseCreateHasNoManagedIdentity(operation);
	if (choice.reapplyPrimaryAtEnd || ordinarySystemLabel) {
		if (
			caseOperationCaseTypeNameProblem(choice.otherwise) !== undefined ||
			(RESERVED_CASE_OPERATION_TYPES.has(choice.otherwise) &&
				!ordinarySystemLabel)
		)
			errors.push(
				opError(
					ctx,
					operation,
					"CASE_OPERATION_INVALID_CASE_TYPE",
					"The initial case type must be a valid ordinary case type name.",
				),
			);
	} else validateCaseType(ctx, operation, choice.otherwise, errors);
	validatePredicateSlot(
		ctx,
		operation,
		choice.condition,
		operationSlot(ctx, operation, "case_operation_type_condition"),
		errors,
	);
	const compatibleWrites = choice.reapplyPrimaryAtEnd
		? (operation.writes ?? []).every(
				(write) =>
					write.via === undefined &&
					!(
						write.value.kind === "term" &&
						write.value.term.kind === "capture-link"
					),
			)
		: // Text beside a number on the two types is held as a type change's
			// own text is (`caseTypeFormula.ts::severalTypesOfBlockWrites`),
			// only where the document declares the property on both: a type
			// that declares it nowhere has no number for the text to sit
			// beside, and the write's own declaration there is the catalog's
			// guess, not the document's.
			writesFitCaseTypes(
				ctx,
				operation,
				new Set([operation.caseType, choice.otherwise]),
				ordinarySystemLabel ? choice.otherwise : undefined,
				true,
				true,
			);
	// The reference itself consumes the allocated ID, independent of the
	// type that supplies the downstream write's property schema.
	const consumers = (ctx.form.caseOperations ?? []).some((other) => {
		const consumer =
			other.action !== "own" &&
			(targetsCaseIdWithoutTypeAssertion(other) ||
				(other.target.kind === "op" && other.target.opUuid === operation.uuid))
				? { ...other, target: { kind: "session" } as const }
				: other;
		return caseOperationDependencyUuids({
			...consumer,
			links: consumer.links?.filter((link) => link.target?.kind !== "op"),
		}).has(operation.uuid);
	});
	const suppliesCaseList = Object.values(ctx.doc.modules).some((menu) => {
		const action = menu.caseListRegistrationForm;
		return (
			action?.kind === "always" &&
			action.formUuid === ctx.formUuid &&
			action.target?.kind === "created-case" &&
			action.target.operationUuid === operation.uuid
		);
	});
	const owners = [
		{ entity: "form" as const, uuid: ctx.formUuid },
		...[...ctx.fields.keys()].map((uuid) => ({
			entity: "field" as const,
			uuid,
		})),
	];
	let expressionConsumer = false;
	for (const owner of owners)
		for (const { expression } of expressionSlotValues(ctx.doc, owner))
			walkExpressionNodes(expression, (node) => {
				if (node.kind === "id-of" && node.opUuid === operation.uuid)
					expressionConsumer = true;
			});
	if (
		operation.typeCalculation !== undefined ||
		(choice.reapplyPrimaryAtEnd &&
			(ctx.form.type !== "survey" ||
				operation.forEach !== undefined ||
				ctx.form.caseOperations?.length !== 1)) ||
		(choice.keepPrimaryGuardLabel &&
			(choice.reapplyPrimaryAtEnd ||
				ctx.form.type !== "survey" ||
				operation.forEach !== undefined ||
				planPlacements(ctx.doc, ctx.formUuid).placements.get(operation.uuid)
					?.placement.kind !== "save-to-case")) ||
		choice.otherwise === operation.caseType ||
		operation.target.kind !== "new" ||
		operation.target.idFrom !== undefined ||
		operation.target.expr !== undefined ||
		(operation.links?.length ?? 0) > 0 ||
		operation.closeAfter === true ||
		ctx.form.entryCaseCreations?.includes(operation.uuid) === true ||
		expressionContainsIdOf(choice.condition) ||
		consumers ||
		expressionConsumer ||
		suppliesCaseList ||
		!compatibleWrites
	)
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_TYPE_CHOICE_INVALID",
				"A create that chooses between case types needs a new case, compatible saved properties, and no connected case changes.",
			),
		);
}

/** HQ appends the managed own change after the authored blocks. Its
 * local destinations are those of a final update of the selected case. */
function ownSubmissionOrder(
	ctx: OperationRuleContext,
	own: CaseOperation,
	ownType: string,
	placements: ReturnType<typeof planPlacements>["placements"],
) {
	const asUpdate: CaseOperation = {
		uuid: own.uuid,
		id: own.id,
		action: "update",
		caseType: ownType,
		target: { kind: "session" },
		writes: own.writes ?? [],
	};
	return analyzeCaseOperationTargetOrder(
		ctx.doc,
		ctx.formUuid,
		[
			...orderedCaseOperations(ctx.form).filter(
				({ uuid }) => uuid !== own.uuid,
			),
			asUpdate,
		],
		new Map([...placements].filter(([uuid]) => uuid !== own.uuid)),
	);
}

/** The generated block keeps the types that fixed its wire shape. A required
 * link can make an earlier conversion conditional, though, so a later saved
 * property must also fit the case left behind when the conversion skips.
 * Android can also supply a different type from the previous form,
 * including to a change that only saves an answer. */
function savedWriteTargets(
	ctx: OperationRuleContext,
	operations: readonly CaseOperation[],
	placements: ReturnType<typeof planPlacements>["placements"],
	order: ReturnType<typeof analyzeCaseOperationTargetOrder>,
): {
	targets: ReadonlyMap<Uuid, ReadonlySet<string>>;
	comparisons: ReadonlyMap<Uuid, CaseOperation>;
} {
	const comparisons = new Map<Uuid, CaseOperation>();
	if (!savedWriteTypesDependOnLayout(ctx.doc, ctx.formUuid, operations))
		return { targets: order.directTargetTypes, comparisons };
	// A plain answer can use a Case Management load before or after
	// publish. It writes the same carried ID as a Save to Case block.
	const saved = operations.filter(
		(op) => op.writes?.length && placements.has(op.uuid),
	);
	if (!saved.length) return { targets: order.directTargetTypes, comparisons };
	const targets = new Map<Uuid, ReadonlySet<string>>(order.directTargetTypes);
	const entries = caseLinkEntriesOf(ctx.doc, ctx.formUuid);
	for (const entry of entries) {
		const effects = directLinkEffects(
			ctx.doc,
			ctx.formUuid,
			ctx.module.caseType,
			order,
			entry,
			operations,
		);
		for (const operation of saved) {
			const incoming = effects.get(operation.uuid)?.incoming;
			if (!incoming?.size) continue;
			const prior = targets.get(operation.uuid);
			const declared = operationCaseType(ctx.doc, ctx.formUuid, operation);
			// A conditional retype already checks its answers against both
			// outcomes. Returning through Previous with one of those types
			// adds no destination for this block, though it can for others.
			if (
				operation.action === "update" &&
				entry === ctx.formUuid &&
				prior === undefined
			) {
				const local = severalTypesOfBlockWrites(operation, declared);
				if (
					local &&
					[...incoming].every((type) => local.has(type)) &&
					operation.writes?.every(
						(write) =>
							!write.via && caseWriteValueField(write.value)?.link === false,
					)
				)
					continue;
			}
			// Previous can return the very type this form's appended update
			// already reaches. The reader checks its keyed creates separately.
			// Widen only for a new destination. A connection or file still
			// needs checking from every origin, even on the original entry.
			if (
				operation.action === "own" &&
				entry === ctx.formUuid &&
				declared !== undefined &&
				CASE_LOADING_FORM_TYPES.has(ctx.form.type) &&
				isManagedSelectedCasePlacement(operation.placement) &&
				!operation.writes?.some(
					(write) =>
						write.via ||
						(write.value.kind === "term" &&
							write.value.term.kind === "capture-link"),
				)
			) {
				if (incoming.size === 1 && incoming.has(declared)) continue;
				const local = ownSubmissionOrder(
					ctx,
					operation,
					declared,
					placements,
				).directTargetTypes.get(operation.uuid);
				// The order analysis includes every type on the menu. An
				// Advanced list offers only its primary type until Search.
				const searchTypes =
					operation.placement?.kind === "advanced"
						? ctx.module.caseListConfig?.additionalCaseTypes
						: undefined;
				if (
					[...incoming].every(
						(type) =>
							type === declared ||
							(local?.has(type) && !searchTypes?.includes(type)),
					)
				)
					continue;
			}
			targets.set(
				operation.uuid,
				new Set([...(prior ?? (declared ? [declared] : [])), ...incoming]),
			);
		}
	}
	// Previous can hand back a record from a shared entry. Each entry
	// already checks the direct answers against its own destination.
	// Unless a new type can arrive, only the other writes still need
	// agreement across entries. Keep all targets for the ordering checks.
	if (entries.length > 1) {
		for (const operation of saved) {
			const reached = targets.get(operation.uuid);
			if (
				!reached ||
				reached.size < 2 ||
				order.directTargetTypes.has(operation.uuid) ||
				operation.action === "create" ||
				operation.retype ||
				operation.retypeExpression ||
				!operation.writes
			)
				continue;
			// A typed lookup, unlike a direct ID, still names the original type.
			const destinations = new Set(
				entries.map((entry) =>
					entryOperationCaseType(ctx.doc, entry, operation),
				),
			);
			if (![...reached].every((type) => destinations.has(type))) continue;
			const writes = operation.writes.filter(
				({ value, via }) =>
					via ||
					caseWriteValueField(caseWriteCalendarDayRead(ctx.doc, value) ?? value)
						?.link !== false,
			);
			if (writes.length !== operation.writes.length)
				comparisons.set(operation.uuid, { ...operation, writes });
		}
	}
	return { targets, comparisons };
}

/** The types `operation`'s writes may reach, given the types its case may
 *  hold where it runs (`incomingTypes`): a type change of its own adds the
 *  type it gives, and one under a condition keeps the incoming types too. */
function typesWrittenBy(
	operation: CaseOperation,
	incomingTypes: ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
	return incomingTypes === undefined
		? undefined
		: (possibleCaseOperationWriteTypes(operation, incomingTypes) ??
				(operation.retypeCondition !== undefined &&
				operation.retypeCondition.kind !== "match-all"
					? incomingTypes
					: undefined));
}

/**
 * Whether `operation`, a block whose own text write stands by the
 * text-beside-a-number hold, is the shape CommCare HQ's editor makes and both
 * case processors walk: a create, under no condition of its own, whose type
 * a calculation or a condition chooses (written alike, as the create's
 * `case_type` calculation), with no type change in the block or one a
 * calculation gives on every run, no link and no close, each write saved on
 * every run. Core's runtime creates the case and then applies the block's
 * update in order, the type first (`CaseXmlParser.createCase` then
 * `updateCase`), and HQ's server does the same (`update_strategy.py::
 * _apply_create_action` then `_apply_update_action`), so both keep the text
 * `'007'` as written whatever type the case is left with
 * (`proof/editors/test_save_to_case_type_expression.py::
 * test_hq_applies_both_case_type_calculations_in_a_single_save_to_case_block`,
 * open and bounded calculations, retyped and not). Neither runtime reads a
 * property's declared type. A type change under a condition, a fixed type
 * change, an update block's own type change, and a create under a condition,
 * with links, a close or a conditional write have no such exhibit.
 */
function sameBlockTextWalked(operation: CaseOperation): boolean {
	return (
		operation.action === "create" &&
		operation.condition === undefined &&
		(operation.typeExpression !== undefined ||
			(operation.typeChoice !== undefined &&
				!operation.typeChoice.reapplyPrimaryAtEnd)) &&
		operation.retype === undefined &&
		operation.retypeCondition === undefined &&
		operation.links === undefined &&
		operation.closeAfter === undefined &&
		operation.closeCondition === undefined &&
		(operation.writes ?? []).every(
			(write) =>
				write.condition === undefined &&
				write.via === undefined &&
				write.onlyIfChanged === undefined &&
				write.requiresPresentAnswer === undefined,
		)
	);
}

/**
 * The changes of `formUuid` the gate holds by every type their case may hold
 * where they run although those types do not declare alike a property they
 * write, beyond the walked shapes: a change of a case an earlier conditional
 * or calculated type change of the form may have retyped, or of a menu's
 * several types (a change
 * `analyzeCaseOperationTargetOrder` names in `directTargetTypes` but not in
 * `typeChangesMet`), whose writes fit those types only as `writesFitCaseTypes`
 * holds possible types; a change a keyed create's met type reaches, where two
 * of its types declare a property it writes unlike (the walked met shape is a
 * type that declares it nowhere); and Case Management's own change of the form's case
 * where an earlier keyed create of another type may name that case and that
 * type declares a property the own change writes as another kind. A device
 * and CommCare HQ's server save the text as written whatever the type (Core's
 * `CaseXmlParser.updateCase`, HQ's `update_strategy.py::
 * _apply_update_action`); no native walk shows these shapes yet, so a
 * reading names them as not yet held (`reader/caseManagement/index.ts::
 * settleCaseChanges`).
 */
export function changesHeldAcrossUnlikeDeclarations(
	doc: BlueprintDoc,
	formUuid: Uuid,
	moduleUuid: Uuid,
	previousType?: (
		caseType: string,
		property: string,
	) => CasePropertyDataType | undefined,
): ReadonlySet<Uuid> {
	const form = doc.forms[formUuid];
	const module = doc.modules[moduleUuid];
	const found = new Set<Uuid>();
	if (form === undefined || module === undefined) return found;
	const operations = orderedCaseOperations(form);
	const ctx = operationRuleContext(doc, form, module, formUuid, moduleUuid);
	// A block whose own type change may leave its case under a type that
	// declares a property it writes a number beside one that holds it as
	// text, where the write's own check lets a text value through only by
	// that hold (`expression/textHeldBesideNumber.ts`): held as written,
	// named where no walk shows it (`sameBlockTextWalked` names the one an
	// exhibit walks). A number, a copied case value or a value of no known
	// type needs no hold, and the block stays held where it was.
	for (const uuid of textWritesHeldBesideNumber(
		doc,
		formUuid,
		ctx.lookupTables,
	).keys()) {
		const operation = operations.find((one) => one.uuid === uuid);
		if (operation === undefined || !sameBlockTextWalked(operation))
			found.add(uuid);
	}
	// Even the first change can receive a case that the preceding form
	// converted before handing its ID to this one.
	const placements = planPlacements(doc, formUuid).placements;
	const placed = placedOperations(operations, placements);
	if (
		operations.length < 2 &&
		!savedWriteTypesDependOnLayout(doc, formUuid, placed)
	)
		return found;
	const order = analyzeCaseOperationTargetOrder(
		doc,
		formUuid,
		operations,
		placements,
	);
	const { targets, comparisons } = savedWriteTargets(
		ctx,
		placed,
		placements,
		order,
	);
	// Android can pass a case whose type no block in this form names.
	// If only this write uses the property there, the export gives the
	// reader no declaration. Consult the previous one only for that type.
	let carried: Set<string> | undefined;
	const carriedDeclaration = (caseType: string, property: string) => {
		const previous = previousType?.(caseType, property);
		if (previous === undefined) return;
		if (!carried) {
			carried = new Set();
			for (const entry of caseLinkEntriesOf(doc, formUuid))
				for (const types of automaticCarriedTypes(doc, entry)?.values() ?? [])
					for (const type of types) carried.add(type);
		}
		return carried.has(caseType) ? previous : undefined;
	};
	const declaration = (caseType: string, property: string) => {
		const declared = operationProperty(ctx, caseType, property);
		return declared === undefined
			? undefined
			: JSON.stringify([
					declared.data_type ?? "text",
					(declared.options ?? []).map(({ value }) => value).sort(),
				]);
	};
	// Two types declare a saved property differently. With prior types,
	// at least one declaration must come from a newly reached type.
	const declaredUnlike = (
		writes: CaseOperation["writes"],
		types: ReadonlySet<string>,
		prior?: ReadonlySet<string>,
	) =>
		(writes ?? []).some((write) => {
			if (
				write.via !== undefined ||
				Object.hasOwn(WRITABLE_STANDARD_CASE_PROPERTY_WORDS, write.property)
			)
				return false;
			const declarations = new Set<string>();
			const carriedTypes: string[] = [];
			let added = false;
			for (const type of types) {
				const one = declaration(type, write.property);
				if (one === undefined) {
					if (prior && !prior.has(type)) {
						const held = carriedDeclaration(type, write.property);
						if (held !== undefined) carriedTypes.push(held);
					}
					continue;
				}
				declarations.add(one);
				if (!prior?.has(type)) added = true;
			}
			if (added && declarations.size > 1) return true;
			if (!carriedTypes.length) return false;
			for (const type of types) {
				const current = textHoldDeclaration(
					operationProperty(ctx, type, write.property),
				);
				if (current !== undefined) carriedTypes.push(current);
			}
			return textHeldBesideNumber(carriedTypes);
		});
	for (const operation of operations) {
		const direct = order.directTargetTypes.get(operation.uuid);
		const saved = targets.get(operation.uuid);
		// A skipped conversion can add a destination. Keep the write's own
		// declaration where that type has none, and leave incompatible
		// destinations to the ordinary target-type finding.
		if (saved && saved.size > (direct?.size ?? 1)) {
			const declared = operationCaseType(doc, formUuid, operation);
			const prior = typesWrittenBy(
				operation,
				direct ?? new Set(declared ? [declared] : []),
			);
			const reached = typesWrittenBy(operation, saved);
			const compare = comparisons.get(operation.uuid) ?? operation;
			if (
				reached &&
				declaredUnlike(compare.writes, reached, prior) &&
				writesFitCaseTypes(ctx, compare, reached, undefined, true)
			)
				found.add(operation.uuid);
		}
		if (operations.length < 2) continue;
		const met = order.typeChangesMet.get(operation.uuid);
		if (met !== undefined) {
			// The walked met shape is a type that declares the property nowhere.
			if (declaredUnlike(operation.writes, met.types))
				found.add(operation.uuid);
			continue;
		}
		const written = typesWrittenBy(operation, direct);
		if (
			written !== undefined &&
			written.size > 1 &&
			!writesFitCaseTypes(ctx, operation, written) &&
			writesFitCaseTypes(ctx, operation, written, undefined, true)
		)
			found.add(operation.uuid);
	}
	const own = operations.find((operation) => operation.action === "own");
	const ownType = module.caseType;
	if (
		operations.length < 2 ||
		own === undefined ||
		ownType === undefined ||
		!CASE_LOADING_FORM_TYPES.has(form.type)
	)
		return found;
	const ownMet = ownSubmissionOrder(
		ctx,
		own,
		ownType,
		placements,
	).typeChangesMet.get(own.uuid);
	if (ownMet === undefined) return found;
	if (
		(own.writes ?? []).some(
			(write) =>
				write.via === undefined &&
				!Object.hasOwn(WRITABLE_STANDARD_CASE_PROPERTY_WORDS, write.property) &&
				[...ownMet.types].some((caseType) => {
					const other = declaration(caseType, write.property);
					return (
						caseType !== ownType &&
						other !== undefined &&
						other !== declaration(ownType, write.property)
					);
				}),
		)
	)
		found.add(own.uuid);
	return found;
}

/** The same direct write must have the same storage contract on every
 * possible case type. Labels and the order of the same choice codes have
 * no effect on the saved value. */
/**
 * Whether each property `operation` writes has one meaning on every type in
 * `caseTypes`: each declares it, as the same data type with the same choices.
 *
 * With `possibleTypes`, a type that declares the property nowhere takes the
 * write's own declaration (the catalog notes the property there,
 * `caseManagement/catalog.ts`, `caseOperationMutations.ts`), and a property
 * one type declares as text and another as a number fits too. A device and CommCare HQ's server save a case change's
 * text as written whatever the case's type (Core's `CaseXmlParser.updateCase`,
 * HQ's `update_strategy.py::_apply_update_action`), so a text answer stays its
 * text on a case whose type declares the property a number, which reads
 * `007` as seven and `blue` as no number, as a retype's retained text does.
 * Preview keeps that text as written; an answer it can prove is a number
 * saves as that number. With `everyTypeDeclares` too, text beside a number
 * fits only where the document's own catalog (`doc.caseTypes`, not the
 * effective one, which gives a type that declares the property nowhere the
 * write's own declaration) declares the property on every type, as a create
 * whose type a condition chooses asks (`validateCreateTypeChoice`); types
 * that hold it alike fit as before.
 */
function writesFitCaseTypes(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	caseTypes: ReadonlySet<string>,
	ordinarySystemLabel?: string,
	possibleTypes = false,
	everyTypeDeclares = false,
): boolean {
	return (operation.writes ?? []).every((write) => {
		const capture =
			write.value.kind === "term" && write.value.term.kind === "capture-link";
		if (write.via !== undefined || capture) {
			// A carried load may save through a connection or save a file
			// link. Neither is a direct write on a create with a type choice.
			if (!possibleTypes || everyTypeDeclares) return false;
			const place = planPlacements(ctx.doc, ctx.formUuid).placements.get(
				operation.uuid,
			)?.placement;
			if (place?.kind !== "basic" && place?.kind !== "advanced") return false;
			if (write.via !== undefined) {
				// Check the path from every possible starting case. A typed
				// path must reach the same destination. A retained untyped
				// path has no declared destination and keeps its own checks.
				const problems: ValidationError[] = [];
				const destinations = new Set<string | undefined>();
				for (const origin of caseTypes)
					destinations.add(
						validateVia(ctx, operation, write, write.via, origin, problems),
					);
				return !problems.length && destinations.size === 1;
			}
			return [...caseTypes].every((type) => {
				const property = operationProperty(ctx, type, write.property);
				return (
					(property?.data_type ?? "text") === "text" &&
					!property?.options?.length
				);
			});
		}
		if (Object.hasOwn(WRITABLE_STANDARD_CASE_PROPERTY_WORDS, write.property))
			return true;
		const signature = (caseType: string) => {
			if (caseType === ordinarySystemLabel) return JSON.stringify(["text", []]);
			const property = operationProperty(ctx, caseType, write.property);
			return property === undefined
				? undefined
				: JSON.stringify([
						property.data_type ?? "text",
						(property.options ?? []).map(({ value }) => value).sort(),
					]);
		};
		const signatures = new Set(Array.from(caseTypes, signature));
		// A type that declares the property nowhere takes the write's own.
		if (possibleTypes && signatures.size > 1) signatures.delete(undefined);
		if (signatures.has(undefined)) return false;
		if (signatures.size === 1) return true;
		if (!possibleTypes) return false;
		if (
			everyTypeDeclares &&
			[...caseTypes].some(
				(caseType) =>
					caseType !== ordinarySystemLabel &&
					!(ctx.doc.caseTypes ?? []).some(
						(declared) =>
							declared.name === caseType &&
							declared.properties.some(
								(property) => property.name === write.property,
							),
					),
			)
		)
			return false;
		const dataTypes = new Set<string>();
		for (const one of signatures) {
			const [dataType, choices] = JSON.parse(one as string) as [
				string,
				string[],
			];
			if (choices.length > 0) return false;
			dataTypes.add(dataType);
		}
		return (
			dataTypes.has("text") &&
			[...dataTypes].every(
				(dataType) => dataType === "text" || NUMERIC_DATA_TYPES.has(dataType),
			)
		);
	});
}

function validateCaseType(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	caseType: string,
	errors: ValidationError[],
): void {
	if (caseOperationCaseTypeNameProblem(caseType) !== undefined) {
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_INVALID_CASE_TYPE",
				`Case type "${caseType}" holds only letters, digits, underscores, or hyphens, and is at most ${MAX_CASE_TYPE_LENGTH} characters.`,
			),
		);
	}
	// CommCare uses the same persisted record type whether the form or a
	// Search result claims a case. Link targets still go through the normal
	// checks and execution against the worker's approved case context.
	if (operation.action === "create" && caseType === CASE_CLAIM_CASE_TYPE)
		return;
	if (!ctx.caseTypesByName.has(caseType)) {
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_UNKNOWN_CASE_TYPE",
				`Case type "${caseType}" is not declared in this app.`,
			),
		);
	}
	if (RESERVED_CASE_OPERATION_TYPES.has(caseType)) {
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_RESERVED_CASE_TYPE",
				`Case type "${caseType}" is platform-owned and cannot be changed by a Nova case operation.`,
			),
		);
	}
}

function validateTarget(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	target: CaseTarget,
	priorCreates: ReadonlyMap<Uuid, CaseOperation>,
	slot: FormExpressionSlotRef,
	errors: ValidationError[],
): void {
	switch (target.kind) {
		case "new":
			if (target.expr !== undefined)
				validateTarget(
					ctx,
					operation,
					{ kind: "expression", expr: target.expr },
					priorCreates,
					slot,
					errors,
				);
			return;
		// The worker's record is always there; `workerRecordFindings` holds
		// which operation may target it.
		case "worker-record":
			return;
		case "session":
			if (!ctx.sessionCaseAvailable) {
				errors.push(
					opError(
						ctx,
						operation,
						"CASE_OPERATION_SESSION_UNAVAILABLE",
						"The session target is available only when the module selects one case before opening its forms.",
						{
							reason: (slot.slot === "case_operation_link_target_expression"
								? "link-target"
								: "target") satisfies SessionUnavailableReason,
						},
					),
				);
			}
			return;
		case "expression": {
			if (
				target.expr.kind === "term" &&
				target.expr.term.kind === "literal" &&
				typeof target.expr.term.value === "string"
			) {
				const prepared = prepareCaseScalarTextValue(
					target.expr.term.value,
					"reject",
				);
				if (!prepared.ok && prepared.reason === "blank") {
					errors.push(
						opError(
							ctx,
							operation,
							"CASE_OPERATION_TARGET_INVALID",
							`Case operation "${operation.id}" has a blank runtime case target. A calculated target must contain a case id after CommCare-compatible boundary whitespace is removed.`,
							{ reason: "blank-target" satisfies TargetInvalidReason },
						),
					);
				}
			}
			const exactCreateId =
				slot.slot === "case_operation_target_expression" &&
				operation.action === "create" &&
				operation.target.kind === "new" &&
				operation.target.expr !== undefined;
			const readsSelectedRow =
				caseSelectionCardinality(ctx.module) === "multiple" &&
				caseOperationRunsPerSelectedCase(operation);
			if (
				exactCreateId &&
				operation.forEach === undefined &&
				!readsSelectedRow
			) {
				let readsKeyedId = false;
				walkExpressionNodes(target.expr, (node) => {
					if (node.kind !== "id-of") return;
					const create = priorCreates.get(node.opUuid);
					if (
						create?.target?.kind === "new" &&
						create.target.idFrom !== undefined
					)
						readsKeyedId = true;
				});
				if (readsKeyedId)
					errors.push(
						opError(
							ctx,
							operation,
							"CASE_OPERATION_TARGET_INVALID",
							"The form sets this case ID when it opens, before a keyed case has an ID. Choose a value available when the form opens.",
							{ reason: "id-of-target" satisfies TargetInvalidReason },
						),
					);
			}
			if (!exactCreateId && expressionContainsIdOf(target.expr)) {
				errors.push(
					opError(
						ctx,
						operation,
						"CASE_OPERATION_TARGET_INVALID",
						"This runtime target is already the known output of a create operation. Target that operation directly so type, order, and repeat correlation stay explicit.",
						{ reason: "id-of-target" satisfies TargetInvalidReason },
					),
				);
			}
			validateExpressionSlot(ctx, operation, target.expr, slot, errors);
			return;
		}
		case "op": {
			const producer = priorCreates.get(target.opUuid);
			if (producer === undefined) {
				errors.push(
					opError(
						ctx,
						operation,
						"CASE_OPERATION_REFERENCE_ORDER",
						`Operation "${operation.id}" must reference an earlier create operation.`,
					),
				);
				return;
			}
			validateRepeatReference(ctx, operation, producer, errors);
			return;
		}
	}
}

type OperationScalarSlot =
	| "case_operation_target_expression"
	| "case_operation_condition"
	| "case_operation_close_condition"
	| "case_operation_name"
	| "case_operation_owner"
	| "case_operation_type_condition"
	| "case_operation_owner_condition"
	| "case_operation_later_owner"
	| "case_operation_later_owner_condition"
	| "case_operation_rename"
	| "case_operation_rename_condition";
function operationSlot(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	slot: OperationScalarSlot,
): FormExpressionSlotRef {
	return {
		entity: "form",
		uuid: ctx.formUuid,
		slot,
		member: { operationUuid: operation.uuid },
	};
}

function validateExpressionSlot(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	expression: Expression,
	slot: FormExpressionSlotRef,
	errors: ValidationError[],
	options: { readonly fieldOwnsAssignment?: boolean } = {},
): void {
	const typeContext = slotContext(
		ctx.doc,
		slot,
		ctx.lookupTables,
		slot.slot === "case_operation_write_value" && ctx.form.shadowOf
			? { sharedEntryUuid: ctx.form.uuid }
			: undefined,
	);
	if (typeContext === undefined) {
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_EXPRESSION_TYPE",
				`An expression in case operation "${operation.id}" has no valid owning slot.`,
			),
		);
		return;
	}
	const result = checkExpression(
		expression,
		withFormChildren(ctx.doc, typeContext),
	);
	const typeErrors = slotTypeErrors(result, options.fieldOwnsAssignment);
	if (typeErrors.length > 0)
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_EXPRESSION_TYPE",
				`An expression in case operation "${operation.id}" is not valid here: ${typeErrors.map((error) => error.message).join("; ")}`,
				// The midnight reason names the whole finding only when every error
				// is a write's lost clock; otherwise a refused comparison between
				// moments (or else the first error) rides as `checkCode` and
				// `checkReason`, so that comparison takes its own copy.
				typeErrors.every(
					(error) =>
						error.code === "expected-value" && error.reason === "clock-lost",
				)
					? { reason: "clock-lost" }
					: checkErrorDetails(
							typeErrors.find((error) => error.instant !== undefined) ??
								typeErrors[0],
							typeContext,
						),
			),
		);
	// A link to a captured file is printed as the capture's URL node by case
	// emission, never through an expression, so it has no printing to try.
	else if (
		result.errors.length === 0 &&
		caseWriteValueField(expression)?.link !== true
	)
		validateOnDeviceExpression(ctx, operation, expression, typeContext, errors);
	validateCaseSnapshotUse(
		ctx,
		operation,
		expressionUsesCaseSnapshot(expression, typeContext),
		errors,
	);
	walkExpression(expression, {
		visitExpression(node) {
			if (node.kind === "id-of")
				validateIdOfReference(ctx, operation, node.opUuid, typeContext, errors);
		},
		visitTerm(term, path) {
			validateOperationTerm(
				ctx,
				operation,
				term,
				expressionContextAtPath(expression, typeContext, path),
				errors,
			);
		},
	});
}

function validateTextExpression(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	expression: Expression | undefined,
	facet: "create name" | "owner" | "rename",
	slot: FormExpressionSlotRef,
	errors: ValidationError[],
	options: { readonly fieldOwnsAssignment?: boolean } = {},
): void {
	if (expression === undefined) return;
	const locationTerms: Term[] = [];
	walkExpressionTerms(expression, (term) => {
		if (
			term.kind === "fixed-location" ||
			term.kind === "owner-location-at-level"
		) {
			locationTerms.push(term);
		}
	});
	if (
		locationTerms.length > 0 &&
		(facet !== "owner" ||
			expression.kind !== "term" ||
			(expression.term.kind !== "fixed-location" &&
				expression.term.kind !== "owner-location-at-level"))
	) {
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_EXPRESSION_TYPE",
				"A place destination must be the complete case-owner value; it cannot be nested inside another calculation or used for a case name or rename.",
			),
		);
	}
	validateExpressionSlot(ctx, operation, expression, slot, errors, options);
	if (
		expression.kind !== "term" ||
		expression.term.kind !== "literal" ||
		typeof expression.term.value !== "string"
	) {
		return;
	}
	const allowsEmptyName =
		facet === "create name" &&
		operation.action === "create" &&
		operation.placement?.kind === "save-to-case" &&
		operation.placement.createScalars?.noTextGuard === true;
	const nativeRename =
		facet === "rename" && operation.placement?.kind === "save-to-case"
			? operation.placement
			: undefined;
	// An unguarded Save to Case update can intentionally clear an owner.
	// The initial owner and a later update on one create are distinct slots.
	const nativeOwner =
		facet !== "owner" || operation.placement?.kind !== "save-to-case"
			? undefined
			: slot.slot === "case_operation_later_owner"
				? operation.ownerAfterCreate?.nativeUpdate
				: operation.action === "update"
					? operation.placement.nativeOwnerUpdate
					: undefined;
	const allowsEmptyOwner = nativeOwner !== undefined && !nativeOwner.guarded;
	const blank =
		allowsEmptyName || nativeRename?.noRenameGuard || allowsEmptyOwner
			? "allow"
			: "reject";
	const prepared =
		(nativeRename?.rawRename && nativeRename.noRenameGuard) ||
		(nativeOwner?.raw && allowsEmptyOwner)
			? prepareNativeCaseScalarTextValue(expression.term.value, blank)
			: prepareCaseScalarTextValue(expression.term.value, blank);

	if (prepared.ok) return;
	errors.push(
		opError(
			ctx,
			operation,
			"CASE_OPERATION_EXPRESSION_TYPE",
			prepared.reason === "blank"
				? `Case operation "${operation.id}" has a blank ${facet}. Names, renames, and explicit owners must contain a value after CommCare-compatible boundary whitespace is removed.`
				: `Case operation "${operation.id}" has a ${facet} longer than ${MAX_CASE_SCALAR_TEXT_LENGTH} UTF-16 code units after boundary control characters are removed.`,
		),
	);
}

function validatePredicateSlot(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	predicate: Expression | undefined,
	slot: FormExpressionSlotRef,
	errors: ValidationError[],
): void {
	if (predicate !== undefined)
		validateExpressionSlot(ctx, operation, predicate, slot, errors);
}

/** The id each session value a form's case changes read prints as, from
 * the entry that opens the form in `moduleUuid`: an answer of the document
 * per menu and form, read from the document's one entry-metadata
 * projection. */
const entryDatumIdOf = documentAnswerBy(
	"caseOperationEntryDatumIds",
	(moduleUuid: Uuid, formUuid: Uuid) => [moduleUuid, formUuid],
	(doc: BlueprintDoc, moduleUuid: Uuid, formUuid: Uuid) =>
		entryDatumIdResolver(
			entryDatumIds(
				doc,
				formLinkProjectionContext(doc, { entryMetadataOnly: true }),
				moduleUuid,
				formUuid,
			),
		),
);
function operationDatumId(
	ctx: OperationRuleContext,
): ReturnType<typeof entryDatumIdResolver> {
	return entryDatumIdOf(ctx.doc, ctx.moduleUuid, ctx.formUuid);
}

/**
 * Typed target compatibility is decided before emission. The remaining dry
 * run is a totality backstop for context-free emitter guards (match functions,
 * relation cardinality, and future guarded arms), not the semantic source for
 * facts such as whether a property-backed date calculation starts from a
 * datetime. The canonical AST carries property identity, not its resolved
 * type, so only the shared ExpressionContext-aware classifier can make that decision.
 */
function validateOnDeviceExpression(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	expression: Expression,
	typeContext: ExpressionContext,
	errors: ValidationError[],
): void {
	// A capture's link is printed as the capture's address, never as an
	// expression, so a whole capture-link value has no on-device form to check.
	if (expression.kind === "term" && expression.term.kind === "capture-link")
		return;
	const compatibilityIssue = findOnDeviceDateAddIssue(expression, typeContext);
	if (compatibilityIssue !== undefined) {
		errors.push(
			onDeviceDateAddOperationError(ctx, operation, compatibilityIssue),
		);
		return;
	}
	try {
		toWire(expression, {
			target: "xform",
			types: typeContext,
			...(typeContext.form === undefined
				? {}
				: {
						form: formNodeProjection(ctx.doc, typeContext.form, {
							surface: "wire",
						}),
					}),
			bindings: {
				datumId: (ref) => operationDatumId(ctx)(ref),
				formFields: identityBindings(typeContext.form?.fields.keys() ?? []),
				operationIds: identityBindings(typeContext.profile.operationIds),
				...(typeContext.profile.selectedCaseRowType !== undefined && {
					selectedCaseRowId: w.current([w.attr("id")]),
				}),
				lookup: {
					naming: inertLookupWireNaming(),
					instanceScope: "xform",
				},
			},
		});
	} catch (error) {
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_EXPRESSION_TYPE",
				`An expression in case operation "${operation.id}" cannot run on device: ${errorMessage(error)}`,
			),
		);
	}
}

function onDeviceDateAddOperationError(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	issue: OnDeviceDateAddIssue,
): ValidationError {
	const reason =
		issue.reason === "datetime-base"
			? "it starts from a date and time, and running it on the device would discard the time"
			: `it adds calendar-relative ${issue.expression.interval}, which the device cannot calculate faithfully`;
	return opError(
		ctx,
		operation,
		"CASE_OPERATION_EXPRESSION_TYPE",
		`An expression in case operation "${operation.id}" cannot run on device because ${reason}. Use a whole date with seconds, minutes, hours, days, or weeks, or rewrite the calculation.`,
		{
			reason: issue.reason,
			interval: issue.expression.interval,
		},
	);
}

function identityBindings(values: Iterable<Uuid>): ReadonlyMap<Uuid, WireExpr> {
	return new Map([...values].map((uuid) => [uuid, w.form([`__nova_${uuid}`])]));
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function validateOperationTerm(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	term: Term,
	typeContext: ExpressionContext,
	errors: ValidationError[],
): void {
	if (term.kind !== "field") return;
	const field = ctx.fields.get(term.uuid);
	if (field === undefined) return;
	const fieldRepeat = field.repeat;
	const operationRepeat = operation.forEach?.repeat;
	const form = typeContext.form;
	const candidate = typeContext.contextNode;
	// A bracket evaluates against the candidate's enclosing rows. current()
	// still reads from the original case operation's form node.
	const candidatePath =
		typeContext.inFormStepTest &&
		term.spelling !== "current" &&
		candidate !== undefined &&
		form !== undefined
			? (typeContext.formNodeGraph ?? formNodeGraph(form)).path(candidate)
			: undefined;
	const operationPath = candidatePath
		? candidatePath.flatMap((node) =>
				node.kind === "field" &&
				node.role === undefined &&
				ctx.fields.get(node.uuid)?.kind === "repeat"
					? [node.uuid]
					: [],
			)
		: operationRepeat === undefined
			? []
			: (ctx.fields.get(operationRepeat)?.repeatPath ?? []);
	if (fieldRepeat !== undefined && !operationPath.includes(fieldRepeat)) {
		if (form && scalarRepeatPathFrom(form, field.repeatPath, operationPath))
			return;
	}
	if (activeRowScope(typeContext)?.kind === "table" && !candidatePath) {
		validateLookupFilterFieldCorrelation(ctx, operation, field, errors);
		return;
	}

	if (
		operationCanReadFormField(
			fieldRepeat,
			candidatePath ? undefined : operationRepeat,
			operationPath,
		)
	)
		return;
	if (operationRepeat === undefined) {
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_AMBIGUOUS_REFERENCE",
				"A singular operation cannot read a field that has one value per repeat iteration.",
			),
		);
		return;
	}
	if (operationRepeat !== fieldRepeat) {
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_REPEAT_CORRELATION",
				"A repeated change can read answers from its own row or an enclosing row.",
			),
		);
	}
}

function repeatPathIsPrefix(
	prefix: readonly Uuid[],
	value: readonly Uuid[],
): boolean {
	return (
		prefix.length <= value.length &&
		prefix.every((repeatUuid, index) => value[index] === repeatUuid)
	);
}

/**
 * A table lookup is resolved after the form is complete, so its row filter may
 * read a root answer or an answer correlated to the operation's current or an
 * enclosing repeat. The extra context marks references inside the lookup’s
 * row filter so the finding names that expression.
 */
function validateLookupFilterFieldCorrelation(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	field: OperationFieldContext,
	errors: ValidationError[],
): void {
	if (field.repeatPath.length === 0) return;
	const operationRepeat = operation.forEach?.repeat;
	if (operationRepeat === undefined) {
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_AMBIGUOUS_REFERENCE",
				"A singular operation cannot use a repeated form answer in a lookup-table filter.",
			),
		);
		return;
	}

	const operationRepeatPath = ctx.fields.get(operationRepeat)?.repeatPath;
	if (
		operationRepeatPath === undefined ||
		repeatPathIsPrefix(field.repeatPath, operationRepeatPath)
	) {
		return;
	}
	errors.push(
		opError(
			ctx,
			operation,
			"CASE_OPERATION_REPEAT_CORRELATION",
			"A lookup-table filter in a repeated operation may read root answers plus answers from the operation's current or an enclosing repeat, but not a child, sibling, or unrelated repeat.",
		),
	);
}

function validateCaseSnapshotUse(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	usesCaseSnapshot: boolean,
	errors: ValidationError[],
): void {
	if (ctx.sessionCaseAvailable || !usesCaseSnapshot) return;
	errors.push(
		opError(
			ctx,
			operation,
			"CASE_OPERATION_SESSION_UNAVAILABLE",
			"A case-property or relationship expression requires a case selected before this form opens.",
			{ reason: "case-read" satisfies SessionUnavailableReason },
		),
	);
}

function expressionUsesCaseSnapshot(
	expression: Expression,
	typeContext: ExpressionContext,
): boolean {
	let usesSnapshot = false;
	const root = activeRowScope(typeContext);
	walkExpression(expression, {
		visitTerm(term, path) {
			if (
				term.kind !== "prop" &&
				term.kind !== "owner-location-at-level" &&
				term.kind !== "case-row-type" &&
				term.kind !== "case-index"
			)
				return;
			if (
				activeRowScope(
					expressionContextAtPath(expression, typeContext, path),
				) === root
			)
				usesSnapshot = true;
		},
		visitRelation(_relation, path) {
			if (
				activeRowScope(
					expressionContextAtPath(expression, typeContext, path),
				) === root
			)
				usesSnapshot = true;
		},
	});
	return usesSnapshot;
}

function validateIdOfReference(
	ctx: OperationRuleContext,
	operation: CaseOperation,
	opUuid: Uuid,
	typeContext: ExpressionContext,
	errors: ValidationError[],
): void {
	if (!typeContext.profile.operationIds.has(opUuid)) {
		errors.push(
			opError(
				ctx,
				operation,
				"CASE_OPERATION_REFERENCE_ORDER",
				`Operation "${operation.id}" must derive ids only from an earlier create operation.`,
			),
		);
		return;
	}
	const producer = orderedCaseOperations(ctx.form).find(
		(candidate) =>
			candidate.uuid === opUuid &&
			(candidate.action === "create" ||
				(candidate.action === "own" && ctx.form.type === "registration")),
	);
	if (producer !== undefined)
		validateRepeatReference(ctx, operation, producer, errors);
}

function validateRepeatReference(
	ctx: OperationRuleContext,
	consumer: CaseOperation,
	producer: CaseOperation,
	errors: ValidationError[],
): void {
	const producerRepeat = producer.forEach?.repeat;
	const consumerRepeat = consumer.forEach?.repeat;
	const several =
		CASE_LOADING_FORM_TYPES.has(ctx.form.type) &&
		caseSelectionCardinality(ctx.module) === "multiple";
	if (several && caseOperationRunsPerSelectedCase(producer)) {
		if (!caseOperationRunsPerSelectedCase(consumer)) {
			errors.push(
				opError(
					ctx,
					consumer,
					"CASE_OPERATION_AMBIGUOUS_REFERENCE",
					`Case operation "${consumer.id}" runs once for the form. "${producer.id}" creates a case for each selected record. Choose an explicit case ID or put both changes in the selected-case row.`,
				),
			);
			return;
		}
		const planned = planPlacements(ctx.doc, ctx.formUuid).placements;
		const container = (operation: CaseOperation) => {
			const placement = planned.get(operation.uuid)?.placement;
			return placement?.kind === "save-to-case"
				? `${placement.parent ?? placement.repeat ?? ""}/${placement.path[0]}`
				: undefined;
		};
		if (
			producerRepeat !== consumerRepeat ||
			container(producer) !== container(consumer)
		) {
			errors.push(
				opError(
					ctx,
					consumer,
					"CASE_OPERATION_REPEAT_CORRELATION",
					`Case operation "${consumer.id}" must run in the same selected-case row as "${producer.id}" to use the case it creates.`,
				),
			);
		}
		return;
	}
	if (producerRepeat === undefined) return;
	if (consumerRepeat === undefined) {
		errors.push(
			opError(
				ctx,
				consumer,
				"CASE_OPERATION_AMBIGUOUS_REFERENCE",
				`Singular operation "${consumer.id}" cannot refer to the many cases created by repeated operation "${producer.id}".`,
			),
		);
		return;
	}
	const consumerPath = ctx.fields.get(consumerRepeat)?.repeatPath;
	if (
		consumerRepeat !== producerRepeat &&
		!consumerPath?.includes(producerRepeat)
	) {
		errors.push(
			opError(
				ctx,
				consumer,
				"CASE_OPERATION_REPEAT_CORRELATION",
				`Operation "${consumer.id}" and create "${producer.id}" must run in the same repeat or read a create in an enclosing row.`,
			),
		);
	}
}

function targetsOperationCase(
	formType: Form["type"],
	operation: CaseOperation,
	target: CaseTarget,
): boolean {
	const own = operationTarget(operation, formType);
	switch (own.kind) {
		case "new": {
			if (target.kind === "op") return target.opUuid === operation.uuid;
			// An idFrom field is only the raw key. The operation's concrete id is
			// Nova-namespaced by app/form/operation/type, so the field expression
			// itself is not an alias for this case.
			return false;
		}
		case "session":
		case "op":
		case "expression":
		case "worker-record":
			return (
				target.kind !== "new" && sameCaseOperationTargetIdentity(own, target)
			);
	}
}

function expressionContainsIdOf(expression: Expression): boolean {
	let found = false;
	walkExpressionNodes(expression, (node) => {
		if (node.kind === "id-of") found = true;
	});
	return found;
}

function collectFormFields(
	doc: BlueprintDoc,
	formUuid: Uuid,
): OperationRuleContext["fields"] {
	const result = new Map<
		Uuid,
		{
			dataType: ReturnType<typeof caseDataTypeForFieldKind>;
			repeat: Uuid | undefined;
			repeatPath: readonly Uuid[];
			kind: string;
		}
	>();
	const walk = (parent: Uuid, repeatPath: readonly Uuid[]) => {
		for (const uuid of doc.fieldOrder[parent] ?? []) {
			const field = doc.fields[uuid];
			if (field === undefined) continue;
			const fieldRepeatPath =
				field.kind === "repeat" ? [...repeatPath, field.uuid] : repeatPath;
			result.set(uuid, {
				dataType: caseDataTypeForFieldKind(field.kind),
				repeat: fieldRepeatPath.at(-1),
				repeatPath: fieldRepeatPath,
				kind: field.kind,
			});
			walk(uuid, fieldRepeatPath);
		}
	};
	walk(formUuid, []);
	return result;
}

function opError(
	ctx: OperationRuleContext,
	operation: CaseOperation | undefined,
	code: Parameters<typeof validationError>[0],
	message: string,
	details?: Record<string, string>,
): ValidationError {
	return caseOperationError(
		code,
		message,
		{
			moduleUuid: ctx.moduleUuid,
			moduleName: ctx.module.name,
			formUuid: ctx.formUuid,
			formName: ctx.form.name,
		},
		operation,
		details,
	);
}

/** A finding located at a case operation: form-scoped, the operation's uuid
 * in `location.field`, its uuid and id in `details`. */
export function caseOperationError(
	code: Parameters<typeof validationError>[0],
	message: string,
	place: {
		readonly moduleUuid: Uuid;
		readonly moduleName: string;
		readonly formUuid: Uuid;
		readonly formName: string;
	},
	operation: CaseOperation | undefined,
	details?: Record<string, string>,
): ValidationError {
	return validationError(
		code,
		"form",
		message,
		{
			moduleUuid: place.moduleUuid,
			moduleName: place.moduleName,
			formUuid: place.formUuid,
			formName: place.formName,
			field: operation?.uuid,
		},
		operation === undefined
			? details
			: {
					operationUuid: operation.uuid,
					operationId: operation.id,
					...details,
				},
	);
}
