import {
	previewAttachmentPath,
	previewAttachmentUrlPrefix,
} from "@/lib/hostnames";
import type { SubmittedCaptureLinkWrite } from "../submission";
// lib/case-store/postgres/submissionEnvelope.ts
//
// The atomic submission envelope's executor — the in-transaction half
// of `CaseStore.applySubmission`. The store method owns the outer
// transaction and lock order (authorize → receipt → prepare →
// relationship advisory → schema locks); this module owns the operation program's execution
// model. Form changes expand into the physical order of their case
// blocks, including repeat rows and the form's own case.
//
//   1. **Expand** the authored operations over the physical
//      multiplicity scopes: the root scope first, then each repeat
//      scope iteration-major. Form-level operations run once per
//      authored iteration; only session-targeted operations add the
//      selected-case inner axis, matching the selected-cases iteration
//      the XForm emitter builds in each scope.
//   2. **Allocate** every create identity in TypeScript before any
//      evaluation: generated ids mint `uuidv7()`; authored keys run
//      `deriveAuthoredCaseId` (the same versioned contract the XForm
//      calculate implements) with blank/over-length outcomes held
//      until the instance is known to execute.
//   3. **Evaluate** conditions, then values and runtime targets,
//      through the AST→Kysely compiler — the case store's only
//      evaluator — anchored on the loaded session case. Everything
//      evaluates against the pre-submission snapshot: the app's
//      relationship advisory lock serializes every actor writer, and
//      shared lookup-table locks hold the Project data each expression reads,
//      no envelope DML runs until evaluation completes, so the rows
//      the SELECTs see are the current pre-effect Preview transaction.
//      Native calculates can retain an initialized form's casedb view
//      across other submissions to the same local store; this is not a
//      native current-at-submit or compare-and-set guarantee. Form-answer
//      bindings retain submitted entry values in either path.
//   4. **Resolve + reauthorize** targets: `session` is the loaded
//      case; `op` reads the allocation record; `expression` results
//      load tenant-bound and revalidate through
//      `validateCaseOperationTargetDescriptor` against the immutable
//      snapshot type. The whole resolved sequence then re-proves
//      rolling type safety with
//      `validateResolvedCaseOperationTypeSequence` before any write.
//   5. **Apply effects** in HQ's order within each received case ID.
//      A block's earliest action controls its rank. A separate guard or a
//      write through an index is its own block. When that ordering changes
//      the device sequence, the receipt also projects the physical order
//      that Core applies until the next restore.
//
// Every rejection is pre-effect for the rejected fact and the store's
// transaction rolls the whole envelope back, so partial success is
// unobservable.

import type { Expression as SqlExpression, Transaction } from "kysely";
import { expressionBuilder, sql } from "kysely";
import { v7 as uuidv7 } from "uuid";
import { caseOperationDependencyUuids } from "@/lib/doc/caseOperationOrder";
import {
	acceptsRetainedCaseText,
	advancedIndexHoldsSelectedId,
	authoredCaseIdPrefix,
	CASE_DEVICE_NAME_PROPERTY,
	CASE_OPENED_DAY_PROPERTY,
	type CaseOperationWrite,
	type CasePropertyDataType,
	type CaseTarget,
	type CaseType,
	type CaseWriteVia,
	caseChoiceValueTokens,
	caseCreateHasNoManagedIdentity,
	caseIdScopeWithOrigin,
	caseOperationProtectsAuthoredKey,
	caseOperationRunsPerSelectedCase,
	casePropertyDataTypes,
	caseWriteValueField,
	deriveAuthoredCaseId,
	fixedRetypeGuardType,
	followsRestoredWritePath,
	type GuardKind,
	guardTypeExpressionOf,
	isDeviceOnlySavedCaseUpdateProperty,
	isFacetWriteThroughIndex,
	isLinkedRecordWritePath,
	isParentUserWritePath,
	isSavedCaseMetadataWrite,
	isSavedCasePropertySharingMetadata,
	isSelectedEntryCaseTarget,
	linksCaseIdWithoutTypeAssertion,
	normalizeCaseScalarTextValue,
	operationGuardKinds,
	prepareCaseScalarTextValue,
	prepareNativeCaseScalarTextValue,
	RESERVED_CASE_OPERATION_TYPES,
	savesFormattedInstant,
	sharedCaseIdOriginPrefix,
	skippedRetypeGuardType,
	type TargetedCaseOperation,
	targetsCaseIdWithoutTypeAssertion,
	USERCASE_CASE_TYPE,
	type Uuid,
	workerRecordWriteNameAllowed,
	workerUpdateUsesOpeningCase,
	writesFixedTextColumn,
} from "@/lib/domain";
import {
	MAX_AUTHORED_CASE_ID_LENGTH,
	wholeNumberCaseKey,
} from "@/lib/domain/caseOperationIdentity";
import { MAX_CASE_SCALAR_TEXT_LENGTH } from "@/lib/domain/caseScalarText";
import { isCaseScalarTextProperty } from "@/lib/domain/caseScalarTextGuard";
import {
	APP_TEST_RECORD_LIMIT,
	CASE_SELECTION_MAXIMUM,
} from "@/lib/domain/caseSelectionLimits";
import {
	entryDatumCaseId,
	repeatRowCaseId,
	selectedCaseEffectId,
	selectedCaseEffectTargets,
} from "@/lib/domain/entryCaseIdentity";
import {
	formField,
	ifExpr,
	literal,
	term,
} from "@/lib/domain/expression/builders";
import { caseWriteNumberText } from "@/lib/domain/expression/caseWriteNumberText";
import { copiesRestoredCalendarDay } from "@/lib/domain/expression/chosenCase";
import {
	compilerBugMessage,
	unhandledKindMessage,
} from "@/lib/domain/expression/errors";
import { numericAnswerText } from "@/lib/domain/expression/numberLiteral";
import { isWriteAssignable } from "@/lib/domain/expression/ruleSets";
import {
	type Expression as DomainExpression,
	type FormCaseEffectRef,
	type FormNodeTerm,
	formNodeKey,
	formNodeReadKey,
	MAX_CASE_TYPE_LENGTH,
	type Term,
} from "@/lib/domain/expression/types";
import {
	expressionChildren,
	walkExpressionNodes,
	walkExpressionTerms,
} from "@/lib/domain/expression/walk";
import { loadUpdateKey } from "@/lib/domain/forms";
import {
	caseDatetimeValue,
	caseInstantText,
	instantDatetimeValue,
	storageDatetimeValue,
	wireTimeOfDay,
} from "@/lib/domain/temporalValues";
import { readNumericAnswer } from "@/lib/preview/numericAnswer";
import {
	compareEqual,
	toNumber,
	xpathToString,
} from "@/lib/preview/xpath/coerce";
import { evaluateInDeviceZone } from "@/lib/preview/xpath/coreDays";
import { XPathDate } from "@/lib/preview/xpath/types";
import { aliasLinkDigest } from "../aliasLinkWitness";
import {
	matchesRestoredType,
	type ResolvedCaseOperationTypeStep,
	validateCaseOperationTargetDescriptor,
	validateResolvedCaseOperationTypeSequence,
} from "../caseOperationTargets";
import {
	CaptureSubmissionRejectedError,
	CaseNotFoundError,
	SubmissionRejectedError,
} from "../errors";
import {
	FLAT_CLOSE_CASE_EFFECTS,
	FLAT_CLOSE_SELECTED_RECORDS,
} from "../flatCloseBudget";
import {
	hasReceivedCaseTypeSpelling,
	receivedCaseDatetimeText,
	receivedCaseModifiedAt,
} from "../receivedDatetime";
import {
	restoredCasePropertyText,
	restoredCaseValue,
	schemaDecimalFields,
	withDeviceDecimals,
} from "../restoredCaseValue";
import {
	compileCaseDatumNodeTest,
	compilePredicate,
	compileSubmissionValue,
	expressionContextFor,
	type PredicateCompileContext,
} from "../sql";
import { collectWorkerLookupCtes } from "../sql/compileLookup";
import {
	buildRestoreScope,
	type RestoreScopeQuery,
} from "../sql/compileRestoreScope";
import type {
	FormFieldBindingValue,
	GeneratedScalar,
	TermBindings,
} from "../sql/compileTerm";
import type { Database, JsonObject, JsonValue } from "../sql/database";
import { subqueriesOf } from "../sql/statementDb";
import { resolveViewerTimeZone } from "../sql/viewerTimeZone";
import type {
	CaseIndexRow,
	CaseRow,
	CaseUpdate,
	DeviceCaseDatabase,
} from "../store";
import type {
	ApplySubmissionArgs,
	CaseOperationProgram,
	EnvelopeCaseOperation,
	OperationEffectRecord,
	OperationIterationBindings,
	SubmissionEnvelopeResult,
} from "../submission";
import { replaceCaseIndex } from "./caseIndexWrites";
import { caseOpenedDateWrite } from "./caseOpenedDate";

/**
 * The store internals the executor borrows — narrow closures so the
 * store's private validator cache, merge/shed update core, and close
 * core stay private to `store.ts` while the envelope reuses them
 * verbatim (one merge semantic, one lifecycle write, whoever calls).
 */
export interface LinkedPropertyWrite {
	readonly appId: string;
	readonly caseType: string;
	readonly caseId: string;
	readonly property: string;
	readonly answerType: CasePropertyDataType;
	/** A signed native opening can route an untyped submitted leaf to a
	 * record whose already declared property uses another storage type. */
	readonly keepsSubmittedText?: true;
	readonly catalog: CaseType | undefined;
}

export interface SubmittedCaseAttribution {
	readonly at?: string;
	readonly deviceAt?: string;
	readonly worker?: string;
	readonly deviceWorker?: string;
}

export interface SubmissionEnvelopeHost {
	readonly projectId: string;
	/** CommCare worker the submission runs as; authorization happened earlier. */
	readonly actingUserId: string;
	readonly readPropertyTypes: (
		trx: Transaction<Database>,
		appId: string,
		caseTypes: readonly string[],
	) => Promise<NonNullable<DeviceCaseDatabase["propertyTypes"]>>;
	linkedPropertyType(
		trx: Transaction<Database>,
		write: LinkedPropertyWrite,
		effect: "lookup" | "save",
	): Promise<CasePropertyDataType>;
	/** Throws `CasePropertiesValidationError` / `SchemaNotSyncedError`. */
	validateProperties(
		trx: Transaction<Database>,
		args: {
			appId: string;
			caseType: string;
			properties: JsonObject;
			writtenProperties?: JsonObject;
			neutralTextProperties?: ReadonlySet<string>;
		},
		copiedCaseLeaves?: ReadonlySet<string>,
	): Promise<void>;
	/** Single-row insert core: validation, creation stamps, parent
	 * edge — with the envelope's explicit id and owner override. */
	insertCase(
		trx: Transaction<Database>,
		args: {
			appId: string;
			seed: {
				caseType: string;
				caseName: string;
				externalId?: string;
				locationId?: string;
				openedOn?: string;
				properties: JsonObject;
				parentCaseId?: string;
				parentRelationship?: "child" | "extension";
			};
			caseId?: string;
			ownerId?: string;
			attribution?: SubmittedCaseAttribution;
			allowEmptyName?: true;
			keepNameText?: true;
			neutralTextProperties?: ReadonlySet<string>;
			/** Inserts `caseId` only if no row holds it, deciding in the insert
			 * itself; a taken id writes nothing and calls this, which throws. */
			caseIdTaken?: () => never;
		},
		copiedCaseLeaves?: ReadonlySet<string>,
	): Promise<string>;
	/** The merge, validation, and stamp for a submitted case update. */
	updateCase(
		trx: Transaction<Database>,
		args: {
			appId: string;
			caseId: string;
			patch: CaseUpdate;
			attribution?: SubmittedCaseAttribution;
			/** The type of the row held by the submitting device before its next restore. */
			submittedCaseType?: string;
			preserveExistingProperties?: boolean;
			allowBlankName?: true;
			keepNameText?: true;
			neutralTextProperties?: ReadonlySet<string>;
		},
		copiedCaseLeaves?: ReadonlySet<string>,
	): Promise<void>;
	checkFlatCloseSelection(
		trx: Transaction<Database>,
		args: {
			appId: string;
			caseIds: readonly string[];
			caseType: string;
			ownerIds: readonly string[];
			deviceCasePatch?: DeviceCaseDatabase;
		},
	): Promise<void>;
	/** The canonical lifecycle close (idempotent, repairs status). */
	closeCase(
		trx: Transaction<Database>,
		args: {
			appId: string;
			caseId: string;
			neutralCaseType?: string;
			attribution?: SubmittedCaseAttribution;
			targetById?: true;
		},
	): Promise<void>;
}

// ---------------------------------------------------------------
// The program's steps
// ---------------------------------------------------------------

/**
 * One operation as the executor runs it. The own arm stores neither a case
 * type nor a target (both are the form's), so it is run as the create a
 * registration's own case is, or as the update of the case a follow-up or
 * close form loaded, with the form's conditions in the places a targeted
 * operation holds its own.
 */
interface ProgramStep extends Omit<EnvelopeCaseOperation, "operation"> {
	readonly operation: TargetedCaseOperation;
	/** The stored arm's action, which the effect record reports. */
	readonly recordAction: EnvelopeCaseOperation["operation"]["action"];
	/** The step is the form's own case. */
	readonly own: boolean;
	/**
	 * A close leaf runs after the block's writes. If its independent
	 * condition is absent it closes every time the block runs.
	 */
	readonly closeLeaf?: { readonly condition?: DomainExpression };
	/**
	 * A several-case form's own arm saves one shared answer to every
	 * selected case, so a blank answer saves nothing rather than clearing
	 * the value on all of them. CommCare HQ writes such an update only when
	 * the answer is present and not empty.
	 */
	readonly blankSavesNothing: boolean;
}

function writesFromBasicUserProperties(step: ProgramStep): boolean {
	return (
		step.physicalPlacement?.kind === "basic" &&
		step.physicalPlacement.slot === "usercase"
	);
}

function usesNativeUpdateOwner(step: ProgramStep): boolean {
	return (
		writesFromBasicUserProperties(step) ||
		step.advancedWorkerLoad === true ||
		step.nativeUpdateAnswerLeaves === true
	);
}

function programSteps(
	program: CaseOperationProgram,
	ordinary: ApplySubmissionArgs["ordinary"],
): ProgramStep[] {
	return program.operations.map((entry): ProgramStep => {
		const stored = entry.operation;
		if (stored.action !== "own") {
			const closes = stored.action === "close" || stored.closeAfter === true;
			if (stored.action === "close" && entry.advancedLoadBlock !== undefined) {
				// Advanced Case Management puts its close condition on the leaf
				// of the load's case block. Its updates and history remain present.
				const { condition, ...operation } = stored;
				return {
					...entry,
					operation,
					recordAction: stored.action,
					own: false,
					closeLeaf: { condition },
					blankSavesNothing: false,
				};
			}
			return {
				...entry,
				operation: stored,
				recordAction: stored.action,
				own: false,
				...(closes && { closeLeaf: { condition: stored.closeCondition } }),
				blankSavesNothing: false,
			};
		}
		const own = program.ownCase;
		if (own === undefined) {
			throw new Error(
				compilerBugMessage({
					where: "case-store.submissionEnvelope.programSteps",
					invariant: `the program holds the own arm \`${stored.uuid}\` but no \`ownCase\``,
					detail:
						"The own arm's case type and the form's open and close conditions travel beside the operations. Hint: the program builder sets `ownCase` from the committed form whenever its operations hold the own arm.",
				}),
			);
		}
		const facets = {
			uuid: stored.uuid,
			id: stored.id,
			caseType: own.caseType,
			...(stored.owner === undefined ? {} : { owner: stored.owner }),
			...(stored.ownerOnlyIfChanged === undefined
				? {}
				: { ownerOnlyIfChanged: stored.ownerOnlyIfChanged }),
			...(stored.modifiedAt === undefined
				? {}
				: { modifiedAt: stored.modifiedAt }),
			...(stored.modifiedBy === undefined
				? {}
				: { modifiedBy: stored.modifiedBy }),
			...(stored.writes === undefined ? {} : { writes: stored.writes }),
			...(stored.links === undefined ? {} : { links: stored.links }),
		};
		if (own.formType === "registration") {
			return {
				...entry,
				operation: {
					...facets,
					action: "create",
					target: { kind: "new" },
					...(stored.name === undefined ? {} : { name: stored.name }),
					...(own.openCondition === undefined
						? {}
						: { condition: own.openCondition }),
				},
				recordAction: "own",
				own: true,
				...(own.closeCondition === undefined
					? {}
					: { closeLeaf: { condition: own.closeCondition } }),
				blankSavesNothing: false,
			};
		}
		return {
			...entry,
			operation: {
				...facets,
				action: "update",
				target: { kind: "session" },
				...(stored.name === undefined ? {} : { rename: stored.name }),
				...(stored.nameOnlyIfChanged === undefined
					? {}
					: { renameOnlyIfChanged: stored.nameOnlyIfChanged }),
			},
			recordAction: "own",
			own: true,
			...(own.formType === "close"
				? {
						closeLeaf:
							own.closeCondition === undefined
								? {}
								: { condition: own.closeCondition },
					}
				: {}),
			blankSavesNothing:
				(ordinary.kind === "followup" || ordinary.kind === "close") &&
				ordinary.selection.kind === "multiple",
		};
	});
}

// ---------------------------------------------------------------
// Physical expansion
// ---------------------------------------------------------------

interface PhysicalInstance {
	readonly envelope: ProgramStep;
	/** The form's declared type when a signed menu datum supplies another type. */
	readonly authoredCaseType?: string;
	/** A hidden positioned create still supplies a blank ID to later XPath. */
	readonly absent: boolean;
	readonly scopeRepeat: Uuid | undefined;
	readonly iteration: number;
	readonly selection: number;
	/** The instance runs once for one selected case of a several-case
	 * form (`caseOperationRunsPerSelectedCase`), at `selection`. */
	readonly perSelectedCase: boolean;
	readonly sessionCaseId: string | undefined;
	readonly formFields: ReadonlyMap<Uuid, FormFieldBindingValue>;
	readonly untypedAnswerClasses?: OperationIterationBindings["untypedAnswerClasses"];
	readonly calculatedClasses?: OperationIterationBindings["calculatedClasses"];
	readonly repeatPositions?: ReadonlyMap<Uuid, number>;
	readonly rowKey?: string;
	readonly absentFields?: ReadonlySet<Uuid>;
}

/**
 * Expand authored `(order, uuid)` sequence over the physical scopes:
 * for each scope in wire document order, for each live iteration, the
 * authored sequence for a single-case form, or the form-level operations once
 * and then, for each selected case, the operations that run per selected case
 * (`caseOperationRunsPerSelectedCase`: the own arm, a session-targeted update
 * or close, a create linked to the loaded case) for a batch form.
 * Batch admission puts form-level operations before the selected-case phase.
 * The caller supplies nested rows in wire order, with their definition-local
 * iteration numbers intact. The executor verifies the schedule covers the
 * live rows exactly once and keeps each operation's repeat binding.
 */
function planPhysicalInstances(
	program: CaseOperationProgram,
	steps: readonly ProgramStep[],
	ordinary: ApplySubmissionArgs["ordinary"],
	selectedCaseTargets: readonly string[],
): Iterable<PhysicalInstance> {
	const scopes = new Map(program.scopes.map((scope) => [scope.repeat, scope]));
	const malformed = () =>
		new Error(
			compilerBugMessage({
				where: "case-store.submissionEnvelope.planPhysicalInstances",
				invariant:
					"the operation program must schedule each live row once in a declared scope",
				detail:
					"The committed form orders each repeat row and the operations inside it. Its program must keep every scope, even a repeat with no live rows.",
			}),
		);
	if (
		scopes.size !== program.scopes.length ||
		steps.some(({ operation }) => !scopes.has(operation.forEach?.repeat))
	)
		throw malformed();

	const operationsByScope = new Map(
		program.scopes.map(({ repeat }) => [
			repeat,
			steps.filter((entry) => entry.operation.forEach?.repeat === repeat),
		]),
	);
	const defaultOrder =
		program.scopeOrder ??
		program.scopes.flatMap((scope) =>
			scope.iterations.map((_, iteration) => ({
				repeat: scope.repeat,
				iteration,
			})),
		);
	const expectedRows = program.scopes.reduce(
		(count, scope) => count + scope.iterations.length,
		0,
	);
	if (defaultOrder.length !== expectedRows) throw malformed();

	const byOperation = new Map(steps.map((step) => [step.operation.uuid, step]));
	const seenRows = new Set<string>();
	const seenEffects = new Set<string>();
	const order =
		program.effectOrder ??
		defaultOrder.map(({ repeat, iteration }) => {
			const key = JSON.stringify([repeat, iteration]);
			if (seenRows.has(key)) throw malformed();
			seenRows.add(key);
			return {
				repeat,
				iteration,
				operationUuids: (operationsByScope.get(repeat) ?? []).map(
					({ operation }) => operation.uuid,
				),
			};
		});
	const expectedEffects = program.scopes.reduce(
		(count, scope) =>
			count +
			scope.iterations.length *
				(operationsByScope.get(scope.repeat)?.length ?? 0),
		0,
	);

	// A batch form keeps its selected-case phase even when just one case was chosen.
	const multiple =
		ordinary.kind === "followup" || ordinary.kind === "close"
			? ordinary.selection.kind === "multiple"
			: (program.sessionCaseIds?.length ?? 0) > 1;
	const selectedCases = program.sessionCaseIds ?? [];
	const scheduled: {
		readonly repeat: Uuid | undefined;
		readonly iteration: number;
		readonly bindings: OperationIterationBindings;
		readonly absent: boolean;
		readonly once: readonly ProgramStep[];
		readonly perCase: readonly ProgramStep[];
	}[] = [];
	for (const slot of order) {
		const { repeat, iteration, operationUuids } = slot;
		const bindings = scopes.get(repeat)?.iterations[iteration];
		if (!bindings) throw malformed();
		const operations = operationUuids.map((uuid) => {
			const step = byOperation.get(uuid);
			const key = JSON.stringify([repeat, iteration, uuid]);
			if (
				!step ||
				step.operation.forEach?.repeat !== repeat ||
				seenEffects.has(key)
			)
				throw malformed();
			seenEffects.add(key);
			return step;
		});
		const absent = "absent" in slot && slot.absent === true;

		const once: ProgramStep[] = [];
		const perCase: ProgramStep[] = [];
		for (const step of operations) {
			if (absent && step.operation.action !== "create") continue;
			(multiple && caseOperationRunsPerSelectedCase(step.operation)
				? perCase
				: once
			).push(step);
		}
		scheduled.push({ repeat, iteration, bindings, absent, once, perCase });
	}
	if (seenEffects.size !== expectedEffects) throw malformed();

	return {
		*[Symbol.iterator]() {
			for (const {
				repeat,
				iteration,
				bindings,
				absent,
				once,
				perCase,
			} of scheduled) {
				const scope = {
					absent,
					scopeRepeat: repeat,
					iteration,
					formFields: bindings.formFields,
					untypedAnswerClasses: bindings.untypedAnswerClasses,
					calculatedClasses: bindings.calculatedClasses,
					repeatPositions: bindings.repeatPositions,
					rowKey: bindings.rowKey,
					absentFields: bindings.absentFields,
				};
				for (const envelope of once)
					yield {
						...scope,
						envelope,
						selection: 0,
						perSelectedCase: false,
						sessionCaseId: multiple ? undefined : selectedCases[0],
					};
				if (perCase.length === 0) continue;
				for (const [selection, sessionCaseId] of selectedCaseTargets.entries())
					for (const envelope of perCase)
						yield {
							...scope,
							envelope,
							selection,
							perSelectedCase: true,
							sessionCaseId,
						};
			}
		},
	};
}

// ---------------------------------------------------------------
// Identity allocation
// ---------------------------------------------------------------

interface CreateAllocation {
	readonly caseId: string;
	/** A repeated calculation can hold a number while submitting these digits. */
	readonly calculatedId?: GeneratedScalar;
	readonly identity: "fresh" | "derived" | "exact";
	/** The id the entry's session minted for this case (`entryCaseKeys`):
	 * a row already holding it refuses the submission, never merges. */
	readonly entryNamed?: boolean;
	/** Identical keys previously saved separately by each imported operation. */
	readonly earlierCaseIds?: readonly string[];
	readonly conflictingKey?: true;
	/** Held key failure — thrown only if the instance turns out to
	 * execute, mirroring the wire where an irrelevant block's
	 * calculate never runs. */
	readonly keyFailure?: {
		readonly reason: "blank" | "too-long";
		readonly maxKeyLength: number;
	};
}

/**
 * Mint every create instance's identity up front, in TypeScript, so
 * allocation records exist before any expression evaluates — `op`
 * targets and `id-of` leaves read this record, never the database.
 */
function allocateCreateIdentities(
	appId: string,
	entryKey: string,
	program: CaseOperationProgram,
	instances: readonly PhysicalInstance[],
): Map<number, CreateAllocation> {
	const allocations = new Map<number, CreateAllocation>();
	const legacyPrefixes = new Map<string, readonly string[]>();
	const rootFields = program.scopes.find(({ repeat }) => repeat === undefined)
		?.iterations[0]?.formFields;
	for (const [index, instance] of instances.entries()) {
		const operation = instance.envelope.operation;
		if (operation.action !== "create" || operation.target.kind !== "new") {
			continue;
		}
		if (instance.absent) {
			allocations.set(index, { caseId: "", identity: "exact" });
			continue;
		}
		if (operation.target.expr !== undefined) {
			if (instance.scopeRepeat === undefined && !instance.perSelectedCase) {
				const caseId = program.openingCreateIds?.get(operation.uuid);
				if (caseId !== undefined)
					allocations.set(index, { caseId, identity: "exact" });
			}
			continue;
		}
		// A case the entry's session names takes the id the form read as
		// `session/data/<datum>` while it ran, whatever its placement: every
		// create the form's wire plan gives a datum. Each has its own key, and
		// the builder names only creates outside a repeat, so no id is reused
		// within one submission.
		const entryCaseKey = program.entryCaseKeys?.get(operation.uuid);
		if (entryCaseKey !== undefined) {
			allocations.set(index, {
				caseId:
					program.suppliedCaseIds?.get(operation.uuid) ??
					entryDatumCaseId(appId, entryKey, entryCaseKey),
				identity: "fresh",
				entryNamed: true,
			});
			continue;
		}
		if (operation.target.idFrom === undefined) {
			const initialized = instance.perSelectedCase
				? program.derivesSelectedCaseIds &&
					instance.sessionCaseId &&
					(instance.scopeRepeat === undefined || instance.rowKey !== undefined)
					? selectedCaseEffectId(
							appId,
							entryKey,
							operation.uuid,
							instance.sessionCaseId,
							instance.selection,
							instance.rowKey,
						)
					: undefined
				: instance.scopeRepeat === undefined
					? program.openingCreateIds?.get(operation.uuid)
					: instance.rowKey === undefined
						? undefined
						: repeatRowCaseId(appId, entryKey, operation.uuid, instance.rowKey);
			allocations.set(index, {
				caseId: initialized ?? uuidv7(),
				identity: "fresh",
				...(initialized !== undefined && { entryNamed: true }),
			});
			continue;
		}
		const rawKey =
			instance.formFields.get(operation.target.idFrom) ??
			(operation.target.shareKeyAcrossRows
				? rootFields?.get(operation.target.idFrom)
				: undefined);
		const keyField = operation.target.idFrom;
		const keyType = program.formFieldTypes?.get(keyField);
		const held =
			instance.untypedAnswerClasses?.get(keyField) ??
			program.formFieldHeld?.get(keyField);
		const kind = program.formFieldKinds?.get(keyField);
		let key =
			typeof rawKey === "string"
				? rawKey
				: Array.isArray(rawKey)
					? rawKey.join(" ")
					: typeof rawKey === "boolean" || typeof rawKey === "number"
						? xpathToString(rawKey)
						: "";
		// XPath reads the node's answer class, which can differ from the
		// inferred destination type of a Hidden Value reading stored text.
		if (key && held !== "string") {
			if (held === "boolean")
				key = key === "1" || key === "true" ? "true" : "false";
			else if (keyType === "int") key = wholeNumberCaseKey(key);
			else if (held === "number" || keyType === "decimal")
				key = xpathToString(Number(key));
			else if (held === "date" && key.includes("T"))
				key = evaluateInDeviceZone(
					resolveViewerTimeZone(program.viewerTimeZone),
					() => XPathDate.parseExactInstant(key)?.toISOString() ?? "",
				);
		}
		if (key && kind === "time") key = wireTimeOfDay(key);
		const origin =
			operation.placement?.kind === "save-to-case"
				? operation.placement.keyedCaseOrigin
				: undefined;
		const retainedPrefix = sharedCaseIdOriginPrefix(origin, operation.caseType);
		let earlierPrefixes =
			retainedPrefix === undefined
				? undefined
				: legacyPrefixes.get(retainedPrefix);
		if (
			earlierPrefixes === undefined &&
			retainedPrefix !== undefined &&
			origin?.legacyScopes !== undefined
		) {
			earlierPrefixes = origin.legacyScopes.map((scope) =>
				authoredCaseIdPrefix({ appId, ...scope }),
			);
			legacyPrefixes.set(retainedPrefix, earlierPrefixes);
		}
		const derived = deriveAuthoredCaseId(
			caseIdScopeWithOrigin(
				{
					appId,
					formUuid: program.formUuid,
					operationUuid: operation.uuid,
					caseType: operation.caseType,
				},
				origin,
			),
			key,
		);
		allocations.set(
			index,
			derived.ok
				? {
						caseId: derived.caseId,
						identity: "derived",
						...(earlierPrefixes !== undefined && {
							earlierCaseIds: earlierPrefixes.map((prefix) => prefix + key),
						}),
					}
				: {
						caseId: "",
						identity: "derived",
						keyFailure: {
							reason: derived.reason,
							maxKeyLength: derived.maxKeyLength,
						},
					},
		);
	}
	return allocations;
}

/** Continue with the existing Preview ID when there's exactly one case
 * under the shared key. Two distinct saved records require data recovery. */
async function reuseSavedKeyedCaseIds(
	trx: Transaction<Database>,
	projectId: string,
	appId: string,
	allocations: Map<number, CreateAllocation>,
): Promise<void> {
	const candidates = new Set<string>();
	for (const { caseId, earlierCaseIds } of allocations.values()) {
		if (!earlierCaseIds?.length) continue;
		candidates.add(caseId);
		for (const earlier of earlierCaseIds) candidates.add(earlier);
	}
	if (candidates.size === 0) return;
	const saved = await trx
		.selectFrom("cases")
		.select("case_id")
		.where("project_id", "=", projectId)
		.where("app_id", "=", appId)
		.where(sql<boolean>`case_id = any(${[...candidates]}::text[])`)
		.execute();
	const savedIds = new Set(saved.map(({ case_id }) => case_id));
	for (const [index, allocation] of allocations) {
		if (!allocation.earlierCaseIds?.length) continue;
		const matches = [
			...new Set([allocation.caseId, ...allocation.earlierCaseIds]),
		].filter((id) => savedIds.has(id));
		if (matches.length > 1)
			allocations.set(index, { ...allocation, conflictingKey: true });
		else if (matches.length === 1)
			allocations.set(index, { ...allocation, caseId: matches[0] });
	}
}

/** Batch repeated calculate expressions whose earlier case IDs are already
 * available. Keep the guard verdict beside each identity so the main pass
 * cannot evaluate it again. A skipped block never reads its ID expression. */
async function allocateRepeatedExactIdentities(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	program: CaseOperationProgram,
	instances: readonly PhysicalInstance[],
	allocations: Map<number, CreateAllocation>,
	sessionFor: (index: number) => SessionAnchor | undefined,
	bindingsFor: (index: number) => TermBindings,
): Promise<ReadonlyMap<number, boolean>> {
	const executing = new Map<number, boolean>();
	let pending = instances.flatMap(
		({ absent, envelope, scopeRepeat, perSelectedCase }, index) => {
			const { operation } = envelope;
			if (
				absent ||
				(scopeRepeat === undefined && !perSelectedCase) ||
				operation.action !== "create" ||
				operation.target.kind !== "new" ||
				operation.target.expr === undefined
			)
				return [];
			const conditions = [
				...envelope.guardConditions,
				...(operation.condition === undefined ? [] : [operation.condition]),
			];
			const [first, ...rest] = conditions;
			const predicate: DomainExpression | undefined =
				first === undefined || rest.length === 0
					? first
					: { kind: "and", clauses: [first, ...rest] };
			const dependencies = new Set(caseOperationDependencyUuids(operation));
			for (const condition of envelope.guardConditions)
				walkExpressionNodes(condition, (node) => {
					if (node.kind === "id-of") dependencies.add(node.opUuid);
				});
			return [
				{
					request: {
						instance: index,
						operationUuid: operation.uuid,
						operationId: operation.id,
						expression: operation.target.expr,
						slot: "case ID",
						generatedReading: "binding",
						savedAsText: true,
						keepsCaseLeaf: true,
					} satisfies EvalRequest,
					dependencies,
					predicate,
				},
			];
		},
	);
	while (pending.length > 0) {
		const unready = new Set(
			pending.map(({ request }) => request.operationUuid),
		);
		const ready = pending.filter(({ dependencies }) =>
			[...dependencies].every((uuid) => !unready.has(uuid)),
		);
		if (ready.length === 0)
			throw new Error(
				"Repeated exact case IDs must depend on earlier creates.",
			);
		const guards = ready.flatMap(({ request, predicate }) =>
			predicate === undefined
				? []
				: [
						{
							instance: request.instance,
							operationUuid: request.operationUuid,
							operationId: request.operationId,
							predicate,
							slot: "condition",
						},
					],
		);
		const results = await evaluateBatch(
			trx,
			host,
			appId,
			program,
			sessionFor,
			bindingsFor,
			guards,
		);
		for (const [index, guard] of guards.entries())
			executing.set(guard.instance, results[index] === true);
		const requests = ready.flatMap(({ request, predicate }) => {
			if (predicate === undefined) executing.set(request.instance, true);
			if (executing.get(request.instance)) return [request];
			allocations.set(request.instance, { caseId: "", identity: "exact" });
			return [];
		});
		const values = await evaluateBatch(
			trx,
			host,
			appId,
			program,
			sessionFor,
			bindingsFor,
			requests,
		);
		for (const [offset, request] of requests.entries()) {
			const raw = values[offset];
			const caseId = calculatedCaseLeafText(raw);
			allocations.set(request.instance, {
				caseId,
				calculatedId: calculatedScalarBinding(raw, caseId),
				identity: "exact",
			});
		}
		const resolved = new Set(ready.map(({ request }) => request.operationUuid));
		pending = pending.filter(
			({ request }) => !resolved.has(request.operationUuid),
		);
	}
	return executing;
}

/**
 * The `id-of` / `op`-target allocation record one instance may read:
 * every root create, plus creates belonging to the same row or one of
 * its enclosing rows. A form-level create runs outside the selected-case axis; its one
 * allocation is visible to every selected-case operation in that authored
 * iteration. A create linked to the loaded case of a several-case form runs
 * once per selected case, so its allocation is visible only to the
 * operations of that same selected case, as the wire reads it inside the
 * same selected-case row. A repeated create's id never escapes its authored
 * iteration — the authoring gate enforces the correlation, and an
 * uncorrelated reference here surfaces as the compiler's missing-binding
 * invariant.
 */
function operationBindingsFor(
	instances: readonly PhysicalInstance[],
	allocations: ReadonlyMap<number, CreateAllocation>,
	consumerIndex: number,
	includeOpenedIds = false,
) {
	const consumer = instances[consumerIndex];
	const operationIds = new Map<Uuid, string>();
	const calculatedOperationIds = new Map<Uuid, GeneratedScalar>();
	if (consumer === undefined) return { operationIds, calculatedOperationIds };
	for (const [index, allocation] of allocations) {
		// A local case block supplies its ID in physical order. The signed
		// entry supplies its own IDs before any effect, so a formula can
		// read an opened ID even if HQ appends that create after its block.
		if (index >= consumerIndex && !(includeOpenedIds && allocation.entryNamed))
			continue;
		const producer = instances[index];
		if (producer === undefined) continue;
		const sameSelection =
			!producer.perSelectedCase ||
			(consumer.perSelectedCase && producer.selection === consumer.selection);
		const enclosing =
			producer.scopeRepeat !== undefined &&
			producer.scopeRepeat !== consumer.scopeRepeat &&
			producer.repeatPositions?.has(producer.scopeRepeat) &&
			[...producer.repeatPositions].every(
				([repeat, position]) =>
					consumer.repeatPositions?.get(repeat) === position,
			);
		const correlated =
			sameSelection &&
			(producer.scopeRepeat === undefined ||
				(producer.scopeRepeat === consumer.scopeRepeat &&
					producer.iteration === consumer.iteration) ||
				enclosing);
		if (correlated) {
			const uuid = producer.envelope.operation.uuid;
			operationIds.set(uuid, allocation.caseId);
			if (allocation.calculatedId)
				calculatedOperationIds.set(uuid, allocation.calculatedId);
		}
	}
	return { operationIds, calculatedOperationIds };
}

// ---------------------------------------------------------------
// In-transaction expression evaluation
// ---------------------------------------------------------------

interface SessionAnchor {
	readonly caseId: string;
	readonly caseType: string;
	readonly receivedCaseId?: string;
	readonly receivedCaseType?: string;
}

interface FormReadCoordinates {
	readonly repeatPositions?: ReadonlyMap<Uuid, number>;
	readonly selectedCase?: number;
}

interface FormBracketCandidate extends FormReadCoordinates {
	readonly answers: Pick<PhysicalInstance, "formFields" | "calculatedClasses">;
}

/** A shared row reads either the generated sibling or its source directly.
 * Use the same choice for the presence test and for a later read of the leaf. */
function sharedReadsTrimmedText(
	step: ProgramStep,
	property: string,
	value: DomainExpression | undefined,
) {
	return (
		step.sharedTrimmedProperties?.has(property) ??
		((isCaseScalarTextProperty(property) || property === "owner_id") &&
			value !== undefined &&
			caseWriteValueField(value)?.link === false)
	);
}

function fixedTextGuard(step: ProgramStep, write: CaseOperationWrite) {
	if (
		!step.blankSavesNothing &&
		!write.via &&
		!write.fromLinkedRecord &&
		step.basicDirectAnswers?.has(write.property)
	)
		return false;
	return (
		writesFixedTextColumn(write) &&
		(step.blankSavesNothing
			? sharedReadsTrimmedText(step, write.property, write.value)
			: write.nativeScalar !== "raw")
	);
}

function usesTrimmedUpdate(step: ProgramStep, write: CaseOperationWrite) {
	// The parent name reads a trimmed sibling. Its owner reads the
	// question itself, including any surrounding spaces.
	return (
		fixedTextGuard(step, write) ||
		(isFacetWriteThroughIndex(write) &&
			write.property === "case_name" &&
			write.nativeScalar !== "raw")
	);
}

/** A managed rename can read the answer directly. A trimmed sibling or
 * Save to Case's usual replace() gives a later bind text instead. */
function guardedFacet(
	step: ProgramStep,
	facet: "name" | "rename" | "owner" | "laterOwner",
) {
	const { operation } = step;
	if (step.blankSavesNothing)
		return (
			facet === "rename" &&
			sharedReadsTrimmedText(step, "case_name", operation.rename)
		);
	if (facet === "rename" && step.nativeRenameSource !== undefined)
		return step.nativeRenameSource === "trimmed";
	if (
		(facet === "rename" && step.basicDirectAnswers?.has("case_name")) ||
		(facet === "owner" && step.basicDirectAnswers?.has("owner_id"))
	)
		return false;
	if (writesFromBasicUserProperties(step) || step.advancedWorkerLoad)
		return false;
	const physical = step.physicalPlacement ?? operation.placement;
	const placement =
		operation.placement?.kind === "save-to-case"
			? operation.placement
			: undefined;
	switch (facet) {
		case "name":
			return (
				placement?.createScalars?.nameFromTrimmedAnswer === true ||
				(!(operation.action === "create" && operation.keepNameText) &&
					!placement?.createScalars?.rawName)
			);
		case "rename":
			return !step.basicOwnNameDay && !placement?.rawRename;
		case "owner":
			if (physical?.kind !== "save-to-case") return false;
			return operation.action === "create"
				? !placement?.createScalars?.rawOwner
				: !placement?.nativeOwnerUpdate?.raw;
		case "laterOwner":
			return (
				physical?.kind === "save-to-case" &&
				!operation.ownerAfterCreate?.keepOwnerTextAfterWrites &&
				!operation.ownerAfterCreate?.nativeUpdate?.raw
			);
	}
}

function propertyNumberCalculation(
	program: CaseOperationProgram | undefined,
	step: ProgramStep,
	write: CaseOperationWrite,
) {
	const calculation = caseWriteNumberText(write.value, (uuid) =>
		program?.formFieldTypes?.get(uuid),
	);
	if (!calculation) return;
	return {
		calculate: calculation.calculate,
		trimmed: fixedTextGuard(step, write),
	};
}

interface EvalRequest {
	readonly operationUuid: string;
	readonly operationId: string;
	readonly slot: string;
	/** Physical instance index the projection belongs to. */
	readonly instance: number;
	readonly expression?: DomainExpression;
	/** A property calculation starts current() on its own update row. */
	readonly writeValue?: boolean;
	readonly predicate?: DomainExpression;
	readonly bracket?: {
		readonly position: number;
		readonly candidate: FormBracketCandidate;
		readonly origin: number;
	};
	/** A value saved to a text property, whose number reads back as a
	 * double (`compileSubmissionValue`). */
	readonly savedAsText?: true;
	/** A property calculation, including when a later block reads it. */
	readonly numberCalculation?: ReturnType<typeof propertyNumberCalculation>;
	/** Keep both readings when another bind can still read the result. */
	readonly generatedReading?: "binding" | "xpathString" | "shared";
	/** A form looks up the ID and type in a single case predicate. */
	readonly lookupType?: string;
	readonly submittedUpdateAnswer?: (field: Uuid) => string | undefined;
	readonly keepsCaseLeaf?: boolean;
	readonly dateTimeBinding?: "modified-at" | "property";
}

type SubmissionBindings = ((instance: number) => TermBindings) & {
	readonly openingRows?: ReadonlyMap<string, CaseRow>;
	readonly formNodes?: (
		requests: readonly EvalRequest[],
	) => Promise<
		ReadonlyMap<EvalRequest, NonNullable<TermBindings["formNodes"]>>
	>;
};

/** Execute the normal expression compiler against the signed entry's device rows.
 * The CTEs only exist in this SELECT. The later locks and DML use current tables. */
async function readOpeningValues(
	trx: Transaction<Database>,
	program: CaseOperationProgram,
	projectId: string,
	query: SqlExpression<Record<string, unknown>>,
	lookupCtes: SqlExpression<unknown>,
): Promise<Record<string, unknown> | undefined> {
	const opening = program.openingReads;
	if (!opening)
		return (await sql<Record<string, unknown>>`${query}`.execute(trx)).rows[0];
	// Calendar-valued columns in this casedb-only query use the signed
	// transaction's local day when the device has not restored that date.
	const zone = resolveViewerTimeZone(program.viewerTimeZone);
	const localDay = (instant: Date) =>
		`${instantDatetimeValue(instant.getTime(), zone).slice(0, 10)}T00:00:00Z`;
	const rows = opening.cases.rows.map((row) => ({
		...row,
		...(row.deviceLocalOpenedOn &&
			row.opened_on !== null && {
				opened_on: localDay(row.opened_on),
			}),
		...(row.deviceLocalModifiedOn &&
			row.modified_on !== null && {
				modified_on: localDay(row.modified_on),
			}),
	}));
	const statement = sql<Record<string, unknown>>`
		WITH cases AS (
			SELECT opening_case.*, ${projectId}::text AS project_id
			FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS opening_case(
				case_id text, app_id text, case_type text, owner_id text, modified_by text, status text,
				opened_on timestamptz, modified_on timestamptz, closed_on timestamptz,
				case_name text, external_id text, location_id text, parent_case_id text,
				properties jsonb, legacy_time_tags jsonb, saved_case_properties jsonb)
		), case_indices AS (
			SELECT * FROM jsonb_to_recordset(${JSON.stringify(opening.cases.indices)}::jsonb)
			AS opening_index(case_id text, ancestor_id text, target_case_type text, identifier text, relationship text, depth int)
		), parked_case_values AS (
			SELECT null::uuid AS id, null::text AS case_id, null::timestamptz AS dismissed_at WHERE false
		) ${lookupCtes} ${query}`;
	return (await statement.execute(trx)).rows[0];
}

function targetLookupType(step: ProgramStep): string | undefined {
	const { operation } = step;
	const placement = step.physicalPlacement ?? operation.placement;
	if (
		step.own ||
		operation.target.kind !== "expression" ||
		(placement?.kind === "save-to-case" &&
			(placement.keepTargetId || placement.directSelectionId)) ||
		(placement?.kind === "advanced" &&
			isSelectedEntryCaseTarget(operation.target))
	)
		return;
	return step.expressionSnapshotTypes.target ?? operation.caseType;
}

function linkLookupType(step: ProgramStep, index: number): string | undefined {
	const link = step.operation.links?.[index];
	if (
		link?.target?.kind !== "expression" ||
		link.keepTargetId ||
		step.nativeEntryLinkIds?.has(index) ||
		advancedIndexHoldsSelectedId(
			step.physicalPlacement ?? step.operation.placement,
			link.target,
		)
	)
		return;
	return step.expressionSnapshotTypes.links.get(index) ?? link.targetType;
}

/** Core evaluates [@case_id = value and @case_type = type] over the
 * restore. A number can match a differently spelled ID, or even two.
 * The result of the lookup is the stored text. The usual target checks
 * still authorize that exact ID against current rows before any write. */
function calculatedLookupId(
	program: CaseOperationProgram,
	openingRows: SubmissionBindings["openingRows"],
	request: EvalRequest,
	raw: unknown,
): string {
	const type = request.lookupType;
	if (!openingRows || type === undefined) return evaluatedText(raw);
	const key = isGeneratedScalar(raw)
		? (raw.booleanValue ?? Number(raw.submitted))
		: raw;
	if (typeof key !== "number" && typeof key !== "boolean") {
		const id = evaluatedText(raw);
		return matchesRestoredType(openingRows.get(id)?.case_type, type) ? id : "";
	}
	return evaluateInDeviceZone(
		resolveViewerTimeZone(program.viewerTimeZone),
		() => {
			let matched: string | undefined;
			for (const row of openingRows.values()) {
				if (
					!matchesRestoredType(row.case_type, type) ||
					!compareEqual(row.case_id, key, program.dayNumberEpoch ?? "utc")
				)
					continue;
				if (matched !== undefined)
					throw new SubmissionRejectedError({
						kind: "expression",
						reason: "several-values",
						operationUuid: request.operationUuid,
						operationId: request.operationId,
						slot: request.slot,
						fieldUuids: submissionExpressionFields(request.expression),
					});
				matched = row.case_id;
			}
			return matched ?? "";
		},
	);
}

/**
 * Evaluate a batch of expressions/predicates in one SELECT anchored on
 * the pre-submission session row (or anchor-free when the form loads
 * no case). Each projection compiles with ITS OWN instance's bindings
 * — parameters embed per expression, so one statement carries many
 * iterations' evaluations. Chunked well below Postgres's 1664-column
 * result cap.
 */
async function evaluateBatch(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	program: CaseOperationProgram,
	sessionFor: (instance: number) => SessionAnchor | undefined,
	bindingsFor: SubmissionBindings,
	requests: readonly EvalRequest[],
	preparedFormNodes?: ReadonlyMap<
		EvalRequest,
		NonNullable<TermBindings["formNodes"]>
	>,
): Promise<unknown[]> {
	if (
		program.openingReads &&
		program.lookupTableSchemas &&
		!program.lookupTableSchemas.projection
	)
		throw new Error("An opened form needs its captured worker lookup rows.");
	const formNodes =
		preparedFormNodes ?? (await bindingsFor.formNodes?.(requests));
	const heldFor = (classes: TermBindings["calculatedFieldClasses"]) =>
		classes === undefined
			? program.formFieldHeld
			: new Map([...(program.formFieldHeld ?? []), ...classes]);

	const evaluate = (subset: readonly EvalRequest[]) => {
		const lookup = program.openingReads ? collectWorkerLookupCtes() : undefined;
		const eb = expressionBuilder<Database, "cases">();
		const selections = subset.map((request, offset) => {
			const alias = `e${offset}`;
			const session = sessionFor(request.instance);
			const bindings = bindingsFor(request.instance);
			const origin = request.bracket && bindingsFor(request.bracket.origin);
			// A repeat row may have no case operation of its own. Its answers
			// and classes both come from the row, even when it has no overrides.
			const candidate = request.bracket?.candidate;
			const runtimeClasses = candidate
				? candidate.answers.calculatedClasses
				: bindings.calculatedFieldClasses;
			const formFieldHeld = heldFor(runtimeClasses);
			const ctx: PredicateCompileContext = {
				// An operation's values and conditions are the form's, which a
				// device evaluates over its casedb.
				reading: "casedb",
				db: subqueriesOf(trx),
				appId,
				projectId: host.projectId,
				anchorAlias: "c",
				...(session === undefined ? {} : { currentCaseType: session.caseType }),
				caseTypeSchemas: program.caseTypeSchemas,
				...(program.openingReads && {
					devicePropertyTypes: program.openingReads.cases.propertyTypes ?? {},
				}),
				formFieldTypes: program.formFieldTypes,
				formFieldCalculations: program.formFieldCalculations,
				...(formFieldHeld !== undefined && { formFieldHeld }),
				...(origin && {
					originFormFieldHeld:
						heldFor(origin.calculatedFieldClasses) ?? new Map(),
				}),
				...(program.organizationLevels === undefined
					? {}
					: { organizationLevels: program.organizationLevels }),
				...(program.openingReads && {
					workerPlaceLineage: program.openingReads.locations ?? [],
				}),
				...(program.workerPlaceIds === undefined
					? {}
					: { workerPlaceIds: program.workerPlaceIds }),
				...(program.lookupTableSchemas === undefined
					? {}
					: { lookupTableSchemas: program.lookupTableSchemas }),
				...(lookup && { workerLookupRowsSource: lookup.source }),
				bindings: {
					...bindings,
					// Outside a bracket, current() on a property value uses
					// this same row and its verified answer classes.
					...(request.writeValue && { originFormFields: bindings.formFields }),
					...(candidate && {
						formFields: candidate.answers.formFields,
						calculatedFieldClasses: runtimeClasses,
						formRepeatPositions: candidate.repeatPositions,
						originFormFields: origin?.formFields,
					}),
					formNodes: formNodes?.get(request),
				},
			};
			const calculation = request.numberCalculation;
			const submittedNumber =
				calculation &&
				evaluateInDeviceZone(
					resolveViewerTimeZone(program.viewerTimeZone),
					() =>
						calculation.calculate((uuid, type) => {
							const answer = ctx.bindings.formFields?.get(uuid);
							if (answer === "") return Number.NaN;
							if (typeof answer !== "string" && typeof answer !== "number")
								throw new CaptureSubmissionRejectedError(
									"A case calculation needs one answer from each question. You can reopen the form and try again.",
								);
							// The replayed class of a Hidden Value can differ from its
							// inferred type, especially when reading stored case text.
							const epoch = program.dayNumberEpoch ?? "utc";
							if (program.formFieldKinds?.get(uuid) === "hidden") {
								switch (runtimeClasses?.get(uuid)) {
									case "boolean":
										return toNumber(answer === "1", epoch);
									case "date":
										return toNumber(
											XPathDate.parse(String(answer)) ?? Number.NaN,
											epoch,
										);
								}
								if (formFieldHeld?.get(uuid) === "number")
									return Number(answer);
							}
							if (type === "text" || formFieldHeld?.get(uuid) === "string")
								return toNumber(answer, epoch);
							const parsed = readNumericAnswer(type, String(answer));
							if (!parsed.ok)
								throw new CaptureSubmissionRejectedError(parsed.error);
							return parsed.value;
						}),
				);
			// The trim guard wraps the number in replace(). Core's
			// XPathReplaceFunc uses FunctionUtils.toString before wrapping
			// the result, so even NaN reaches a guarded column as text.
			const projection =
				submittedNumber !== undefined
					? eb.val(
							calculation?.trimmed
								? xpathToString(submittedNumber)
								: (submittedNumberText(submittedNumber) ?? ""),
						)
					: request.bracket && request.expression !== undefined
						? compileCaseDatumNodeTest(request.expression, {
								...expressionContextFor(ctx),
								caseDatumPosition: eb.val(request.bracket.position),
							})
						: request.predicate !== undefined
							? eb
									.case()
									.when(compilePredicate(request.predicate, ctx))
									.then(true)
									.else(false)
									.end()
							: request.expression !== undefined
								? compileSubmissionValue(
										request.expression,
										{
											...expressionContextFor(ctx),
											submissionDateTimeBinding: request.dateTimeBinding,
											// Read the source before the generated bind wraps
											// it. A shared row also tests this value for presence.
											deviceCaseCalculation:
												request.generatedReading !== undefined ||
												request.lookupType !== undefined
													? true
													: undefined,
											submittedUpdateAnswer: request.submittedUpdateAnswer,
										},
										request.savedAsText === true,
										request.keepsCaseLeaf,
									)
								: undefined;
			if (projection === undefined) {
				throw new Error(
					compilerBugMessage({
						where: "case-store.submissionEnvelope.evaluateBatch",
						invariant:
							"an evaluation request carried neither expression nor predicate",
						detail:
							"Each request is exactly one of the two shapes; the projection builders in this module construct them. Hint: an empty request indicates a builder emitted a placeholder without content.",
					}),
				);
			}
			if (session === undefined) return projection.as(alias);
			return trx
				.selectFrom("cases as c")
				.select(projection.as("value"))
				.where("c.app_id", "=", appId)
				.where("c.case_id", "=", session.caseId)
				.where("c.project_id", "=", host.projectId)
				.limit(1)
				.as(alias);
		});
		return readOpeningValues(
			trx,
			program,
			host.projectId,
			trx.selectNoFrom(selections),
			lookup?.appendCtes() ?? sql``,
		);
	};
	const results: unknown[] = new Array(requests.length);
	const CHUNK = 400;
	for (let start = 0; start < requests.length; start += CHUNK) {
		const chunk = requests.slice(start, start + CHUNK);
		await sql`SAVEPOINT submission_expression`.execute(trx);
		let row: Record<string, unknown> | undefined;
		try {
			row = await evaluate(chunk);
		} catch (error) {
			const reasonFor = (failure: unknown) => {
				const code =
					failure !== null && typeof failure === "object" && "code" in failure
						? failure.code
						: undefined;
				if (code === "21000") return "several-values" as const;
				// Core rejects a substr end that remains negative after
				// counting back from the end of the input.
				if (code === "22011") return "invalid-value" as const;
				// nova_device_text_argument raises this for a value Core
				// cannot use as text. Other invalid SQL parameters are not
				// evidence of a worker's answer.
				if (
					code === "22023" &&
					failure instanceof Error &&
					failure.message.endsWith(
						" reads this value as text, and it is not text.",
					)
				)
					return "invalid-value" as const;
				return code === "22P02" || code === "22007" || code === "22008"
					? ("invalid-value" as const)
					: code === "22012"
						? ("division-by-zero" as const)
						: code === "22003"
							? ("numeric-overflow" as const)
							: undefined;
			};
			if (!reasonFor(error)) throw error;
			await sql`ROLLBACK TO SAVEPOINT submission_expression`.execute(trx);
			// Find the first failing projection in the same pre-effect transaction.
			// Each probe binds only the subset's own tables. Halving the ordered
			// range avoids sending up to 400 copies of the same captured data.
			let first = 0;
			let end = chunk.length;
			while (end - first > 1) {
				const middle = first + Math.floor((end - first) / 2);
				try {
					await evaluate(chunk.slice(first, middle));
					first = middle;
				} catch (cause) {
					if (!reasonFor(cause)) throw cause;
					await sql`ROLLBACK TO SAVEPOINT submission_expression`.execute(trx);
					end = middle;
				}
			}
			const request = chunk[first];
			try {
				await evaluate([request]);
			} catch (cause) {
				const reason = reasonFor(cause);
				if (!reason) throw cause;
				await sql`ROLLBACK TO SAVEPOINT submission_expression`.execute(trx);
				await sql`RELEASE SAVEPOINT submission_expression`.execute(trx);
				throw new SubmissionRejectedError(
					{
						kind: "expression",
						reason,
						operationUuid: request.operationUuid,
						operationId: request.operationId,
						slot: request.slot,
						fieldUuids: submissionExpressionFields(
							request.expression,
							request.predicate,
						),
					},
					{ cause },
				);
			}
			// A non-reproducible failure is still an infrastructure error, not a guess.
			throw error;
		}
		await sql`RELEASE SAVEPOINT submission_expression`.execute(trx);
		if (row === undefined) {
			throw new Error(
				compilerBugMessage({
					where: "case-store.submissionEnvelope.evaluateBatch",
					invariant: "an expression-only SELECT returned no result row",
				}),
			);
		}
		const record = row as Record<string, unknown>;
		for (let offset = 0; offset < chunk.length; offset++) {
			const request = chunk[offset];
			const reading =
				request.lookupType === undefined ? request.generatedReading : "binding";
			let result = record[`e${offset}`];
			// A later calculation reads the formatted property text before
			// the write reaches storage. A copied case leaf keeps its text.
			if (
				reading === "binding" &&
				request.dateTimeBinding === "property" &&
				(result instanceof Date || typeof result === "string")
			)
				result =
					storageValueFromEvaluation(
						result,
						"datetime",
						resolveViewerTimeZone(program.viewerTimeZone),
					) ?? "";
			// A direct Hidden Value saved to text supplies its submitted
			// spelling. Only its verified class can make it a number again.
			if (
				reading &&
				reading !== "shared" &&
				typeof result === "string" &&
				result !== ""
			) {
				const source = caseWriteValueField(request.expression);
				if (
					source?.link === false &&
					bindingsFor(request.instance).calculatedFieldClasses?.get(
						source.field,
					) === "number"
				)
					result = Number(result);
			}
			if (reading === "xpathString" && typeof result === "number")
				result = xpathToString(result);
			else if (isGeneratedScalar(result)) {
				if (
					(reading === "shared" || reading === "binding") &&
					result.xpathString === "NaN"
				)
					result = Number.NaN;
				else if (reading === "shared") result = result.submitted;
				else if (reading !== "binding") result = result[reading ?? "submitted"];
			}
			results[start + offset] =
				request.lookupType === undefined
					? result
					: calculatedLookupId(
							program,
							bindingsFor.openingRows,
							request,
							result,
						);
		}
	}
	return results;
}

// ---------------------------------------------------------------
// Evaluated-value → storage conversion
// ---------------------------------------------------------------

/**
 * Convert one pg-deserialized evaluation result into the JSON storage
 * shape the destination property's data type expects — the executor's
 * explicit multi-select/temporal/numeric serialization boundary. The
 * row's AJV validation (against the destination type's schema) remains
 * the authority; this conversion only maps driver shapes (a `Date`, a
 * numeric string) onto the canonical stored lexical forms.
 *
 * An undefined conversion is an empty evaluated value. The caller stores the
 * submitted empty leaf as an empty string or an empty selection list. An
 * update excluded by relevance or its only-if-changed condition has no leaf.
 *
 * `zone` is the submitting viewer's timezone where one is known
 * (`CaseOperationProgram.viewerTimeZone`), because a form answer reaching
 * this boundary can be a wall clock a person just entered in that zone. A
 * date and time is then stored as the text CommCare HQ stores for its
 * moment, UTC with six fraction digits and `Z`, the text a phone writes
 * (`caseDatetimeValue`). It falls back to UTC for a caller with no viewer,
 * which is deterministic rather than the server's incidental zone.
 */
export function storageValueFromEvaluation(
	value: unknown,
	dataType: CasePropertyDataType,
	zone = "UTC",
): JsonValue | undefined {
	if (
		value === null ||
		value === undefined ||
		value === "" ||
		(Array.isArray(value) && value.length === 0)
	) {
		return undefined;
	}
	switch (dataType) {
		case "multi_select": {
			if (Array.isArray(value)) return value.map((entry) => String(entry));
			// A calculated answer can take its type from a list of choices
			// but return a number. Store the code the device submitted.
			if (typeof value === "number") {
				const code = submittedNumberText(value);
				return code === undefined ? undefined : [code];
			}
			// One choice saved to a list of choices (`ruleSets.ts::
			// isValueStorageAssignable`): the list a device reads from the
			// text it stores, its values split on spaces.
			if (typeof value === "string") {
				const tokens = caseChoiceValueTokens(value);
				return tokens.length === 0 ? undefined : tokens;
			}
			throw new Error(
				compilerBugMessage({
					where: "case-store.submissionEnvelope.storageValueFromEvaluation",
					invariant: `a multi-select write evaluated to a non-array ${typeof value}`,
					detail:
						"A list of choices expects a token array, submitted text or a calculated number. Another shape means its runtime representation was lost upstream.",
				}),
			);
		}
		case "int":
		case "decimal": {
			const number = typeof value === "number" ? value : Number(String(value));
			// Store the number the untyped case update actually sent. A fresh
			// calculation within Core’s integer tolerance writes that integer.
			return Number.isFinite(number)
				? Number(numericAnswerText(number))
				: number;
		}
		case "date": {
			if (value instanceof Date) return localDayText(value);
			return dayText(String(value), zone);
		}
		case "datetime": {
			// A date and time on a case is the text CommCare HQ stores, UTC
			// with six fraction digits and `Z`, the text a phone writes too. A
			// `Date` came back from a pg `timestamptz` and already denotes an
			// exact instant; only a string can still be the naive wall clock
			// a form answer carries, read in the viewer's zone. A moment whose
			// UTC year has no four digits (a literal's offset or a date added
			// to past 9999) keeps an offset that gives it one, as the device's
			// own spelling of such a literal does.
			if (value instanceof Date) return caseInstantText(value.getTime());
			return caseDatetimeValue(String(value), zone);
		}
		case "time": {
			// A typed Time answer already has Core's bare-clock spelling.
			// Copying an untyped case leaf keeps the source's offset and text.
			return String(value);
		}
		case "text":
		case "single_select":
		case "geopoint": {
			// A number, a date or a location saved to text is the text a device
			// submits for it (`casePropertyTypes.ts::TEXT_JOINED_DATA_TYPES`; a
			// location is already its four numbers' text): a number read
			// back as a double (`compileSubmissionValue`) as
			// `Recalculate.wrapData` holds it, and a date, which a `date`
			// column gives in the process's local time, as its day. A direct
			// answer that saves its full instant uses the datetime arm.
			if (typeof value === "number") return submittedNumberText(value);
			if (value instanceof Date) return localDayText(value);
			if (Array.isArray(value)) return value.map(String).join(" ");
			return String(value);
		}
		default: {
			const _exhaustive: never = dataType;
			throw new Error(
				unhandledKindMessage({
					where: "case-store.submissionEnvelope.storageValueFromEvaluation",
					family: "CasePropertyDataType",
					received: _exhaustive,
					knownKinds: [...casePropertyDataTypes],
				}),
			);
		}
	}
}

/**
 * The day a `date` property keeps of a value's text. A date and time (a
 * date-and-time question's answer saved to a day,
 * `ruleSets.ts::isAnswerWriteAssignable`) keeps the day of its moment where
 * the device is: Core wraps it as `DateData` (`Recalculate.java::wrapData`),
 * which a device writes as its day in its own zone, the viewer's here
 * (`zone`). Any other text is kept as it is, for the schema to judge.
 */
function dayText(text: string, zone: string): string {
	const trimmed = text.trim();
	if (!trimmed.includes("T")) return text;
	const instant = Date.parse(storageDatetimeValue(trimmed, zone));
	if (Number.isNaN(instant)) return text;
	return instantDatetimeValue(instant, zone).slice(0, 10);
}

/** node-postgres parses a `date` column in LOCAL time; read the local
 * calendar parts back so the stored lexical day is the day Postgres
 * emitted, whatever the process zone. */
function localDayText(value: Date): string {
	const y = value.getFullYear();
	const m = `${value.getMonth() + 1}`.padStart(2, "0");
	const d = `${value.getDate()}`.padStart(2, "0");
	return `${y}-${m}-${d}`;
}

/** The text a device submits for a calculated number: `wrapData`'s data
 * uncast (`numericAnswerText`), and `Double.toString` of an infinity. NaN
 * is `wrapData`'s blank. */
/** `Double.toString` of a nonfinite double. */
const JAVA_NONFINITE_TEXT = new Set(["Infinity", "-Infinity", "NaN"]);

function submittedNumberText(value: number): string | undefined {
	if (Number.isNaN(value)) return undefined;
	if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
	return numericAnswerText(value);
}

/** The data type of the property an operation's write saves to: the
 * operation's result type (the retype destination when it retypes, since
 * the wire applies the writes and the type change in one block), or the
 * type a write's `via` chain reaches; text where the catalog holds no
 * type. */
function writeDataType(
	program: CaseOperationProgram,
	envelope: EnvelopeCaseOperation,
	writeIndex: number,
): CasePropertyDataType {
	const operation = envelope.operation;
	const write = operation.writes?.[writeIndex];
	const caseType =
		write?.via === undefined
			? (operation.retype ?? operation.caseType)
			: envelope.viaCaseTypes?.get(writeIndex);
	const schema =
		caseType === undefined ? undefined : program.caseTypeSchemas.get(caseType);
	return (
		schema?.properties?.find((property) => property.name === write?.property)
			?.data_type ?? "text"
	);
}

/** The generated update and its own write use the same formatter as
 * caseOps.ts. An explicit calendar-day projection never sends a clock. */
function propertyDateTimeBinding(
	program: CaseOperationProgram | undefined,
	envelope: EnvelopeCaseOperation,
	index: number | undefined,
): EvalRequest["dateTimeBinding"] {
	if (!program || index === undefined) return;
	const write = envelope.operation.writes?.[index];
	if (!write) return;
	const source = caseWriteValueField(write.value);
	// Date opened takes a calendar day unless the form saves an
	// actual timestamp answer. Giving the built-in property a label
	// adds it to the storage catalog as a datetime. That read type
	// must not turn today() into a formatted instant on an update.
	const destination =
		write.property === CASE_OPENED_DAY_PROPERTY
			? "text"
			: writeDataType(program, envelope, index);
	if (
		savesFormattedInstant(
			write,
			write.value.kind === "date-coerce" ? write.value : undefined,
			destination,
			source?.link === false
				? program.formFieldTypes?.get(source.field)
				: undefined,
		)
	)
		return "property";
}

/** Coerce an evaluated scalar to the text the wire's calculate would
 * produce — the shape names, owners, keys, and target ids ride. A value
 * requested with `keepsCaseLeaf` that copies a case value comes back as
 * `{ caseLeaf }` (`compileExpression.ts::compileCaseCopyWrite`); its text is
 * the leaf's. */
function evaluatedText(value: unknown): string {
	if (isGeneratedScalar(value)) return value.submitted;
	if (value === null || value === undefined) return "";
	if (value instanceof Date) return value.toISOString();
	if (Array.isArray(value)) return value.map(String).join(" ");
	const leaf = copiedCaseLeaf(value);
	if (leaf !== undefined) return leaf ?? "";
	return String(value);
}

/** The text of a copied case value (`{ caseLeaf }`), `null` for a copied
 *  absent value, or `undefined` for any other evaluated value. */
function copiedCaseLeaf(value: unknown): string | null | undefined {
	if (
		typeof value === "object" &&
		value !== null &&
		"caseLeaf" in value &&
		(typeof value.caseLeaf === "string" || value.caseLeaf === null)
	)
		return value.caseLeaf;
	return undefined;
}

/** The text of an untyped calculated case attribute or element after
 * Recalculate.wrapData, including a number computed by Postgres. */
function calculatedCaseLeafText(value: unknown): string {
	return typeof value === "number"
		? (submittedNumberText(value) ?? "")
		: evaluatedText(value);
}

/** The submitted ID or property stays the lookup key. A calculation that
 * reads the same node sees the class returned by XPathPathExpr instead. */
function calculatedScalarBinding(
	raw: unknown,
	submitted: string,
	numeric = false,
): GeneratedScalar | undefined {
	if (submitted !== "" && (typeof raw === "number" || numeric))
		return { submitted, xpathString: xpathToString(Number(submitted)) };
	if (isGeneratedScalar(raw) && raw.submitted === submitted) return raw;
}

// ---------------------------------------------------------------
// The executor
// ---------------------------------------------------------------

function submissionExpressionFields(
	...expressions: readonly (DomainExpression | undefined)[]
): string[] {
	const fields = new Set<string>();
	for (const expression of expressions) {
		if (expression === undefined) continue;
		walkExpressionTerms(expression, (term) => {
			if (term.kind === "field") fields.add(term.uuid);
		});
	}
	return [...fields];
}

interface SubmittedCaseProperty {
	readonly property: string;
	readonly value: JsonValue;
	readonly copiedCaseLeaf?: true;
	readonly deviceValue?: string | string[];
	readonly deviceOpenedDate?: string | null;
}

export type DevicePropertySpellings = Map<
	string,
	Record<string, string | string[]>
>;

interface ResolvedInstance {
	readonly instance: PhysicalInstance;
	readonly index: number;
	readonly executed: boolean;
	/** Concrete resolved target id ("" only when skipped). */
	readonly caseId: string;
	/** Pre-submission type of an existing target row, absent for a
	 * fresh create. */
	readonly snapshotCaseType?: string;
	readonly targetById?: true;
	readonly submittedCaseType?: string;
	/** A type in the device's view that HQ has changed during receipt. */
	readonly receivedCaseType?: string;
	/** Holds the submitted id for HQ history without changing device state. */
	readonly childlessBlock?: true;
	/** The main case block contains a child Core acts on. */
	readonly deviceCaseAction?: true;
	/** True when an authored-key create resolved to an existing row —
	 * the create-of-existing merge arm. */
	readonly mergesExisting: boolean;
	/** The operation supplies the text schema for an unlisted case type. */
	readonly neutralTextProperties?: ReadonlySet<string>;
	/** Core trims the type even when HQ received the original text. */
	readonly deviceCaseType?: string;
	/** The physical sibling guard's type assignment. The server orders it independently. */
	readonly retypeFromGuard?: string;
	readonly earlierGuardTypes?: readonly string[];
	readonly deviceGuardTypes?: readonly string[];
	/** A create with the exact id it calculated. */
	readonly exactCreateId?: boolean;
	/** A deterministic create's block assigns its type on every submission. */
	readonly keyedCreateId?: true;
	readonly entryNamed?: boolean;
	readonly preparedName?: string;
	readonly preparedRename?: string;
	readonly preparedOwner?: string;
	/** Core falls back to the block's worker. HQ only defaults a case
	 * without a stored owner when the create omits that leaf. */
	readonly omittedCreateOwner?: true;
	readonly preparedLaterOwner?: string;
	readonly attribution?: SubmittedCaseAttribution;
	/** Executing writes only, in authored order, storage-converted
	 * against the operation's RESULT type (retype destination when the
	 * operation retypes — the wire applies writes and the type change in
	 * one block). A present empty leaf has a value. Only omitted leaves
	 * are absent from this list. */
	readonly writes: readonly SubmittedCaseProperty[];
	readonly links: ReadonlyArray<ResolvedLink>;
	/** Executing writes that save through an index to a case above, each
	 * on the case the chain reached in the pre-submission snapshot. A chain
	 * that reaches no case saves nothing, so it has no entry. */
	readonly viaWrites: readonly ResolvedViaWrite[];
	/** A fully authorized routed update whose case block has no relevant property. */
	readonly emptyLinkedCaseIds?: readonly string[];
	readonly linkedTargetTypes?: ReadonlyMap<string, string>;
	/** The case closes after its writes: a close operation, or the own arm
	 * whose close condition held. */
	readonly closes: boolean;
}

interface ResolvedViaWrite extends SubmittedCaseProperty {
	readonly path: string;
	readonly caseId: string;
	readonly submittedCaseType?: string;
	readonly linkedCaseType?: string;
}

export interface ResolvedLink {
	readonly identifier: string;
	readonly relationship: "child" | "extension";
	readonly targetType: string;
	/** Null = remove the identifier's edge. */
	readonly targetCaseId: string | null;
	/** HQ's normalized index value, when it differs from what Core stored. */
	readonly receivedTargetCaseId?: string;
	readonly snapshotCaseType?: string;
	readonly keepTargetId?: true;
}

const MAX_SELECTED_CASES = 100;

/** The owner CommCare HQ's build gives a case it creates beside an
 *  `owner_id` update (`const.py::UNOWNED_EXTENSION_OWNER_ID`). */
const UNOWNED_OWNER_ID = "-";

function rejectSelection(
	rejection: Extract<
		ConstructorParameters<typeof SubmissionRejectedError>[0],
		{ kind: "selection" }
	>,
): never {
	throw new SubmissionRejectedError(rejection);
}

function validatedSelectedCaseIds(
	args: ApplySubmissionArgs,
	appTestNamespace: boolean,
): readonly string[] {
	const ordinary = args.ordinary;
	if (ordinary.kind !== "followup" && ordinary.kind !== "close") {
		const programCaseIds = args.operations?.sessionCaseIds;
		if (ordinary.kind === "registration" && programCaseIds !== undefined) {
			rejectSelection({
				kind: "selection",
				reason: "program-selection-mismatch",
			});
		}
		if (programCaseIds === undefined) return [];
		if (programCaseIds.length === 0) {
			rejectSelection({
				kind: "selection",
				reason: "empty",
				maximum: MAX_SELECTED_CASES,
			});
		}
		if (programCaseIds.length > MAX_SELECTED_CASES) {
			rejectSelection({
				kind: "selection",
				reason: "too-many",
				maximum: MAX_SELECTED_CASES,
			});
		}
		const seen = new Set<string>();
		for (const caseId of programCaseIds) {
			if (caseId.trim().length === 0) {
				rejectSelection({
					kind: "selection",
					reason: "not-found-or-out-of-scope",
					caseId,
				});
			}
			if (seen.has(caseId)) {
				rejectSelection({ kind: "selection", reason: "duplicate", caseId });
			}
			seen.add(caseId);
		}
		return programCaseIds;
	}
	const caseIds = ordinary.caseIds;
	const authoredMaximum = ordinary.selection.maximum;
	const selectedRecordBudget = args.recordSelection
		? CASE_SELECTION_MAXIMUM
		: args.boundedFlatClose
			? ordinary.kind === "close"
				? FLAT_CLOSE_CASE_EFFECTS
				: FLAT_CLOSE_SELECTED_RECORDS
			: appTestNamespace
				? APP_TEST_RECORD_LIMIT
				: MAX_SELECTED_CASES;
	const supportedMaximum =
		appTestNamespace || (args.boundedFlatClose && ordinary.kind === "followup")
			? CASE_SELECTION_MAXIMUM
			: selectedRecordBudget;
	const suppliedByEndpoint =
		args.recordSelection?.audience.endpoint !== undefined;
	const maximum = suppliedByEndpoint
		? selectedRecordBudget
		: Math.min(authoredMaximum, selectedRecordBudget);
	if (
		!Number.isInteger(authoredMaximum) ||
		authoredMaximum < 1 ||
		authoredMaximum > supportedMaximum ||
		(ordinary.selection.kind === "single" && authoredMaximum !== 1)
	) {
		rejectSelection({
			kind: "selection",
			reason: "too-many",
			maximum: Math.max(1, maximum),
		});
	}
	if (caseIds.length === 0) {
		rejectSelection({ kind: "selection", reason: "empty", maximum });
	}
	if (caseIds.length > maximum) {
		rejectSelection({ kind: "selection", reason: "too-many", maximum });
	}
	const seen = new Set<string>();
	for (const caseId of caseIds) {
		if (caseId.trim().length === 0) {
			rejectSelection({
				kind: "selection",
				reason: "not-found-or-out-of-scope",
				caseId,
			});
		}
		if (!suppliedByEndpoint && seen.has(caseId)) {
			rejectSelection({ kind: "selection", reason: "duplicate", caseId });
		}
		seen.add(caseId);
	}
	if (ordinary.selection.kind === "single" && caseIds.length !== 1) {
		rejectSelection({ kind: "selection", reason: "too-many", maximum: 1 });
	}
	if (
		args.operations !== undefined &&
		(args.operations.sessionCaseIds === undefined ||
			args.operations.sessionCaseIds.length !== caseIds.length ||
			args.operations.sessionCaseIds.some(
				(caseId, index) => caseId !== caseIds[index],
			))
	) {
		rejectSelection({
			kind: "selection",
			reason: "program-selection-mismatch",
		});
	}
	if (ordinary.selection.kind === "multiple") {
		for (const entry of args.operations?.operations ?? []) {
			// Inside an operation that runs per selected case, a link to the
			// loaded case names that selected case; any other operation runs
			// once for the form and has no one selected case to name.
			if (
				!caseOperationRunsPerSelectedCase(entry.operation) &&
				(entry.operation.links ?? []).some(
					(link) => link.target?.kind === "session",
				)
			) {
				rejectSelection({
					kind: "selection",
					reason: "session-link-not-supported",
				});
			}
		}
	}
	return caseIds;
}

function flatCloseSelectionOf(
	args: ApplySubmissionArgs,
	caseIds: readonly string[],
) {
	if (!args.boundedFlatClose) return undefined;
	const { ordinary, operations: program } = args;
	const opening = program?.openingReads;
	const operation = program?.operations[0]?.operation;
	const root = program?.scopes[0];
	const orderedScope = program?.scopeOrder?.[0];
	const orderedEffect = program?.effectOrder?.[0];
	if (
		(ordinary.kind !== "close" && ordinary.kind !== "followup") ||
		ordinary.selection.kind !== "multiple" ||
		ordinary.additionalCaseTypes?.length ||
		!opening ||
		!opening.currentOwnerIds.length ||
		!program ||
		program.ownCase?.formType !== ordinary.kind ||
		program.ownCase.caseType !== ordinary.caseType ||
		program.ownCase.closeCondition !== undefined ||
		program.ownCase.openCondition !== undefined ||
		program.operations.length !== 1 ||
		operation?.action !== "own" ||
		operation.name !== undefined ||
		operation.owner !== undefined ||
		operation.writes?.length ||
		operation.links?.length ||
		program.groupDefaults !== undefined ||
		program.scopes.length !== 1 ||
		root?.repeat !== undefined ||
		root?.iterations.length !== 1 ||
		(program.scopeOrder !== undefined &&
			(program.scopeOrder.length !== 1 ||
				orderedScope?.repeat !== undefined ||
				orderedScope?.iteration !== 0)) ||
		(program.effectOrder !== undefined &&
			(program.effectOrder.length !== 1 ||
				orderedEffect?.repeat !== undefined ||
				orderedEffect?.iteration !== 0 ||
				orderedEffect.absent ||
				orderedEffect.operationUuids.length !== 1 ||
				orderedEffect.operationUuids[0] !== operation.uuid)) ||
		args.captureIntent ||
		args.connect ||
		args.webActivity ||
		(ordinary.kind === "close" && caseIds.length > FLAT_CLOSE_CASE_EFFECTS)
	)
		throw new CaptureSubmissionRejectedError(
			"This form could not use the selected records together.",
		);

	const openedIds = new Set(opening.cases.rows.map((row) => row.case_id));
	if (
		openedIds.size !== caseIds.length ||
		caseIds.some((id) => !openedIds.has(id))
	)
		throw new CaptureSubmissionRejectedError(
			"The selected records changed. Reopen the form to choose them again.",
		);
	const deviceRows = opening.cases.rows.filter(
		(row) =>
			row.deviceReceivedCaseId !== undefined ||
			hasReceivedCaseTypeSpelling(row),
	);
	return {
		appId: args.appId,
		caseIds,
		caseType: ordinary.caseType,
		ownerIds: opening.currentOwnerIds,
		...(opening.withoutWorkerProfileRecords && {
			withoutWorkerProfileRecords: true as const,
		}),
		...(deviceRows.length > 0 && {
			deviceCasePatch: { rows: deviceRows, indices: [] },
		}),
		withoutEffects: ordinary.kind === "followup",
	};
}

/** Verify the schedule and selected-case budget before reading or locking any case. */
export function prepareSubmissionEnvelope(
	args: ApplySubmissionArgs,
	appTestNamespace = false,
) {
	const selectedCaseIds = validatedSelectedCaseIds(args, appTestNamespace);
	const flatClose = flatCloseSelectionOf(args, selectedCaseIds);
	const program = args.operations;
	const steps =
		program === undefined ? [] : programSteps(program, args.ordinary);
	const multiple =
		(args.ordinary.kind === "followup" || args.ordinary.kind === "close") &&
		args.ordinary.selection.kind === "multiple";
	const effectTargets =
		multiple &&
		program?.openingReads &&
		steps.some(({ operation }) => caseOperationRunsPerSelectedCase(operation))
			? selectedCaseEffectTargets(selectedCaseIds)
			: selectedCaseIds;
	const selected = new Set(selectedCaseIds);
	const extraTargets = [
		...new Set(effectTargets.filter((id) => id !== "" && !selected.has(id))),
	];
	if (extraTargets.length > 0) {
		const restored = new Set(
			program?.openingReads?.cases.rows.map(({ case_id }) => case_id),
		);
		if (extraTargets.some((id) => !restored.has(id)))
			throw new CaptureSubmissionRejectedError(
				"One selected case ID contains spaces and points to a case this worker cannot access. You can return to the list and choose different cases.",
			);
	}
	return {
		selectedCaseIds,
		extraTargets,
		flatClose,
		operations:
			program && steps.length > 0
				? {
						program,
						instances: planPhysicalInstances(
							program,
							steps,
							args.ordinary,
							effectTargets,
						),
					}
				: undefined,
	};
}

export interface DeviceOwner {
	readonly value: string | null;
	/** The device's custom property representation before the submission, if unchanged. */
	readonly storedUser?: JsonValue;
}

export interface DeviceCaseWrites {
	readonly columns: Set<
		| "case_name"
		| "case_type"
		| "owner_id"
		| "modified_by"
		| "external_id"
		| "location_id"
		| "opened_on"
		| "status"
		| "closed_on"
		| "parent_case_id"
	>;
	/** The ordinary leaves stored beside columns of the same name. */
	readonly savedProperties: Set<string>;
	/** The dynamic leaves present in the transaction. */
	readonly properties: Set<string>;
	readonly indices: Set<string>;
	created?: "fresh" | "existing";
}

export interface DeviceCaseTimes {
	/** The first create and last modifying/closing updates in device order. */
	readonly openedByCreate?: { readonly at?: string };
	/** An explicit date_opened row replaces the device’s automatic opening day. */
	readonly openedByWrite?: string | null;
	readonly modifiedAt?: string;
	readonly closedByBlock?: { readonly at?: string };
}

export async function executeSubmissionEnvelope(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	args: ApplySubmissionArgs,
	prepared: ReturnType<typeof prepareSubmissionEnvelope>,
): Promise<
	SubmissionEnvelopeResult & {
		readonly deviceExternalIds: DeviceExternalIds;
		readonly devicePropertySpellings: DevicePropertySpellings;
		readonly deviceOwners: ReadonlyMap<string, DeviceOwner>;
		readonly deviceCaseIdLeaves: ReadonlySet<string>;
		readonly deviceTimes: ReadonlyMap<string, DeviceCaseTimes>;
		readonly deviceWrites: ReadonlyMap<string, DeviceCaseWrites>;
		readonly deviceUnchangedTimes: ReadonlyMap<string, Date | null>;
		readonly receivedDevicePatch?: ReceivedCaseDevicePatch;
	}
> {
	const deviceExternalIds: DeviceExternalIds = new Map();
	const devicePropertySpellings: DevicePropertySpellings = new Map();
	const deviceOwners = new Map<string, DeviceOwner>();
	const deviceCaseIdLeaves = new Set<string>();
	const deviceTimes = new Map<string, DeviceCaseTimes>();
	const noteDeviceTime = (caseId: string, entry?: ResolvedInstance) => {
		const last = deviceTimes.get(caseId);
		const at = entry?.attribution?.deviceAt ?? entry?.attribution?.at;
		deviceTimes.set(caseId, {
			modifiedAt: at,
			openedByWrite: last?.openedByWrite,
			openedByCreate:
				last?.openedByCreate ??
				(entry?.instance.envelope.operation.action === "create"
					? { at }
					: undefined),
			closedByBlock: entry?.closes ? { at } : last?.closedByBlock,
		});
	};
	const deviceWrites = new Map<string, DeviceCaseWrites>();
	const writesFor = (caseId: string): DeviceCaseWrites => {
		const previous = deviceWrites.get(caseId);
		if (previous !== undefined) return previous;
		const writes: DeviceCaseWrites = {
			columns: new Set(),
			properties: new Set(),
			savedProperties: new Set(),
			indices: new Set(),
		};
		deviceWrites.set(caseId, writes);
		return writes;
	};
	const noteLeaf = (
		caseId: string,
		property: string,
		deviceOpenedDate?: string | null,
	) => {
		const writes = writesFor(caseId);
		if (property === CASE_OPENED_DAY_PROPERTY) {
			writes.columns.add("opened_on");
			deviceTimes.set(caseId, {
				...deviceTimes.get(caseId),
				openedByWrite: deviceOpenedDate,
			});
		} else if (property === "owner_id" || property === "userid") {
			// Core exposes the same data slot as an attribute and a child.
			writes.columns.add("owner_id");
			writes.columns.add("modified_by");
			writes.properties.add("userid");
		} else if (isSavedCasePropertySharingMetadata(property)) {
			writes.savedProperties.add(property);
		} else if (property === "case_name" || isTextScalarColumnWrite(property)) {
			writes.columns.add(property);
		} else {
			writes.properties.add(property);
		}
	};
	const deviceUnchangedTimes = new Map<string, Date | null>();
	const { selectedCaseIds, operations } = prepared;
	const opening = args.operations?.openingReads ?? args.selectionOpening;
	const blankCases = new Set(opening?.androidEndpointBlankCases);
	const currentAccess =
		opening &&
		buildRestoreScope(trx, {
			appId: args.appId,
			projectId: host.projectId,
			ownerIds: opening.currentOwnerIds,
			...(opening.withoutWorkerProfileRecords && {
				withoutWorkerProfileRecords: true as const,
			}),
		});
	const selectedAnchors = await loadSelectedCaseAnchors(
		trx,
		host,
		args.appId,
		args.ordinary,
		selectedCaseIds.filter((caseId) => !blankCases.has(caseId)),
		currentAccess,
		opening?.submittedCaseIds,
		opening?.cases.rows,
	);
	const sessionAnchors =
		prepared.extraTargets.length === 0
			? selectedAnchors
			: new Map([
					...selectedAnchors,
					...(await loadSelectedCaseAnchors(
						trx,
						host,
						args.appId,
						{ kind: "none" },
						prepared.extraTargets,
						currentAccess,
						opening?.submittedCaseIds,
						opening?.cases.rows,
					)),
				]);
	if (prepared.flatClose)
		await host.checkFlatCloseSelection(trx, prepared.flatClose);
	const operationRecords: OperationEffectRecord[] = [];
	const reachedWriteCaseIds = new Set<string>();
	let registeredCaseId: string | undefined;
	let receivedDevicePatch: ReceivedCaseDevicePatch | undefined;

	if (operations !== undefined && !prepared.flatClose?.withoutEffects) {
		const program = await resolveOperationProgram(
			trx,
			host,
			args,
			operations.program,
			operations.instances,
			sessionAnchors,
		);
		registeredCaseId = program.registeredCaseId;
		for (const entry of program.resolved) {
			if (entry.deviceCaseAction) {
				noteDeviceTime(entry.caseId, entry);
				const operation = entry.instance.envelope.operation;
				if (
					operation.action === "create" ||
					operation.retype !== undefined ||
					entry.retypeFromGuard !== undefined
				)
					writesFor(entry.caseId).columns.add("case_type");
				if (operation.action === "create") {
					const writes = writesFor(entry.caseId);
					writes.created ??= entry.mergesExisting ? "existing" : "fresh";
				}
				if (
					entry.preparedName !== undefined ||
					entry.preparedRename !== undefined
				)
					noteLeaf(entry.caseId, "case_name");
				if (
					entry.preparedOwner !== undefined ||
					entry.preparedLaterOwner !== undefined
				)
					noteLeaf(entry.caseId, "owner_id");
				if (entry.closes) {
					const { columns } = writesFor(entry.caseId);
					columns.add("status");
					columns.add("closed_on");
				}
				for (const write of entry.writes)
					noteLeaf(entry.caseId, write.property, write.deviceOpenedDate);
				if (entry.retypeFromGuard !== undefined) noteDeviceTime(entry.caseId);
				for (const link of entry.links) {
					const writes = writesFor(entry.caseId);
					// Core moves an updated index to the back of the case's list.
					writes.indices.delete(link.identifier);
					writes.indices.add(link.identifier);
					if (link.identifier === "parent")
						writes.columns.add("parent_case_id");
				}
			}
			for (const write of entry.viaWrites) {
				reachedWriteCaseIds.add(write.caseId);
				noteDeviceTime(write.caseId);
				noteLeaf(write.caseId, write.property, write.deviceOpenedDate);
			}
			for (const id of entry.emptyLinkedCaseIds ?? []) {
				reachedWriteCaseIds.add(id);
				noteDeviceTime(id);
			}
			operationRecords.push({
				operationUuid: entry.instance.envelope.operation.uuid,
				iteration: entry.instance.iteration,
				selection: entry.instance.selection,
				action: entry.instance.envelope.recordAction,
				caseId: entry.caseId,
				executed: entry.executed,
				...(entry.childlessBlock && { childlessBlock: true }),
			});
		}
		const affected = new Set([
			...reachedWriteCaseIds,
			...program.resolved
				.filter((entry) => entry.executed || entry.childlessBlock)
				.map((entry) => entry.caseId),
		]);
		const unmodified = program.resolved.flatMap((entry) =>
			!deviceTimes.has(entry.caseId) &&
			(entry.childlessBlock ||
				(entry.executed &&
					entry.instance.envelope.advancedLoadBlock !== "omitted"))
				? [entry.caseId]
				: [],
		);
		// Direct legacy callers have no sealed opening. Read their pre-submit
		// clock inside the same transaction before any HQ history stamp.
		if (!opening && unmodified.length > 0) {
			const rows = await trx
				.selectFrom("cases")
				.select(["case_id", "modified_on"])
				.where("app_id", "=", args.appId)
				.where("project_id", "=", host.projectId)
				.where("case_id", "in", unmodified)
				.execute();
			for (const row of rows)
				deviceUnchangedTimes.set(row.case_id, row.modified_on);
		}
		// A signed opening includes any previous unsynced owner. Legacy callers
		// read the pre-update owner for rows where HQ and the device can diverge.
		if (affected.size) {
			const rows = opening
				? opening.cases.rows
				: await trx
						.selectFrom("cases as c")
						.select([
							"c.case_id",
							"c.case_type",
							"c.owner_id",
							"c.modified_by",
							"c.properties",
						])
						.where("c.app_id", "=", args.appId)
						.where("c.project_id", "=", host.projectId)
						.where("c.case_id", "in", [...affected])
						.where((eb) =>
							eb.or([
								eb("c.owner_id", "is", null),
								eb("c.owner_id", "=", ""),
								sql<boolean>`jsonb_exists(c.properties, 'userid')`,
							]),
						)
						.execute();
			for (const row of rows) {
				if (!affected.has(row.case_id)) continue;
				if (Object.hasOwn(row.properties, "case-id"))
					deviceCaseIdLeaves.add(row.case_id);
				const prior = restoredCaseValue(row, "owner_id", row.owner_id);
				const userType = operations.program.caseTypeSchemas
					.get(row.case_type)
					?.properties?.find(
						(property) => property.name === "userid",
					)?.data_type;
				deviceOwners.set(row.case_id, {
					value:
						prior == null ? null : restoredCasePropertyText(prior, userType),
					...(Object.hasOwn(row.properties, "userid") && {
						storedUser: row.properties.userid,
					}),
				});
			}
		}
		const receivedIds = receivedSubmissionIdentities(
			program.resolved,
			opening?.cases.rows ?? [],
			opening?.submittedCaseIds ?? [],
		);
		const openedTypes = new Map(
			opening?.cases.rows.map((row) => [row.case_id, row.case_type]),
		);
		const previouslySubmitted = new Set(opening?.submittedCaseIds);
		const knownReceived = new Set(
			opening?.cases.rows.flatMap(({ case_id, deviceReceivedCaseId }) =>
				deviceReceivedCaseId !== undefined && previouslySubmitted.has(case_id)
					? [deviceReceivedCaseId]
					: [],
			),
		);
		const visibleReceivedRows = await loadTargetRows(
			trx,
			host,
			args.appId,
			{ unheldIds: [...receivedIds.values()], anyIds: [] },
			currentAccess,
			[...knownReceived],
		);
		// Normalize the identity without changing the exact-create authority:
		// a merge can reach only an unheld row this device has seen or submitted.
		const receivedRows = new Map(
			[...visibleReceivedRows].filter(([id, row]) => {
				const observedType = openedTypes.get(id);
				return (
					knownReceived.has(id) ||
					(observedType !== undefined &&
						(matchesRestoredType(row.caseType, observedType) ||
							row.caseType === receivedCaseDatetimeText(observedType)))
				);
			}),
		);
		const reorderedIds = await applyOperationEffects(
			trx,
			host,
			args.appId,
			program.resolved,
			args.ordinary,
			deviceExternalIds,
			deviceOwners,
			deviceCaseIdLeaves,
			devicePropertySpellings,
			receivedIds,
			receivedRows,
			opening?.cases.rows ?? [],
		);
		if (
			receivedIds.size > 0 ||
			reorderedIds.size > 0 ||
			program.resolved.some(hasReceivedLinkChange)
		) {
			const { submittedOn } = await trx
				.selectNoFrom(sql<Date>`now()`.as("submittedOn"))
				.executeTakeFirstOrThrow();
			receivedDevicePatch = projectReceivedCaseIdentities(
				args.appId,
				host.actingUserId,
				submittedOn,
				opening?.cases.rows ?? [],
				operations.program.caseTypeSchemas,
				program.resolved,
				receivedIds,
				deviceOwners,
				reorderedIds,
			);
		}
	}

	const ordinary = args.ordinary;
	return {
		primaryCaseIds:
			ordinary.kind === "followup" || ordinary.kind === "close"
				? ordinary.caseIds
				: registeredCaseId === undefined
					? []
					: [registeredCaseId],
		createdChildren: [],
		operations: operationRecords,
		deviceExternalIds,
		devicePropertySpellings,
		deviceOwners,
		deviceCaseIdLeaves,
		deviceTimes,
		deviceWrites,
		deviceUnchangedTimes,
		receivedDevicePatch,
	};
}

/** HQ applies the received IDs. Core continues to refer to the lexical IDs
 * in the form and its unsynced case database. Only a signed receipt can carry
 * a previously resolved pair into another form. */
function receivedSubmissionIdentities(
	resolved: readonly ResolvedInstance[],
	openedRows: readonly CaseRow[],
	submittedCaseIds: readonly string[],
): ReadonlyMap<string, string> {
	const submitted = new Set(submittedCaseIds);
	const ids = new Map<string, string>();
	for (const row of openedRows) {
		if (
			row.deviceReceivedCaseId !== undefined &&
			(row.deviceReceivedCaseId === row.case_id || submitted.has(row.case_id))
		) {
			ids.set(row.case_id, row.deviceReceivedCaseId);
		}
	}
	for (const entry of resolved) {
		if (!entry.executed || !entry.exactCreateId || entry.mergesExisting)
			continue;
		const received = receivedCaseDatetimeText(entry.caseId);
		if (received !== entry.caseId) ids.set(entry.caseId, received);
	}
	return ids;
}

function hasReceivedLinkIdentity(entry: ResolvedInstance): boolean {
	return entry.links.some((link) => link.receivedTargetCaseId !== undefined);
}

function hasReceivedLinkChange(entry: ResolvedInstance): boolean {
	return (
		hasReceivedLinkIdentity(entry) ||
		entry.links.some(
			(link) =>
				link.targetCaseId !== null &&
				receivedCaseDatetimeText(link.targetType) !== link.targetType,
		)
	);
}

function receiveOperationIdentities(
	entry: ResolvedInstance,
	identities: ReadonlyMap<string, string>,
	receivedRows: ReadonlyMap<string, SessionAnchor>,
): ResolvedInstance {
	const received = (id: string) => identities.get(id) ?? id;
	const caseId = received(entry.caseId);
	const stored = receivedRows.get(caseId);
	return {
		...entry,
		caseId,
		...(identities.has(entry.caseId) && {
			submittedCaseType: normalizeCaseScalarTextValue(
				entry.snapshotCaseType ?? entry.instance.envelope.operation.caseType,
			),
		}),
		mergesExisting:
			entry.mergesExisting ||
			(entry.exactCreateId === true && stored !== undefined),
		links: entry.links.map((link) => ({
			...link,
			targetCaseId:
				link.targetCaseId === null
					? null
					: (link.receivedTargetCaseId ?? received(link.targetCaseId)),
		})),
		viaWrites: entry.viaWrites.map((write) => ({
			...write,
			caseId: received(write.caseId),
		})),
		emptyLinkedCaseIds: entry.emptyLinkedCaseIds?.map(received),
	};
}

/** The device's separate rows when several lexical IDs share an HQ row. */
export interface ReceivedCaseDevicePatch {
	readonly rows: readonly CaseRow[];
	readonly unsynced: readonly string[];
	readonly unchanged: readonly string[];
	readonly indices: readonly {
		readonly caseId: string;
		readonly identifier: string;
		readonly edge: CaseIndexRow | null;
	}[];
}

function projectReceivedCaseIdentities(
	appId: string,
	worker: string,
	submittedOn: Date,
	opened: readonly CaseRow[],
	caseTypes: ReadonlyMap<string, CaseType>,
	resolved: readonly ResolvedInstance[],
	identities: ReadonlyMap<string, string>,
	deviceOwners: ReadonlyMap<string, DeviceOwner>,
	reorderedIds: ReadonlySet<string>,
): ReceivedCaseDevicePatch {
	const cases = new Map(opened.map((row) => [row.case_id, row]));
	const changed = new Set<string>();
	const usedIds = new Set(identities.values());
	const sawOnDevice = new Set(cases.keys());
	const projectsIndependently = (id: string) =>
		usedIds.has(id) || identities.has(id) || reorderedIds.has(id);
	const linkSources = new Set(
		resolved.flatMap((entry) =>
			entry.executed &&
			(projectsIndependently(entry.caseId) ||
				hasReceivedLinkChange(entry) ||
				entry.links.some(
					({ targetCaseId }) =>
						targetCaseId !== null && projectsIndependently(targetCaseId),
				))
				? [entry.caseId]
				: [],
		),
	);
	const indices = new Map<string, ReceivedCaseDevicePatch["indices"][number]>();
	const save = (row: CaseRow) => {
		cases.set(row.case_id, row);
		changed.add(row.case_id);
	};
	const withType = (row: CaseRow, caseType: string): CaseRow => {
		if (caseType === row.case_type) return row;
		const before = new Map(
			caseTypes
				.get(row.case_type)
				?.properties.map((property) => [property.name, property.data_type]),
		);
		const after = new Map(
			caseTypes
				.get(caseType)
				?.properties.map((property) => [property.name, property.data_type]),
		);
		const properties = { ...row.properties };
		for (const [key, value] of Object.entries(properties))
			if (typeof value === "number" && before.get(key) !== after.get(key))
				properties[key] = restoredCasePropertyText(value, before.get(key));
		return { ...row, case_type: caseType, properties };
	};
	const writeRow = (
		caseId: string,
		writes: readonly SubmittedCaseProperty[],
		attribution?: SubmittedCaseAttribution,
	) => {
		const row = cases.get(caseId);
		if (!row || !projectsIndependently(caseId)) return;
		const props = { ...row.properties };
		const tags = { ...row.legacy_time_tags };
		const savedProperties = { ...row.saved_case_properties };
		const next = {
			...row,
			deviceLocalOpenedOn: row.deviceLocalOpenedOn,
			deviceInvalidOpenedOn: row.deviceInvalidOpenedOn,
			location_id: row.location_id,
			properties: props,
			saved_case_properties: savedProperties,
			legacy_time_tags: tags,
			modified_on: attribution?.deviceAt
				? new Date(attribution.deviceAt)
				: submittedOn,
			deviceLocalModifiedOn: true as const,
		};
		for (const write of writes) {
			const value = write.deviceValue ?? write.value;
			if (isSavedCasePropertySharingMetadata(write.property)) {
				savedProperties[write.property] = storedText(value);
				continue;
			}
			delete tags[write.property];
			switch (write.property) {
				case CASE_OPENED_DAY_PROPERTY:
					next.opened_on = write.deviceOpenedDate
						? new Date(write.deviceOpenedDate)
						: null;
					next.deviceLocalOpenedOn = undefined;
					next.deviceInvalidOpenedOn =
						write.deviceOpenedDate === null ? true : undefined;
					break;
				case "external_id":
					next.external_id = storedText(value);
					break;
				case "location_id":
					next.location_id = storedText(value);
					break;
				case "case_name":
					next.case_name = normalizeCaseScalarTextValue(storedText(value));
					break;
				case "owner_id":
					next.owner_id = normalizeCaseScalarTextValue(storedText(value));
					break;
				default:
					props[write.property] = value;
			}
		}
		save(next);
	};
	for (const entry of resolved) {
		if (!entry.executed) continue;
		const { caseId } = entry;
		const operation = entry.instance.envelope.operation;
		if (operation.action === "create") sawOnDevice.add(caseId);
		if (projectsIndependently(caseId) && entry.deviceCaseAction) {
			const blockTime = entry.attribution?.deviceAt
				? new Date(entry.attribution.deviceAt)
				: submittedOn;
			const blockWorker = entry.attribution?.deviceWorker || worker;
			const received = identities.get(caseId) ?? caseId;
			const original = cases.get(caseId);
			const resultType =
				entry.deviceCaseType ??
				operation.retype ??
				(operation.action === "create"
					? operation.caseType
					: (original?.case_type ?? operation.caseType));
			const base: CaseRow = original ?? {
				app_id: appId,
				case_id: caseId,
				case_type: resultType,
				case_name: "",
				status: "open",
				opened_on: blockTime,
				modified_on: blockTime,
				closed_on: null,
				owner_id: worker,
				modified_by: blockWorker,
				parent_case_id: null,
				external_id: null,
				location_id: null,
				properties: {},
				deviceLocalOpenedOn: true,
			};
			const preparedName = entry.preparedRename ?? entry.preparedName;
			save({
				...withType(base, resultType),
				deviceReceivedCaseId: received,
				...(preparedName !== undefined && {
					case_name: normalizeCaseScalarTextValue(preparedName),
				}),
				...(entry.closes && {
					status: "closed",
					closed_on: blockTime,
					closed_by: blockWorker,
				}),
				modified_on: blockTime,
				deviceLocalModifiedOn: true,
			});
			writeRow(caseId, entry.writes, entry.attribution);
			if (entry.retypeFromGuard !== undefined) {
				const guards =
					entry.deviceGuardTypes ??
					[...(entry.earlierGuardTypes ?? []), entry.retypeFromGuard].map(
						(guard) => caseTypeOnDevice(operation, entry.deviceCaseType, guard),
					);
				for (const type of guards) {
					const previous = cases.get(caseId);
					if (previous) save(withType(previous, type));
				}
			}
		}
		for (const write of entry.viaWrites) writeRow(write.caseId, [write]);
		for (const id of entry.emptyLinkedCaseIds ?? []) {
			if (projectsIndependently(id)) writeRow(id, []);
		}
		for (const link of entry.links) {
			const target = link.targetCaseId;
			const key = JSON.stringify([caseId, link.identifier]);
			if (!linkSources.has(caseId)) continue;
			const edge: CaseIndexRow | null =
				target === null
					? null
					: {
							case_id: caseId,
							ancestor_id: target,
							identifier: link.identifier,
							target_case_type: link.targetType,
							relationship: link.relationship,
							depth: 1,
						};
			indices.delete(key);
			indices.set(key, { caseId, identifier: link.identifier, edge });
			if (link.identifier === "parent" && projectsIndependently(caseId)) {
				const row = cases.get(caseId);
				if (row) save({ ...row, parent_case_id: target });
			}
		}
	}
	const rows = [...changed].flatMap((id) => {
		const row = cases.get(id);
		if (!row) return [];
		const owner = deviceOwners.get(id);
		const props = row.properties;
		return [
			{
				...row,
				...(owner !== undefined && {
					owner_id: owner.value,
					...(!owner.value && { modified_by: null }),
					...((owner.value === "" ||
						owner.storedUser !== undefined ||
						Object.hasOwn(props, "userid")) && {
						properties: {
							...props,
							userid: owner.storedUser ?? owner.value ?? "",
						},
					}),
				}),
				...(row.external_id === "" && { deviceEmptyExternalId: true as const }),
				...(row.location_id === "" && { deviceEmptyLocationId: true as const }),
			},
		];
	});
	const unchanged = opened.filter(
		({ case_id }) => usedIds.has(case_id) && !changed.has(case_id),
	);
	return {
		rows: [
			...rows,
			...unchanged.map((row) => ({
				...row,
				deviceReceivedCaseId: identities.get(row.case_id) ?? row.case_id,
			})),
		],
		indices: [...indices.values()],
		unsynced: [...usedIds].filter((id) => !sawOnDevice.has(id)),
		unchanged: unchanged.map(({ case_id }) => case_id),
	};
}

/** A typed attachment address can use only a file reserved by this transaction. */
function submittedCaptureLink(
	args: ApplySubmissionArgs,
	instance: PhysicalInstance,
	link: SubmittedCaptureLinkWrite,
): DomainExpression {
	const raw = instance.formFields.get(link.answer);
	const prefix = previewAttachmentUrlPrefix(args.appId);
	let value = "";
	if (raw !== "" && raw !== undefined) {
		const address =
			typeof raw === "string" && !link.direct ? URL.parse(raw) : null;
		const path = previewAttachmentPath(args.appId);
		// The browser may open Preview through a configured development origin.
		// Only its file name is accepted here. The transaction below must own
		// that attachment, and the saved URL always uses the server's origin.
		const name =
			typeof raw !== "string"
				? undefined
				: link.direct
					? raw
					: address?.pathname.startsWith(path) &&
							!address.search &&
							!address.hash
						? address.pathname.slice(path.length)
						: undefined;
		const capture = args.captureIntent?.attachments.find(
			(attachment) =>
				attachment.fieldUuid === link.capture &&
				attachment.attachmentName === name,
		);

		const positions =
			capture === undefined
				? []
				: Array.from(capture.instancePath.matchAll(/\[(\d+)\]/g), ([, index]) =>
						Number(index),
					);
		if (
			name === undefined ||
			capture === undefined ||
			positions.length !== link.repeats.length ||
			link.repeats.some((id, i) => {
				const position = instance.repeatPositions?.get(id);
				return position !== undefined && positions[i] !== position;
			})
		)
			throw new CaptureSubmissionRejectedError(
				"The submitted attachment does not match this form answer. You can attach it again.",
			);
		value = prefix + name;
	}
	return { kind: "term", term: { kind: "literal", value } };
}

function operationWriteAnswerIsAbsent(
	producer: PhysicalInstance,
	write: CaseOperationWrite,
	hasOpening: boolean,
): boolean {
	const { operation, own } = producer.envelope;
	const update =
		(own && operation.action !== "create") ||
		operation.target.kind === "worker-record";
	if (
		!producer.absentFields ||
		!(
			write.requiresPresentAnswer ||
			write.fromLinkedRecord ||
			(write.untypedAnswer && update) ||
			(write.via && hasOpening && update) ||
			(operation.target.kind === "worker-record" &&
				operation.forEach !== undefined)
		)
	)
		return false;
	const source =
		write.requiresPresentAnswer && write.value.kind === "date-coerce"
			? write.value.value
			: write.value;
	const answer = caseWriteValueField(source);
	return answer?.link === false && producer.absentFields.has(answer.field);
}

/** The generated update and the write itself share HQ's count(answer) > 0
 * check. A present blank still reaches the separate edit-mode comparison. */
function operationFacetAnswerIsAbsent(
	producer: PhysicalInstance,
	facet: "owner" | "rename",
): boolean {
	if (!producer.absentFields) return false;
	const { operation, nativeUpdateAnswerLeaves } = producer.envelope;
	const placement = operation.placement;
	const requiresAnswer =
		writesFromBasicUserProperties(producer.envelope) ||
		(facet === "owner" && producer.envelope.ownerInUpdate) ||
		nativeUpdateAnswerLeaves ||
		(placement?.kind === "save-to-case" &&
			(facet === "owner"
				? placement.nativeOwnerUpdate?.requiresPresentAnswer
				: placement.renameRequiresPresentAnswer));
	if (!requiresAnswer) return false;
	const answer = caseWriteValueField(operation[facet]);
	return answer?.link === false && producer.absentFields.has(answer.field);
}

interface GeneratedCaseLeaf {
	readonly guards: readonly EvalRequest[];
	readonly value: EvalRequest;
	readonly trimmed: boolean;
	readonly sharedProperty?: string;
	readonly sharedCondition?: EvalRequest;
	readonly changed?: {
		readonly property: string;
		readonly via?: CaseWriteVia;
		readonly target: string | EvalRequest;
		readonly sourceAnswer?: Uuid;
		readonly untypedAnswer?: true;
	};
}

/** Collect the generated case leaves a submission reads and execute the
 * independent guards and calculations in batches against its signed restore.
 * A consumer and producer correlate on the axes they share. A root or sibling
 * consumer can therefore read the one row of a singleton repeat. */
function generatedFormNodeBindings(
	instances: readonly PhysicalInstance[],
	restored: SubmissionBindings["openingRows"],
	evaluate: (
		requests: readonly EvalRequest[],
		nodes: ReadonlyMap<EvalRequest, NonNullable<TermBindings["formNodes"]>>,
	) => Promise<unknown[]>,
	args: ApplySubmissionArgs,
	program: CaseOperationProgram,
	actor: string,
	allocations: ReadonlyMap<number, CreateAllocation>,
	viewerZone: () => string,
): NonNullable<SubmissionBindings["formNodes"]> {
	const coordinates = (instance: PhysicalInstance): FormReadCoordinates => ({
		repeatPositions:
			instance.repeatPositions ??
			(instance.scopeRepeat === undefined
				? undefined
				: new Map([[instance.scopeRepeat, instance.iteration]])),
		selectedCase: instance.perSelectedCase ? instance.selection : undefined,
	});
	const byOperation = new Map<Uuid, number[]>();
	for (const [index, instance] of instances.entries()) {
		const id = instance.envelope.operation.uuid;
		const existing = byOperation.get(id);
		if (existing === undefined) byOperation.set(id, [index]);
		else existing.push(index);
	}
	const scopeRows = new Map(
		program.scopes.map(({ repeat, iterations }) => [repeat, iterations]),
	);
	const scoped = new Map<string, ReadonlyMap<string, readonly number[]>>();
	const correlated = (
		term: FormNodeTerm & { node: FormCaseEffectRef },
		consumer: FormReadCoordinates,
	) => {
		const { operation, facet, via } = term.node;
		// The physical path can name a different change from the one that
		// supplies its final answer, even when that answer is irrelevant.
		const sources = program.advancedUpdateSources?.get(operation);
		const id =
			facet.role === "property" && sources
				? (sources.get(loadUpdateKey(facet.name, via)) ?? operation)
				: operation;
		const indices = byOperation.get(id);
		if (indices === undefined) return [];
		const first = coordinates(instances[indices[0]]);
		const blocked = new Set(term.filters?.map(({ step }) => formNodeKey(step)));
		const axes = [...(first.repeatPositions?.keys() ?? [])].filter(
			(repeat) =>
				consumer.repeatPositions?.has(repeat) &&
				!blocked.has(formNodeKey({ kind: "field", uuid: repeat })),
		);
		const selection = program.formNodeGraph?.selectedCaseRow?.(term.node);
		const selected =
			first.selectedCase !== undefined &&
			consumer.selectedCase !== undefined &&
			(selection === undefined || !blocked.has(formNodeKey(selection)));
		const shape = JSON.stringify([id, axes, selected]);
		const scopeOf = (row: FormReadCoordinates) =>
			JSON.stringify([
				axes.map((repeat) => row.repeatPositions?.get(repeat)),
				selected ? row.selectedCase : null,
			]);
		let index = scoped.get(shape);
		if (index === undefined) {
			const grouped = new Map<string, number[]>();
			for (const candidate of indices) {
				const key = scopeOf(coordinates(instances[candidate]));
				const previous = grouped.get(key);
				if (previous === undefined) grouped.set(key, [candidate]);
				else previous.push(candidate);
			}
			scoped.set(shape, grouped);
			index = grouped;
		}
		return index.get(scopeOf(consumer)) ?? [];
	};
	const opening = program.openingReads?.cases;
	const worker = opening?.rows.find(
		({ case_type, properties }) =>
			case_type === USERCASE_CASE_TYPE && properties.hq_user_id === actor,
	);
	const targetAt = (
		instance: number,
		target = instances[instance].envelope.operation.target,
	) => {
		const producer = instances[instance];
		switch (target.kind) {
			case "new":
				return allocations.get(instance)?.caseId;
			case "op": {
				const ids = operationBindingsFor(
					instances,
					allocations,
					instance,
					true,
				);
				return ids.calculatedOperationIds.has(target.opUuid)
					? { kind: "id-of" as const, opUuid: target.opUuid }
					: ids.operationIds.get(target.opUuid);
			}
			case "worker-record":
				return worker?.case_id;
			case "session":
				return producer.sessionCaseId;
			case "expression":
				return target.expr;
		}
	};
	const done = new Map<string, string | GeneratedScalar | null>();
	return async (requests) => {
		const pending = new Map<string, GeneratedCaseLeaf>();
		const conditional = new Map<
			string,
			{ request: EvalRequest; value: string | GeneratedScalar }
		>();
		type Read = { keys: readonly string[] | undefined };
		type Candidate = {
			readonly key: string;
			readonly instance: number;
			readonly frame: FormBracketCandidate;
		};
		interface FilterPass {
			readonly groups: ReadonlyMap<string, readonly Candidate[]>;
			readonly predicate: DomainExpression;
			readonly included: (candidate: Candidate) => boolean;
			readonly terminal?: (candidate: Candidate) => string;
			readonly settled: Set<string>;
		}
		interface FilteredRead {
			readonly read: Read;
			readonly request: EvalRequest;
			readonly passes: readonly FilterPass[];
			readonly leaves: () => readonly string[];
			next: number;
			checks?: readonly { candidate: Candidate; request: EvalRequest }[];
		}
		const dependencies = new Map<EvalRequest, ReadonlyMap<string, Read>>();
		const filters: FilteredRead[] = [];
		const leafKey = (node: FormCaseEffectRef, instance: number) => {
			const key = `${instance}:${formNodeKey(node)}`;
			if (done.has(key) || pending.has(key) || conditional.has(key)) return key;
			const task = generatedCaseLeaf(
				node,
				instance,
				instances[instance],
				args,
				(target) => targetAt(instance, target),
			);
			if (task === undefined) done.set(key, null);
			else {
				pending.set(key, task);
				for (const guard of task.guards) collect(guard);
				collect(task.value);
				if (task.changed && typeof task.changed.target !== "string")
					collect(task.changed.target);
			}
			return key;
		};

		function filtered(
			request: EvalRequest,
			read: Read,
			term: FormNodeTerm & { node: FormCaseEffectRef },
			consumer: FormReadCoordinates,
			indices: readonly number[],
		) {
			const path = program.formNodeGraph?.path(term.node);
			if (!path)
				throw new Error("The case calculation's form path is missing.");
			const selected = program.formNodeGraph?.selectedCaseRow?.(term.node);
			const selectedKey = selected && formNodeKey(selected);
			const keys = path.map(formNodeKey);
			const steps = path.map((step, offset) => ({
				repeat:
					step.kind === "field" &&
					step.role === undefined &&
					scopeRows.has(step.uuid)
						? step.uuid
						: undefined,
				selected: selectedKey === keys[offset],
			}));
			const pathKey = (row: FormReadCoordinates, end: number) =>
				JSON.stringify(
					steps
						.slice(0, end + 1)
						.flatMap(({ repeat, selected }) =>
							repeat !== undefined
								? [row.repeatPositions?.get(repeat)]
								: selected
									? [row.selectedCase]
									: [],
						),
				);
			const passes: FilterPass[] = [];
			const kept: { offset: number; matches: Set<string> }[] = [];
			for (const { step, where } of term.filters ?? []) {
				const offset = keys.indexOf(formNodeKey(step));
				if (offset < 0)
					throw new Error(
						"The case calculation's path filter is missing its step.",
					);
				const { repeat } = steps[offset];
				const prior = [...kept];
				const groups = new Map<string, Candidate[]>();
				const seen = new Set<string>();
				const add = (frame: FormBracketCandidate, instance: number) => {
					const key = pathKey(frame, offset);
					if (seen.has(key)) return;
					seen.add(key);
					const parent = pathKey(frame, offset - 1);
					const row = { key, instance, frame };
					const siblings = groups.get(parent);
					if (siblings === undefined) groups.set(parent, [row]);
					else siblings.push(row);
				};
				if (repeat !== undefined) {
					// A parent still takes a position when it has no descendant row.
					const priorAxes = steps
						.slice(0, offset)
						.flatMap((step) => step.repeat ?? []);
					for (const [index, row] of (scopeRows.get(repeat) ?? []).entries()) {
						const repeatPositions =
							row.repeatPositions ?? new Map([[repeat, index]]);
						if (
							priorAxes.some(
								(axis) =>
									consumer.repeatPositions?.has(axis) &&
									!prior.some(({ offset }) => steps[offset].repeat === axis) &&
									repeatPositions.get(axis) !==
										consumer.repeatPositions.get(axis),
							)
						)
							continue;
						add({ answers: row, repeatPositions }, request.instance);
					}
				} else {
					for (const instance of indices) {
						const producer = instances[instance];
						add({ ...coordinates(producer), answers: producer }, instance);
					}
				}
				const terminal = offset === path.length - 1;
				let last: Set<string> | undefined;
				for (const predicate of where) {
					const previous = last;
					const matches = new Set<string>();
					passes.push({
						groups,
						predicate,
						settled: matches,
						included: (candidate) =>
							(previous === undefined || previous.has(candidate.key)) &&
							prior.every(({ offset, matches }) =>
								matches.has(pathKey(candidate.frame, offset)),
							),
						...(terminal && {
							terminal: (candidate) => leafKey(term.node, candidate.instance),
						}),
					});
					last = matches;
				}
				if (last !== undefined) kept.push({ offset, matches: last });
			}
			filters.push({
				read,
				request,
				passes,
				next: 0,
				leaves: () =>
					indices.flatMap((index) => {
						const row = coordinates(instances[index]);
						return kept.every(({ offset, matches }) =>
							matches.has(pathKey(row, offset)),
						)
							? [leafKey(term.node, index)]
							: [];
					}),
			});
		}
		function collect(request: EvalRequest) {
			if (dependencies.has(request)) return;
			const expression = request.expression ?? request.predicate;
			if (expression === undefined) return;
			const bindings = new Map<string, Read>();
			dependencies.set(request, bindings);
			const visit = (node: DomainExpression | Term) => {
				if (
					node.kind === "form-node" &&
					node.node.kind === "form-case-effect"
				) {
					const term = { ...node, node: node.node };
					const ref = formNodeReadKey(term);
					if (bindings.has(ref)) return;
					const read: Read = { keys: undefined };
					bindings.set(ref, read);
					const consumer =
						request.bracket && term.spelling !== "current"
							? request.bracket.candidate
							: coordinates(
									instances[request.bracket?.origin ?? request.instance],
								);
					const indices = correlated(term, consumer);
					if (!term.filters?.length || !indices.length)
						read.keys = indices.map((instance) => leafKey(term.node, instance));
					else filtered(request, read, term, consumer, indices);
				}
				for (const child of expressionChildren(node))
					if (
						child.kind !== "relation" &&
						child.role.kind !== "form-step-filter"
					)
						visit(child.value);
			};
			visit(expression);
		}
		for (const request of requests) collect(request);
		const resolved = (batch: readonly EvalRequest[]) =>
			new Map(
				batch.flatMap((request) => {
					const reads = dependencies.get(request);
					if (!reads?.size) return [];
					return [
						[
							request,
							new Map(
								[...reads].map(([ref, read]) => [
									ref,
									(read.keys ?? []).flatMap((key) => done.get(key) ?? []),
								]),
							),
						] as const,
					];
				}),
			);
		const ready = (request: EvalRequest) =>
			[...(dependencies.get(request)?.values() ?? [])].every(({ keys }) =>
				keys?.every((key) => done.has(key)),
			);
		while (
			pending.size > 0 ||
			conditional.size > 0 ||
			filters.some(({ read }) => read.keys === undefined)
		) {
			let advanced = false;
			const bracketBatch: { candidate: Candidate; request: EvalRequest }[] = [];
			const readyFilters: FilteredRead[] = [];
			for (const filter of filters) {
				if (filter.read.keys !== undefined) continue;
				const pass = filter.passes[filter.next];
				if (pass === undefined) {
					filter.read.keys = filter.leaves();
					advanced = true;
					continue;
				}
				if (filter.checks === undefined) {
					const siblingsByParent = [...pass.groups.values()].map((siblings) =>
						siblings.filter(pass.included),
					);
					const terminal = pass.terminal;
					let present = siblingsByParent;
					if (terminal !== undefined) {
						// Leaf positions apply to the leaves Core actually exposes.
						const leaves = siblingsByParent.map((siblings) =>
							siblings.map((candidate) => ({
								candidate,
								key: terminal(candidate),
							})),
						);
						if (
							leaves.some((siblings) =>
								siblings.some(({ key }) => !done.has(key)),
							)
						)
							continue;
						present = leaves.map((siblings) =>
							siblings.flatMap(({ candidate, key }) =>
								done.get(key) === null ? [] : [candidate],
							),
						);
					}
					filter.checks = present.flatMap((siblings) =>
						siblings.map((candidate, index) => ({
							candidate,
							request: {
								operationUuid: filter.request.operationUuid,
								operationId: filter.request.operationId,
								slot: "generated-case-path-filter",
								instance: candidate.instance,
								expression: pass.predicate,
								bracket: {
									position: index + 1,
									candidate: candidate.frame,
									origin:
										filter.request.bracket?.origin ?? filter.request.instance,
								},
							},
						})),
					);
					for (const { request } of filter.checks) collect(request);
				}
				if (!filter.checks.every(({ request }) => ready(request))) continue;
				readyFilters.push(filter);
				bracketBatch.push(...filter.checks);
			}
			const bracketRequests = bracketBatch.map(({ request }) => request);
			const bracketValues = await evaluate(
				bracketRequests,
				resolved(bracketRequests),
			);
			let checked = 0;
			for (const filter of readyFilters) {
				const pass = filter.passes[filter.next++];
				for (const { candidate } of filter.checks ?? [])
					if (bracketValues[checked++] === true)
						pass.settled.add(candidate.key);
				filter.checks = undefined;
				advanced = true;
			}
			const checks = [...conditional].filter(([, { request }]) =>
				ready(request),
			);
			if (checks.length > 0) {
				const requests = checks.map(([, check]) => check.request);
				const holds = await evaluate(requests, resolved(requests));
				for (const [i, [key, { value }]] of checks.entries()) {
					done.set(key, holds[i] === true ? value : null);
					conditional.delete(key);
				}
				advanced = true;
			}
			const tasks = [...pending].filter(
				([, task]) =>
					task.guards.every(ready) &&
					ready(task.value) &&
					(!task.changed ||
						typeof task.changed.target === "string" ||
						ready(task.changed.target)),
			);
			if (tasks.length === 0) {
				if (advanced) continue;
				throw new Error("Case calculations cannot read each other in a cycle.");
			}
			const guards = tasks.flatMap(([, task]) => task.guards);
			const results = await evaluate(guards, resolved(guards));
			let index = 0;
			const visible = tasks.filter(([key, task]) => {
				const relevant = task.guards
					.map(() => results[index++])
					.every((result) => result === true);
				if (!relevant) done.set(key, null);
				return relevant;
			});
			const values = visible.flatMap(([, task]) => [
				task.value,
				...(task.changed && typeof task.changed.target !== "string"
					? [task.changed.target]
					: []),
			]);
			const valuesRead = await evaluate(values, resolved(values));
			let valueIndex = 0;
			for (const [key, task] of visible) {
				const raw = valuesRead[valueIndex++];
				const text = calculatedCaseLeafText(raw);
				const indexed =
					task.value.lookupType !== undefined && !restored ? "" : text;
				const value = task.trimmed
					? normalizeCaseScalarTextValue(indexed)
					: indexed;
				const target =
					task.changed &&
					(typeof task.changed.target === "string"
						? task.changed.target
						: evaluatedText(valuesRead[valueIndex++]));
				if (
					task.sharedProperty !== undefined &&
					!sharedSourcePresent(
						instances[task.value.instance].envelope,
						task.sharedProperty,
						task.value,
						raw,
					)
				) {
					done.set(key, null);
					continue;
				}
				if (task.changed && target !== undefined) {
					const { via } = task.changed;
					const reached =
						via === undefined
							? target
							: openedAncestorId(opening?.indices ?? [], target, via);
					const current =
						reached === undefined ? undefined : restored?.get(reached);
					if (
						caseUpdateIsUnchanged(
							current,
							task.changed,
							task.trimmed,
							instances[task.value.instance],
							program,
							viewerZone(),
							raw,
							value,
						)
					) {
						done.set(key, null);
						continue;
					}
				}
				// A typed link takes the ID from the matched case. Its text
				// can have the same digits as the number used to look it up.
				// Only a direct calculation keeps the original answer class.
				const direct = !task.trimmed && task.value.lookupType === undefined;
				const submitted = direct
					? (calculatedScalarBinding(
							raw,
							value,
							task.value.numberCalculation !== undefined,
						) ?? value)
					: value;
				// Relevance is presence AND condition. Even a path filter
				// inside the condition must wait until the source is present.
				if (task.sharedCondition) {
					conditional.set(key, {
						request: task.sharedCondition,
						value: submitted,
					});
					collect(task.sharedCondition);
				} else done.set(key, submitted);
			}
			for (const [key] of tasks) pending.delete(key);
		}
		return resolved(requests);
	};
}

function isGeneratedScalar(value: unknown): value is GeneratedScalar {
	return (
		value !== null &&
		typeof value === "object" &&
		"submitted" in value &&
		typeof value.submitted === "string" &&
		"xpathString" in value &&
		typeof value.xpathString === "string"
	);
}

/** A later bind reads the very same untyped update the form submits. A
 * timestamp held as a Date becomes the viewer's day, while the identical
 * spelling held as a String stays intact. */
function savedUpdateReader(
	program: CaseOperationProgram | undefined,
	instance: PhysicalInstance,
	write: CaseOperationWrite | undefined,
): EvalRequest["submittedUpdateAnswer"] {
	if (!program || !write) return;
	const metadata = isSavedCaseMetadataWrite(write);
	if (!metadata && !write.untypedAnswer) {
		if (write.property !== CASE_OPENED_DAY_PROPERTY) return;
		// A calendar calculation such as today() in a datetime bind
		// holds local midnight. The bare update reads its day. A
		// calculated string keeps its spelling, even on that bind.
		return (field) => {
			const held =
				instance.calculatedClasses?.get(field) ??
				program.formFieldHeld?.get(field);
			if (held !== "date" || program.formFieldTypes?.get(field) !== "date")
				return;
			const answer = instance.formFields.get(field);
			if (typeof answer === "string")
				return dayText(answer, resolveViewerTimeZone(program.viewerTimeZone));
		};
	}
	return (field) => {
		const answer = instance.formFields.get(field);
		if (typeof answer !== "string") return;
		const replayed = program.formFieldCalculations?.has(field)
			? instance.untypedAnswerClasses?.get(field)
			: undefined;
		// Only metadata may use an ordinary question's declared class.
		// A marked property needs the actual calculated answer below.
		if (!metadata && replayed === undefined) return;
		if ((replayed ?? program.formFieldHeld?.get(field)) === "date")
			return dayText(answer, resolveViewerTimeZone(program.viewerTimeZone));
		if (replayed !== undefined) return answer;
	};
}

function generatedCaseLeaf(
	node: FormCaseEffectRef,
	instance: number,
	producer: PhysicalInstance,
	args: ApplySubmissionArgs,
	targetAtOpening: (
		target?: CaseTarget,
	) => string | DomainExpression | undefined,
): GeneratedCaseLeaf | undefined {
	if (producer.absent) return;
	const { operation, guardConditions, ownerInUpdate } = producer.envelope;
	const physicalPlacement =
		producer.envelope.physicalPlacement ?? operation.placement;
	const placement =
		operation.placement?.kind === "save-to-case"
			? operation.placement
			: undefined;
	const facet = node.facet;
	const textValue = (value: string) => term(literal(value));
	const update = facet.role === "property" && node.via === undefined;
	const writeIndex =
		facet.role === "property"
			? operation.writes?.findIndex(
					({ property, via }) =>
						property === facet.name &&
						via?.map(({ identifier }) => identifier).join("\0") ===
							node.via?.join("\0"),
				)
			: undefined;
	const write =
		writeIndex === undefined ? undefined : operation.writes?.[writeIndex];
	const capture =
		writeIndex === undefined
			? undefined
			: producer.envelope.captureLinkWrites?.get(writeIndex);
	if (
		(capture?.omitIfHidden && producer.absentFields?.has(capture.answer)) ||
		(write &&
			operationWriteAnswerIsAbsent(
				producer,
				write,
				args.operations?.openingReads !== undefined,
			))
	)
		return;
	const create = operation.action === "create";
	let expression =
		capture === undefined
			? write?.value
			: submittedCaptureLink(args, producer, capture);
	let condition = write?.condition;
	let trimmed =
		write !== undefined && usesTrimmedUpdate(producer.envelope, write);
	let changedProperty = write?.onlyIfChanged ? write.property : undefined;
	let lookupType: string | undefined;
	if (facet.role === "case-name") {
		expression = operation.name;
		trimmed = guardedFacet(producer.envelope, "name");
	} else if (facet.role === "case-type") {
		expression =
			operation.typeExpression ??
			(operation.typeChoice === undefined
				? textValue(operation.caseType)
				: ifExpr(
						operation.typeChoice.condition,
						textValue(operation.caseType),
						textValue(operation.typeChoice.otherwise),
					));
	} else if (facet.role === "worker-id") {
		expression =
			operation.modifiedBy ??
			(placement?.blankModifier ? textValue("") : { kind: "acting-user" });
	} else if (facet.role === "modified-at") {
		expression = operation.modifiedAt ?? {
			kind: "now",
			clock: "form-completion",
		};
	} else if (facet.role === "owner-id") {
		const relationship =
			physicalPlacement?.kind === "advanced"
				? operation.links?.findLast((link) => link.relationshipQuestion)
						?.relationshipQuestion
				: undefined;
		const managedUnowned =
			ownerInUpdate ||
			(physicalPlacement?.kind === "advanced" &&
				operation.links?.length &&
				operation.links.every((link) => link.relationship === "extension"));
		const groupDefaults = args.operations?.groupDefaults;
		const groupOwner = groupDefaults?.operations.includes(operation.uuid)
			? groupDefaults.owner
			: undefined;
		expression = relationship
			? evaluatedText(producer.formFields.get(relationship)) === "extension"
				? textValue(UNOWNED_OWNER_ID)
				: { kind: "acting-user" }
			: managedUnowned
				? { kind: "term", term: { kind: "literal", value: UNOWNED_OWNER_ID } }
				: (operation.owner ??
					(groupOwner === undefined
						? { kind: "acting-user" }
						: { kind: "term", term: { kind: "literal", value: groupOwner } }));
		condition =
			physicalPlacement?.kind === "save-to-case"
				? operation.ownerCondition
				: undefined;
		trimmed = guardedFacet(producer.envelope, "owner");
	} else if (
		facet.role === "link" ||
		facet.role === "link-type" ||
		facet.role === "link-relationship"
	) {
		const linkIndex = operation.links?.findIndex(
			({ identifier }) => identifier === facet.name,
		);
		const link =
			linkIndex === undefined ? undefined : operation.links?.[linkIndex];
		if (link === undefined || linkIndex === undefined) return;
		if (facet.role === "link-type") expression = textValue(link.targetType);
		else if (facet.role === "link-relationship")
			expression =
				link.relationshipQuestion === undefined
					? textValue(link.relationship)
					: term(formField(link.relationshipQuestion));
		else {
			const entryId = producer.envelope.nativeEntryLinkIds?.get(linkIndex);
			const selected =
				entryId ?? (link.target === null ? "" : targetAtOpening(link.target));
			expression =
				typeof selected === "object" ? selected : textValue(selected ?? "");
			lookupType = linkLookupType(producer.envelope, linkIndex);
		}
	} else if (
		update &&
		facet.name === "case_name" &&
		operation.rename !== undefined
	) {
		if (operationFacetAnswerIsAbsent(producer, "rename")) return;
		expression = operation.rename;
		condition = operation.renameCondition;
		trimmed = guardedFacet(producer.envelope, "rename");
		if (operation.renameOnlyIfChanged) changedProperty = "case_name";
	} else if (update && facet.name === "case_type") {
		// A later calculation can read the physical type leaf before the
		// transaction applies the update. A shared entry keeps the value
		// printed by the original form, even when its chosen case differs.
		const type = operation.retype ?? producer.envelope.implicitType;
		expression =
			operation.retypeExpression ??
			(type === undefined ? expression : textValue(type));
		condition = operation.retypeCondition ?? condition;
	} else if (update && facet.name === "owner_id") {
		const laterOwner = create && !ownerInUpdate;
		if (!laterOwner && operationFacetAnswerIsAbsent(producer, "owner")) return;
		// Advanced opens with only extension links name the worker in a
		// generated owner update even without an authored assignment.
		expression =
			(laterOwner ? operation.ownerAfterCreate?.value : operation.owner) ??
			expression ??
			(ownerInUpdate ? { kind: "acting-user" } : undefined);
		condition =
			(laterOwner
				? operation.ownerAfterCreate?.condition
				: operation.ownerCondition) ?? condition;
		trimmed = guardedFacet(
			producer.envelope,
			laterOwner ? "laterOwner" : "owner",
		);
		if (!laterOwner && operation.ownerOnlyIfChanged)
			changedProperty = "owner_id";
	}
	if (expression === undefined) return;
	const request = {
		instance,
		operationUuid: operation.uuid,
		operationId: operation.id,
		slot: `generated-${facet.role}`,
	};
	const target = changedProperty === undefined ? undefined : targetAtOpening();
	const source = caseWriteValueField(expression);
	const shared = update && producer.envelope.blankSavesNothing;
	return {
		...(shared && { sharedProperty: facet.name }),
		...(shared &&
			condition && { sharedCondition: { ...request, predicate: condition } }),
		...(changedProperty !== undefined && {
			changed: {
				property: changedProperty,
				untypedAnswer: write?.untypedAnswer,
				via: write?.via,
				target:
					typeof target === "object"
						? {
								...request,
								expression: target,
								lookupType: targetLookupType(producer.envelope),
							}
						: (target ?? ""),
				...(source?.link === false && { sourceAnswer: source.field }),
			},
		}),
		guards: [
			...guardConditions,
			operation.condition,
			shared ? undefined : condition,
		].flatMap((predicate) =>
			predicate === undefined ? [] : [{ ...request, predicate }],
		),
		value: {
			...request,
			expression,
			writeValue: write !== undefined && expression === write.value,
			generatedReading: trimmed ? "xpathString" : "binding",
			lookupType,
			numberCalculation:
				write && expression === write.value
					? propertyNumberCalculation(args.operations, producer.envelope, write)
					: undefined,
			submittedUpdateAnswer: savedUpdateReader(
				args.operations,
				producer,
				write,
			),
			...(facet.role === "modified-at"
				? { dateTimeBinding: "modified-at" as const }
				: {
						savedAsText: true as const,
						keepsCaseLeaf: true,
						dateTimeBinding: propertyDateTimeBinding(
							args.operations,
							producer.envelope,
							writeIndex,
						),
					}),
		},
		trimmed,
	};
}

/** HQ tests Save only if changed against the source question, before
 * wrapData can round a Decimal in the update. A trimmed sibling is itself
 * the source, so its comparison uses text even for a numeric answer. */
function caseUpdateIsUnchanged(
	row: StoredCaseValues | undefined,
	{
		property,
		sourceAnswer,
		untypedAnswer,
	}: {
		property: string;
		sourceAnswer?: Uuid;
		untypedAnswer?: true;
	},
	trimmed: boolean,
	instance: PhysicalInstance,
	program: CaseOperationProgram,
	zone: string,
	raw: unknown,
	value: string,
): boolean {
	const beforeValue = row && caseWriteComparisonValue(row, property, zone);
	// The update names the child owner_id, not the @owner_id attribute.
	// An absent child unpacks to the empty string in Core.
	const stored = storedText(
		row &&
			(property === "owner_id"
				? beforeValue
				: restoredCaseValue(row, property, beforeValue)),
	);
	const before =
		property === "case_name" ? normalizeCaseScalarTextValue(stored) : stored;
	if (trimmed) return before === value;
	if (value === "") return before === "";
	// A class supplied for a marked update cannot change the type of
	// another write. Ordinary calculations use the verified replay.
	const kind =
		sourceAnswer === undefined
			? undefined
			: (instance.calculatedClasses?.get(sourceAnswer) ??
				(untypedAnswer
					? instance.untypedAnswerClasses?.get(sourceAnswer)
					: undefined) ??
				program.formFieldHeld?.get(sourceAnswer));
	const dataType =
		sourceAnswer === undefined
			? undefined
			: program.formFieldTypes?.get(sourceAnswer);
	const number = typeof raw === "number" ? raw : Number(value);
	const typed =
		kind === "boolean"
			? raw === true || value === "1"
			: kind === "number" ||
					(kind === undefined &&
						!isScalarColumnWrite(property) &&
						(dataType === "int" || dataType === "decimal"))
				? number
				: raw;
	return typeof typed === "number" || typeof typed === "boolean"
		? evaluateInDeviceZone(zone, () =>
				compareEqual(before, typed, program.dayNumberEpoch ?? "utc"),
			)
		: before === value;
}

/** Phases 1–4: expand, allocate, evaluate, resolve, and prove the
 * program — everything before the first effect. */
async function resolveOperationProgram(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	args: ApplySubmissionArgs,
	program: CaseOperationProgram,
	plannedInstances: Iterable<PhysicalInstance>,
	sessions: ReadonlyMap<string, SessionAnchor>,
): Promise<{
	readonly resolved: ResolvedInstance[];
	/** The id a registration's own arm creates its case with, whether or not
	 * its open condition held: the id the entry's session names for it. */
	readonly registeredCaseId?: string;
}> {
	const appId = args.appId;
	/* The worker's zone, read once where a saved value depends on it: an id
	 * Preview cannot read refuses the submission
	 * (`ViewerTimeZoneUnreadableError`) rather than saving its days in UTC. */
	let resolvedZone: string | undefined;
	const viewerZone = () =>
		(resolvedZone ??= resolveViewerTimeZone(program.viewerTimeZone));
	const revisions = program.groupDefaults?.revisions;
	if (revisions) {
		// A zero revision can mean no prior writer. Materialize both clock rows
		// before locking so the first concurrent membership or place edit also waits.
		await sql`INSERT INTO lookup_project_state(project_id) VALUES (${host.projectId}) ON CONFLICT DO NOTHING`.execute(
			trx,
		);
		await sql`INSERT INTO app_organization_state(app_id) VALUES (${appId}) ON CONFLICT DO NOTHING`.execute(
			trx,
		);
		const current = await sql<{
			project: string;
			places: string;
		}>`SELECT COALESCE((SELECT revision FROM lookup_project_state WHERE project_id=${host.projectId} FOR SHARE),0)::text project,
   COALESCE((SELECT revision FROM app_organization_state WHERE app_id=${appId} FOR SHARE),0)::text places`.execute(
			trx,
		);
		const [row] = current.rows;
		if (row.project !== revisions.project || row.places !== revisions.places)
			throw new CaptureSubmissionRejectedError(
				"The worker’s groups or places changed. You can reopen the form with their current assignments.",
			);
	}

	// Lookup writers take the table FOR UPDATE before changing definitions or
	// rows. Hold each referenced table in UUID order across every evaluation
	// phase, so a guard and its value cannot observe different generations.
	// The store already holds the app's authorization and relationship locks;
	// lookup writers never request either after acquiring a table lock.
	const lookupTableIds = [...(program.lookupTableSchemas?.keys() ?? [])].sort();
	if (lookupTableIds.length > 0) {
		const locked = await sql<{ id: string }>`
			SELECT id::text AS id FROM lookup_tables
			WHERE project_id = ${host.projectId}
				AND id IN (${sql.join(lookupTableIds)})
			ORDER BY id FOR SHARE
		`.execute(trx);
		if (locked.rows.length !== lookupTableIds.length) {
			throw new Error(
				compilerBugMessage({
					where: "case-store.submissionEnvelope.resolveOperationProgram",
					invariant:
						"an operation's lookup definitions name unavailable tables",
					detail:
						"Every definition must resolve in the authorized Project before evaluation.",
				}),
			);
		}
	}
	const instances = Array.from(plannedInstances, (instance) => {
		// Start with the type Core restored for the selected ID. A Save to Case
		// type assignment runs later, in its own update or guard.
		const row = instance.sessionCaseId && sessions.get(instance.sessionCaseId);
		const restoredType = row
			? normalizeCaseScalarTextValue(row.caseType)
			: undefined;
		if (
			restoredType === undefined ||
			!instance.envelope.own ||
			instance.envelope.operation.action !== "update" ||
			instance.envelope.operation.caseType === restoredType
		)
			return instance;
		return {
			...instance,
			authoredCaseType: instance.envelope.operation.caseType,
			envelope: {
				...instance.envelope,
				operation: { ...instance.envelope.operation, caseType: restoredType },
			},
		};
	});
	const allocations = allocateCreateIdentities(
		appId,
		args.submissionReceipt.entryKey,
		program,
		instances,
	);
	await reuseSavedKeyedCaseIds(trx, host.projectId, appId, allocations);
	let registeredCaseId: string | undefined;
	for (const [index, allocation] of allocations) {
		const instance = instances[index];
		if (instance?.envelope.own && !instance.absent)
			registeredCaseId = allocation.caseId;
	}

	// The pre-submission session anchor. Loaded first (and inside the
	// transaction, after the advisory lock) so every evaluation and
	// descriptor below reads one immutable snapshot.
	const sessionFor = (index: number): SessionAnchor | undefined => {
		const caseId = instances[index]?.sessionCaseId;
		return caseId === undefined ? undefined : sessions.get(caseId);
	};

	const snapshotBindings = (index: number): TermBindings => {
		const instance = instances[index];
		if (instance === undefined) {
			throw new Error(
				compilerBugMessage({
					where: "case-store.submissionEnvelope.resolveOperationProgram",
					invariant: `evaluation requested bindings for unknown instance ${index}`,
					detail:
						"Binding requests are built from the same instance list they index into; an out-of-range index is a builder bug in this module.",
				}),
			);
		}
		return {
			formFields: instance.formFields,
			calculatedFieldClasses: instance.calculatedClasses,
			formRepeatPositions: instance.repeatPositions,
			...(program.formStartedAt !== undefined && {
				formStartedAt: program.formStartedAt,
			}),
			...operationBindingsFor(instances, allocations, index, true),
			...(instance.perSelectedCase && {
				selectedCaseRowId: instance.sessionCaseId,
			}),
			actingUserId: host.actingUserId,
			...(program.entryDatums && { entryDatums: program.entryDatums }),
			...(program.sessionUser === undefined
				? {}
				: { sessionUser: program.sessionUser }),
			...(program.userPropertySlugs === undefined
				? {}
				: { userPropertySlugs: program.userPropertySlugs }),
			...(program.sessionUserAbsent === undefined
				? {}
				: { sessionUserAbsent: program.sessionUserAbsent }),
			...(program.sessionContext === undefined
				? {}
				: { sessionContext: program.sessionContext }),
			...(program.viewerTimeZone === undefined
				? {}
				: { viewerTimeZone: program.viewerTimeZone }),
		};
	};

	const opening = program.openingReads;
	const openingRows =
		opening && new Map(opening.cases.rows.map((row) => [row.case_id, row]));
	const immediateEvaluation = (
		requests: readonly EvalRequest[],
		nodes: ReadonlyMap<EvalRequest, NonNullable<TermBindings["formNodes"]>>,
	) =>
		evaluateBatch(
			trx,
			host,
			appId,
			program,
			sessionFor,
			snapshotBindings,
			requests,
			nodes,
		);
	const bindingsFor: SubmissionBindings = Object.assign(snapshotBindings, {
		openingRows,
		formNodes: generatedFormNodeBindings(
			instances,
			openingRows,
			immediateEvaluation,
			args,
			program,
			host.actingUserId,
			allocations,
			viewerZone,
		),
	});

	const repeatedExactExecution = await allocateRepeatedExactIdentities(
		trx,
		host,
		appId,
		program,
		instances,
		allocations,
		sessionFor,
		bindingsFor,
	);

	// Phase: conditions. Inherited guards AND the operation's own
	// condition, each evaluated with the INSTANCE's bindings — a
	// consumer inside a repeat evaluates its producer's guard against
	// its own iteration, exactly as the emitted wrapper relevance does.
	const conditionRequests: EvalRequest[] = [];
	const conditionSlots: Array<{ instance: number; count: number }> = [];
	for (const [index, instance] of instances.entries()) {
		if (instance.absent || repeatedExactExecution.has(index)) continue;
		const predicates = [
			...instance.envelope.guardConditions,
			...(instance.envelope.operation.condition === undefined
				? []
				: [instance.envelope.operation.condition]),
		];
		conditionSlots.push({ instance: index, count: predicates.length });
		for (const predicate of predicates) {
			conditionRequests.push({
				instance: index,
				predicate,
				operationUuid: instance.envelope.operation.uuid,
				operationId: instance.envelope.operation.id,
				slot: "condition",
			});
		}
	}
	const conditionResults = await evaluateBatch(
		trx,
		host,
		appId,
		program,
		sessionFor,
		bindingsFor,
		conditionRequests,
	);
	const executing = instances.map(
		(_, index) => repeatedExactExecution.get(index) === true,
	);
	{
		let cursor = 0;
		for (const slot of conditionSlots) {
			let passes = true;
			for (let i = 0; i < slot.count; i++) {
				if (conditionResults[cursor] !== true) passes = false;
				cursor++;
			}
			executing[slot.instance] = passes;
		}
	}

	// An irrelevant block supplies no target. Resolve an executing worker
	// update before any effect and keep its physical identity from the
	// signed opening. HQ evaluates the worker case ID when the form opens.
	// Profile sync can create a replacement while the form is still open.
	let workerRecordCaseId: string | undefined;
	const directWorkerUpdates = instances.filter(
		({ envelope }, index) =>
			executing[index] && envelope.operation.target.kind === "worker-record",
	);
	if (directWorkerUpdates.length > 0) {
		const opening = program.openingReads;
		const openingScoped =
			opening !== undefined ||
			directWorkerUpdates.some(({ envelope }) =>
				workerUpdateUsesOpeningCase(envelope.operation),
			);
		const reopenWorker = () =>
			new CaptureSubmissionRejectedError(
				"The worker's record is missing or has changed. Reopen the form to load the current record.",
			);
		const restored = openingScoped
			? opening?.cases.rows.filter(
					(row) =>
						row.app_id === appId &&
						row.case_type === USERCASE_CASE_TYPE &&
						row.properties.hq_user_id === host.actingUserId,
				)
			: undefined;
		const held = restored?.[0];
		if (
			openingScoped &&
			(restored?.length !== 1 || !held || held.status !== "open")
		)
			throw reopenWorker();
		// A receipt from this device can still supply its worker record
		// after it transfers the record outside a fresh restore.
		const heldByThisDevice =
			held !== undefined &&
			opening?.submittedCaseIds?.includes(held.case_id) === true;
		const currentAccess =
			held && opening && !heldByThisDevice
				? buildRestoreScope(trx, {
						appId,
						projectId: host.projectId,
						ownerIds: opening.currentOwnerIds,
						...(opening.withoutWorkerProfileRecords && {
							withoutWorkerProfileRecords: true as const,
						}),
					})
				: undefined;
		const scoped = (currentAccess?.creator ?? trx)
			.selectFrom("cases as worker")
			.where("app_id", "=", appId)
			.where("project_id", "=", host.projectId)
			.where("case_type", "=", USERCASE_CASE_TYPE);
		const identity = sql<string>`properties->>'hq_user_id'`;
		const target = held
			? scoped
					.where("case_id", "=", held.case_id)
					.$if(heldByThisDevice, (query) =>
						query.where(identity, "=", host.actingUserId),
					)
			: scoped.where(identity, "=", host.actingUserId);
		const locks = target
			.select(["case_id", "status", "owner_id"])
			.orderBy("case_id")
			.forUpdate()
			.limit(2);
		const currentlyAccessible =
			currentAccess?.restrict(locks, "worker") ?? locks;
		const rows = await currentlyAccessible.execute();
		if (rows.length > 1)
			throw new Error("More than one worker record exists for this app.");
		if (
			rows[0] === undefined ||
			rows[0].status !== "open" ||
			(!heldByThisDevice && rows[0].owner_id !== host.actingUserId)
		)
			throw openingScoped
				? reopenWorker()
				: new CaseNotFoundError(host.actingUserId);
		workerRecordCaseId = rows[0].case_id;
	}

	// An executing authored-key create with a held key failure aborts
	// now — before any DML anywhere in the envelope.
	for (const [index, allocation] of allocations) {
		if (!executing[index]) continue;
		const instance = instances[index];
		if (instance === undefined) continue;
		if (allocation.conflictingKey)
			throw new SubmissionRejectedError({
				kind: "authored-key-conflict",
				reason: "multiple-saved-cases",
				operationUuid: instance.envelope.operation.uuid,
			});
		if (allocation.keyFailure === undefined) continue;
		throw new SubmissionRejectedError({
			kind: "authored-key",
			operationUuid: instance.envelope.operation.uuid,
			reason: allocation.keyFailure.reason,
			maxKeyLength: allocation.keyFailure.maxKeyLength,
		});
	}

	for (const [index, instance] of instances.entries()) {
		const { operation } = instance.envelope;
		if (
			!executing[index] ||
			operation.target.kind !== "new" ||
			operation.target.expr === undefined
		)
			continue;
		const allocation = allocations.get(index);
		if (!allocation)
			throw new CaptureSubmissionRejectedError(
				"This form is missing the case ID it opened with. You can reopen the form and submit it again.",
			);
		if (
			allocation.caseId === "" ||
			allocation.caseId.length > MAX_AUTHORED_CASE_ID_LENGTH
		)
			throw new SubmissionRejectedError({
				kind: "target",
				operationUuid: operation.uuid,
				slot: "target",
				reason: "not-found-or-out-of-scope",
			});
	}

	// Ordinary writes test their guards first. Shared updates test
	// presence first, then each present leaf's own condition.
	// All reads share the operation guards' pre-effect view under the app lock.
	const leafGuardRequests: EvalRequest[] = [];
	const leafGuardSlots: Array<{
		instance: number;
		write?: number;
		laterOwner?: true;
		retype?: true;
		rename?: true;
	}> = [];
	const skippedWrites = new Map<number, Set<number>>();
	const skippedOwners = new Set<number>();
	const skippedRenames = new Set<number>();
	const skipWrite = (instance: number, write: number) => {
		let writes = skippedWrites.get(instance);
		if (writes === undefined) {
			writes = new Set();
			skippedWrites.set(instance, writes);
		}
		writes.add(write);
	};
	for (const [index, instance] of instances.entries()) {
		if (!executing[index]) continue;
		const operation = instance.envelope.operation;
		if (operationFacetAnswerIsAbsent(instance, "owner")) {
			skippedOwners.add(index);
		} else if (operation.ownerCondition !== undefined) {
			leafGuardSlots.push({ instance: index });
			leafGuardRequests.push({
				instance: index,
				predicate: operation.ownerCondition,
				operationUuid: operation.uuid,
				operationId: operation.id,
				slot: "owner condition",
			});
		}
		if (operation.ownerAfterCreate?.condition !== undefined) {
			leafGuardSlots.push({ instance: index, laterOwner: true });
			leafGuardRequests.push({
				instance: index,
				predicate: operation.ownerAfterCreate.condition,
				operationUuid: operation.uuid,
				operationId: operation.id,
				slot: "condition to change the owner after creation",
			});
		}
		if (operation.retypeCondition !== undefined) {
			leafGuardSlots.push({ instance: index, retype: true });
			leafGuardRequests.push({
				instance: index,
				predicate: operation.retypeCondition,
				operationUuid: operation.uuid,
				operationId: operation.id,
				slot: "case type change condition",
			});
		}
		if (operationFacetAnswerIsAbsent(instance, "rename")) {
			skippedRenames.add(index);
		} else if (operation.renameCondition !== undefined) {
			leafGuardSlots.push({ instance: index, rename: true });
			leafGuardRequests.push({
				instance: index,
				predicate: operation.renameCondition,
				operationUuid: operation.uuid,
				operationId: operation.id,
				slot: "rename condition",
			});
		}
		for (const [writeIndex, write] of (operation.writes ?? []).entries()) {
			const link = instance.envelope.captureLinkWrites?.get(writeIndex);
			if (link?.omitIfHidden && instance.absentFields?.has(link.answer)) {
				skipWrite(index, writeIndex);
				continue;
			}
			if (
				operationWriteAnswerIsAbsent(
					instance,
					write,
					program.openingReads !== undefined,
				)
			) {
				skipWrite(index, writeIndex);
				continue;
			}
			if (
				write.condition === undefined ||
				(instance.envelope.blankSavesNothing && write.via === undefined)
			)
				continue;
			leafGuardSlots.push({ instance: index, write: writeIndex });
			leafGuardRequests.push({
				instance: index,
				predicate: write.condition,
				operationUuid: operation.uuid,
				operationId: operation.id,
				slot: `write condition: ${write.property}`,
			});
		}
	}
	const leafGuardResults = await evaluateBatch(
		trx,
		host,
		appId,
		program,
		sessionFor,
		bindingsFor,
		leafGuardRequests,
	);
	const skippedLaterOwners = new Set<number>();
	const skippedRetypes = new Set<number>();
	for (const [slotIndex, slot] of leafGuardSlots.entries()) {
		if (leafGuardResults[slotIndex] === true) continue;
		if (slot.retype) {
			skippedRetypes.add(slot.instance);
			continue;
		}
		if (slot.rename) {
			skippedRenames.add(slot.instance);
			continue;
		}
		if (slot.laterOwner) {
			skippedLaterOwners.add(slot.instance);
			continue;
		}
		if (slot.write === undefined) {
			skippedOwners.add(slot.instance);
			continue;
		}
		skipWrite(slot.instance, slot.write);
	}

	// Phase: values + runtime targets for executing instances and writes.
	interface ValueSlot {
		readonly instance: number;
		readonly kind:
			| "name"
			| "rename"
			| "owner"
			| "laterOwner"
			| "modifiedAt"
			| "modifiedBy"
			| "target"
			| "close"
			| "case type"
			| "new case type"
			| { write: number }
			| { link: number }
			| { guard: GuardKind };
	}
	const valueRequests: EvalRequest[] = [];
	const valueSlots: ValueSlot[] = [];
	const request = (
		instance: number,
		kind: ValueSlot["kind"],
		content: {
			expression?: DomainExpression;
			predicate?: DomainExpression;
			savedAsText?: true;
			numberCalculation?: EvalRequest["numberCalculation"];
			generatedReading?: EvalRequest["generatedReading"];
			lookupType?: string;
			submittedUpdateAnswer?: EvalRequest["submittedUpdateAnswer"];
			keepsCaseLeaf?: boolean;
			dateTimeBinding?: EvalRequest["dateTimeBinding"];
		},
	) => {
		valueSlots.push({ instance, kind });
		const operation = instances[instance].envelope.operation;
		valueRequests.push({
			instance,
			writeValue: typeof kind === "object" && "write" in kind,
			...((kind === "name" ||
				kind === "rename" ||
				kind === "owner" ||
				kind === "laterOwner") &&
				guardedFacet(instances[instance].envelope, kind) && {
					generatedReading: "xpathString" as const,
				}),
			...content,
			operationUuid: operation.uuid,
			operationId: operation.id,
			slot:
				typeof kind === "string"
					? kind
					: "write" in kind
						? `property: ${operation.writes?.[kind.write].property}`
						: "link" in kind
							? `link: ${kind.link}`
							: `case type after the ${kind.guard} check`,
		});
	};
	for (const [index, instance] of instances.entries()) {
		if (!executing[index]) continue;
		const operation = instance.envelope.operation;
		if (operation.name !== undefined) {
			request(index, "name", { expression: operation.name });
		}
		if (operation.modifiedAt !== undefined)
			request(index, "modifiedAt", {
				expression: operation.modifiedAt,
				dateTimeBinding: "modified-at",
			});
		if (operation.modifiedBy !== undefined)
			request(index, "modifiedBy", {
				expression: operation.modifiedBy,
				savedAsText: true,
				keepsCaseLeaf: true,
			});
		if (operation.action === "create") {
			if (operation.typeExpression !== undefined)
				request(index, "case type", { expression: operation.typeExpression });
			else if (operation.typeChoice !== undefined)
				request(index, "case type", {
					predicate: operation.typeChoice.condition,
				});
		}
		if (
			operation.retypeExpression !== undefined &&
			!skippedRetypes.has(index)
		) {
			request(index, "new case type", {
				expression: operation.retypeExpression,
			});
		}
		for (const { guard, value } of operation.guardTypeExpressions ?? [])
			request(index, { guard }, { expression: value });
		if (operation.rename !== undefined && !skippedRenames.has(index)) {
			request(index, "rename", { expression: operation.rename });
		}
		if (operation.owner !== undefined && !skippedOwners.has(index)) {
			request(index, "owner", { expression: operation.owner });
		}
		if (
			operation.ownerAfterCreate !== undefined &&
			!skippedLaterOwners.has(index)
		) {
			request(index, "laterOwner", {
				expression: operation.ownerAfterCreate.value,
			});
		}
		if (
			operation.action !== "create" &&
			operation.target.kind === "expression"
		) {
			const calculated =
				operation.placement?.kind === "save-to-case" &&
				operation.placement.keepTargetId;
			request(index, "target", {
				expression: operation.target.expr,
				lookupType: targetLookupType(instance.envelope),
				...(calculated && { savedAsText: true as const, keepsCaseLeaf: true }),
			});
		}
		for (const [writeIndex, write] of (operation.writes ?? []).entries()) {
			if (skippedWrites.get(index)?.has(writeIndex)) continue;
			const captureLink = instance.envelope.captureLinkWrites?.get(writeIndex);
			const metadata = isSavedCaseMetadataWrite(write);
			request(
				index,
				{ write: writeIndex },
				{
					generatedReading: fixedTextGuard(instance.envelope, write)
						? "xpathString"
						: instance.envelope.blankSavesNothing
							? "shared"
							: undefined,
					numberCalculation:
						captureLink === undefined
							? propertyNumberCalculation(program, instance.envelope, write)
							: undefined,
					expression:
						captureLink === undefined
							? write.value
							: submittedCaptureLink(args, instance, captureLink),
					submittedUpdateAnswer: savedUpdateReader(program, instance, write),
					dateTimeBinding: propertyDateTimeBinding(
						program,
						instance.envelope,
						writeIndex,
					),
					keepsCaseLeaf:
						metadata ||
						(!isScalarColumnWrite(write.property) &&
							(write.fromLinkedRecord ||
								acceptsRetainedCaseText(
									writeDataType(program, instance.envelope, writeIndex),
								))),
					...((metadata ||
						(write.property === CASE_OPENED_DAY_PROPERTY &&
							caseWriteValueField(write.value)?.link === false) ||
						write.untypedAnswer ||
						(!write.fromLinkedRecord &&
							!isScalarColumnWrite(write.property) &&
							writeDataType(program, instance.envelope, writeIndex) ===
								"text")) && { savedAsText: true as const }),
				},
			);
		}
		for (const [linkIndex, link] of (operation.links ?? []).entries()) {
			if (
				link.target?.kind === "expression" &&
				!instance.envelope.nativeEntryLinkIds?.has(linkIndex)
			) {
				request(
					index,
					{ link: linkIndex },
					{
						expression: link.target.expr,
						lookupType: linkLookupType(instance.envelope, linkIndex),
					},
				);
			}
		}
		const closeCondition = instance.envelope.closeLeaf?.condition;
		if (closeCondition !== undefined) {
			request(index, "close", { predicate: closeCondition });
		}
	}
	const valueResults = await evaluateBatch(
		trx,
		host,
		appId,
		program,
		sessionFor,
		bindingsFor,
		valueRequests,
	);
	const valuesByInstance = new Map<
		number,
		{
			name?: unknown;
			rename?: unknown;
			owner?: unknown;
			laterOwner?: unknown;
			modifiedAt?: unknown;
			modifiedBy?: unknown;
			target?: unknown;
			close?: unknown;
			caseType?: unknown;
			newCaseType?: unknown;
			guardTypes: Map<GuardKind, unknown>;
			writes: Map<number, { value: unknown; present: boolean }>;
			links: Map<number, unknown>;
		}
	>();
	const sharedConditions: Array<{ request: EvalRequest; write: number }> = [];
	for (const [slotIndex, slot] of valueSlots.entries()) {
		let bag = valuesByInstance.get(slot.instance);
		if (bag === undefined) {
			bag = {
				guardTypes: new Map(),
				writes: new Map(),
				links: new Map(),
			};
			valuesByInstance.set(slot.instance, bag);
		}
		// Save only if changed compares the question before wrapData
		// narrows a Decimal for the untyped name or owner update.
		const raw = valueResults[slotIndex];
		if (slot.kind === "rename" || slot.kind === "owner") {
			bag[slot.kind] = raw;
			continue;
		}
		// A selected branch can supply a number even when the form
		// declares a text result. A raw case scalar receives the same
		// spelling as a later read of that leaf. A trim guard already
		// applied string(), and properties have their own storage rules.
		const value =
			typeof raw === "number" &&
			slot.kind !== "modifiedAt" &&
			!(typeof slot.kind === "object" && "write" in slot.kind)
				? calculatedCaseLeafText(raw)
				: raw;
		if (slot.kind === "name") bag.name = value;
		else if (slot.kind === "laterOwner") bag.laterOwner = value;
		else if (slot.kind === "modifiedAt") bag.modifiedAt = value;
		else if (slot.kind === "modifiedBy") bag.modifiedBy = value;
		else if (slot.kind === "target") bag.target = value;
		else if (slot.kind === "close") bag.close = value;
		else if (slot.kind === "case type") bag.caseType = value;
		else if (slot.kind === "new case type") bag.newCaseType = value;
		else if ("write" in slot.kind) {
			const step = instances[slot.instance].envelope;
			const write = step.operation.writes?.[slot.kind.write];
			// string(number) is nonempty even for NaN. The untyped bind
			// then wraps that same NaN as a blank leaf. Both the shared
			// group and its row use the former for presence.
			const present =
				!step.blankSavesNothing ||
				(write !== undefined &&
					sharedSourcePresent(
						step,
						write.property,
						valueRequests[slotIndex],
						value,
					));
			bag.writes.set(slot.kind.write, {
				value: step.blankSavesNothing && Number.isNaN(value) ? "" : value,
				present,
			});
			if (
				present &&
				step.blankSavesNothing &&
				write?.condition &&
				write.via === undefined
			)
				sharedConditions.push({
					write: slot.kind.write,
					request: {
						instance: slot.instance,
						predicate: write.condition,
						operationUuid: step.operation.uuid,
						operationId: step.operation.id,
						slot: `write condition: ${write.property}`,
					},
				});
		} else if ("link" in slot.kind) bag.links.set(slot.kind.link, value);
		else bag.guardTypes.set(slot.kind.guard, value);
	}

	if (sharedConditions.length > 0) {
		const holds = await evaluateBatch(
			trx,
			host,
			appId,
			program,
			sessionFor,
			bindingsFor,
			sharedConditions.map(({ request }) => request),
		);
		for (const [index, { request, write }] of sharedConditions.entries())
			if (holds[index] !== true) skipWrite(request.instance, write);
	}

	// Load every existing row a target may resolve to, tenant-bound,
	// still pre-effect. Expression targets additionally inherit the
	// running app's hold exclusion — a case waiting on review is
	// unreachable, exactly as it is invisible to every other runtime
	// read; the already-selected session case does not re-check it.
	const authoredIds = [...allocations.entries()]
		.filter(
			([index, allocation]) =>
				executing[index] && allocation.identity === "derived",
		)
		.map(([, allocation]) => allocation.caseId);
	const openingWorkerLinkId = instances.some(
		({ envelope }, index) =>
			executing[index] &&
			envelope.operation.links?.some(
				(link) => link.target?.kind === "worker-record",
			),
	)
		? opening?.cases.rows.find(
				(row) =>
					row.app_id === appId &&
					row.case_type === USERCASE_CASE_TYPE &&
					row.properties.hq_user_id === host.actingUserId,
			)?.case_id
		: undefined;
	const expressionIds = [...allocations.entries()]
		.filter(
			([index, allocation]) =>
				executing[index] && allocation.identity === "exact",
		)
		.map(([, allocation]) => allocation.caseId);
	if (openingWorkerLinkId !== undefined)
		expressionIds.push(
			openingWorkerLinkId,
			receivedCaseDatetimeText(openingWorkerLinkId),
		);
	for (const [index] of instances.entries()) {
		if (!executing[index]) continue;
		const bag = valuesByInstance.get(index);
		if (bag?.target !== undefined) {
			const placement = instances[index].envelope.operation.placement;
			expressionIds.push(
				placement?.kind === "save-to-case" && placement.keepTargetId
					? calculatedCaseLeafText(bag.target)
					: evaluatedText(bag.target),
			);
		}
		for (const [linkIndex, value] of bag?.links ?? []) {
			const id = evaluatedText(value);
			expressionIds.push(id);
			const link = instances[index].envelope.operation.links?.[linkIndex];
			if (link?.keepTargetId || link?.nativeIndex === "lookup")
				expressionIds.push(receivedCaseDatetimeText(id));
		}
		for (const caseId of instances[
			index
		].envelope.nativeEntryLinkIds?.values() ?? []) {
			expressionIds.push(caseId);
		}
	}
	const currentAccess =
		opening &&
		buildRestoreScope(trx, {
			appId,
			projectId: host.projectId,
			ownerIds: opening.currentOwnerIds,
			...(opening.withoutWorkerProfileRecords && {
				withoutWorkerProfileRecords: true as const,
			}),
		});
	const knownRows = await loadTargetRows(
		trx,
		host,
		appId,
		{
			unheldIds: expressionIds.filter((id) => id !== ""),
			anyIds: [...authoredIds, ...sessions.keys()],
		},
		currentAccess,
		opening?.submittedCaseIds,
		opening?.cases.rows,
	);

	// A native action can share its freshly allocated ID with a source
	// block that reads that session datum directly. This still requires a
	// fresh row. A second allocation, or an unrelated supplied/derived ID
	// that merely has the same spelling, remains a collision.
	const entryNamedByCaseId = new Map<
		string,
		{
			entryNamed: boolean;
			onlyOpeningAliases: boolean;
		}
	>();
	for (const [index, allocation] of allocations) {
		if (!executing[index]) continue;
		const operation = instances[index].envelope.operation;
		const expression =
			operation.action === "create" && operation.target.kind === "new"
				? operation.target.expr
				: undefined;
		const openingAlias =
			allocation.identity === "exact" &&
			expression?.kind === "term" &&
			expression.term.kind === "session-datum" &&
			(expression.term.datum.kind === "new-case" ||
				expression.term.datum.kind === "new-child-case");
		const entryNamed = allocation.entryNamed === true;
		const prior = entryNamedByCaseId.get(allocation.caseId);
		if (
			(entryNamed &&
				(knownRows.has(allocation.caseId) ||
					(prior !== undefined && !prior.onlyOpeningAliases))) ||
			(prior?.entryNamed && !openingAlias)
		)
			rejectTakenCaseId(allocation.caseId);
		entryNamedByCaseId.set(allocation.caseId, {
			entryNamed: entryNamed || prior?.entryNamed === true,
			onlyOpeningAliases: openingAlias && (prior?.onlyOpeningAliases ?? true),
		});
	}

	// Resolve every executing instance's target + links.
	const resolvedInstances: ResolvedInstance[] = [];
	const hiddenReceivedIds = new Set(opening?.cases.unsyncedReceivedCaseIds);
	const blankEndpointIds = new Set(opening?.androidEndpointBlankCases);
	const knownDeviceRow = (id: string) =>
		id === "" || hiddenReceivedIds.has(id) || blankEndpointIds.has(id)
			? undefined
			: knownRows.get(id);
	const heldIds = new Set(opening?.submittedCaseIds);
	const receivedFromThisDevice = new Set(
		opening?.cases.rows.flatMap(({ case_id, deviceReceivedCaseId }) =>
			deviceReceivedCaseId !== undefined && heldIds.has(case_id)
				? [deviceReceivedCaseId]
				: [],
		),
	);
	const caseTypesAfterEffects = new Map<string, string>();
	const deviceCreates = new Set<string>();
	for (const [index, openedInstance] of instances.entries()) {
		if (openedInstance.absent) continue;
		let instance = openedInstance;
		let operation = instance.envelope.operation;
		const authored = instance.envelope.savedOperation ?? operation;
		const { implicitType, guardCaseType } = instance.envelope;
		const omittedLoad =
			instance.envelope.advancedLoadBlock === "omitted" &&
			instance.sessionCaseId !== undefined &&
			blankEndpointIds.has(instance.sessionCaseId) &&
			operation.target.kind === "session" &&
			instance.envelope.closeLeaf === undefined &&
			!operation.links?.length &&
			!operation.writes?.length &&
			operation.owner === undefined &&
			operation.rename === undefined;
		if (!executing[index] || omittedLoad) {
			resolvedInstances.push({
				instance,
				index,
				executed: false,
				caseId: "",
				mergesExisting: false,
				writes: [],
				links: [],
				viaWrites: [],
				closes: false,
			});
			continue;
		}
		const bag = valuesByInstance.get(index);
		if (
			operation.ownerAfterCreate !== undefined &&
			operation.ownerAfterCreate.nativeUpdate === undefined &&
			(allocations.get(index)?.identity !== "fresh" ||
				program.entryCaseKeys?.has(operation.uuid) === true)
		)
			throw new SubmissionRejectedError({
				kind: "target",
				operationUuid: operation.uuid,
				slot: "target",
				reason: "not-found-or-out-of-scope",
			});
		const createsWithoutManagedIdentity =
			allocations.get(index)?.identity === "fresh" &&
			caseCreateHasNoManagedIdentity(operation);
		let ordinarySystemLabel = false;
		if (operation.action === "create" && operation.typeChoice !== undefined) {
			const branch = bag?.caseType;
			const choosesSystemLabel = RESERVED_CASE_OPERATION_TYPES.has(
				operation.typeChoice.otherwise,
			);
			if (
				typeof branch !== "boolean" ||
				allocations.get(index)?.identity !== "fresh" ||
				program.entryCaseKeys?.has(operation.uuid) === true ||
				operation.caseType === operation.typeChoice.otherwise ||
				(choosesSystemLabel && !createsWithoutManagedIdentity) ||
				!program.caseTypeSchemas.has(operation.caseType) ||
				(!choosesSystemLabel &&
					!operation.typeChoice.reapplyPrimaryAtEnd &&
					!program.caseTypeSchemas.has(operation.typeChoice.otherwise))
			)
				throw new SubmissionRejectedError({
					kind: "expression",
					reason: "invalid-value",
					operationUuid: operation.uuid,
					operationId: operation.id,
					slot: "case type",
					fieldUuids: [],
				});
			operation = {
				...operation,
				caseType:
					branch || operation.typeChoice.reapplyPrimaryAtEnd
						? operation.caseType
						: operation.typeChoice.otherwise,
			};
			ordinarySystemLabel =
				choosesSystemLabel &&
				RESERVED_CASE_OPERATION_TYPES.has(operation.caseType);
			instance = { ...instance, envelope: { ...instance.envelope, operation } };
		}
		let neutralTextProperties: ReadonlySet<string> | undefined;
		let deviceCaseType: string | undefined;
		const readTypeSpellings = (
			value: unknown,
			expression: DomainExpression,
			createsWithoutManagedIdentity = false,
		) => {
			const rawType = evaluatedText(value);
			const deviceType = normalizeCaseScalarTextValue(rawType);
			const caseType = receivedCaseDatetimeText(rawType);
			if (
				deviceType.length > MAX_CASE_TYPE_LENGTH ||
				Array.from(caseType).length > MAX_CASE_TYPE_LENGTH ||
				(!createsWithoutManagedIdentity &&
					(RESERVED_CASE_OPERATION_TYPES.has(deviceType) ||
						RESERVED_CASE_OPERATION_TYPES.has(caseType)))
			)
				throw new SubmissionRejectedError({
					kind: "expression",
					reason: "invalid-value",
					operationUuid: operation.uuid,
					operationId: operation.id,
					slot: "case type",
					fieldUuids: submissionExpressionFields(expression),
				});
			return { caseType, deviceType };
		};
		const readType: (
			value: unknown,
			expression: DomainExpression,
			createsWithoutManagedIdentity?: boolean,
		) => string = (value, expression, withoutManagedIdentity) => {
			const { caseType, deviceType } = readTypeSpellings(
				value,
				expression,
				withoutManagedIdentity,
			);
			deviceCaseType = deviceType === caseType ? undefined : deviceType;
			return caseType;
		};
		const createsWithFormula =
			operation.action === "create" && operation.typeExpression !== undefined;
		if (createsWithFormula && operation.typeExpression !== undefined)
			operation = {
				...operation,
				caseType: readType(
					bag?.caseType,
					operation.typeExpression,
					createsWithoutManagedIdentity,
				),
			};
		if (skippedRetypes.has(index))
			operation = {
				...operation,
				retype: undefined,
				retypeExpression: undefined,
			};
		const explicitlyRetypes =
			operation.retype !== undefined ||
			operation.retypeExpression !== undefined;
		// The ordering update belongs to the main block, before any close
		// or index and separate from the guards below.
		if (implicitType !== undefined)
			operation = { ...operation, retype: implicitType };
		if (operation.retypeExpression !== undefined)
			operation = {
				...operation,
				retype: readType(bag?.newCaseType, operation.retypeExpression),
			};
		else if (operation.retype !== undefined) deviceCaseType = undefined;
		if (operation !== openedInstance.envelope.operation)
			instance = { ...instance, envelope: { ...instance.envelope, operation } };
		const placement =
			instance.envelope.physicalPlacement ?? operation.placement;
		const usesCalculatedId =
			placement?.kind === "save-to-case" && placement.keepTargetId === true;
		const usesOpeningTarget =
			instance.envelope.own ||
			// A calculated selection can supply a different type from its
			// label. Its signed primary ID and type passed the live scope
			// check in loadSelectedCaseAnchors before any effects.
			(operation.target.kind === "session" &&
				instance.sessionCaseId !== undefined &&
				(args.ordinary.kind === "followup" || args.ordinary.kind === "close") &&
				args.ordinary.openedRecordTypes?.has(instance.sessionCaseId)) ||
			(placement?.kind === "save-to-case" &&
				placement.directSelectionId === true) ||
			(placement?.kind === "advanced" &&
				(isSelectedEntryCaseTarget(operation.target) ||
					(operation.target.kind === "session" &&
						instance.envelope.advancedLoadBlock !== undefined)));
		if (
			createsWithFormula ||
			ordinarySystemLabel ||
			operation.retypeExpression !== undefined
		) {
			const caseType = operation.retype ?? operation.caseType;
			const schema =
				ordinarySystemLabel ||
				(createsWithFormula && RESERVED_CASE_OPERATION_TYPES.has(caseType))
					? undefined
					: program.caseTypeSchemas.get(caseType);
			const textProperties = new Set(
				operation.writes
					?.filter(
						({ property, via }) =>
							via === undefined &&
							!schema?.properties?.some(({ name }) => name === property),
					)
					.map(({ property }) => property),
			);
			if (schema === undefined || textProperties.size > 0)
				neutralTextProperties = textProperties;
		}
		const closeLeaf = instance.envelope.closeLeaf;
		const closes =
			closeLeaf !== undefined &&
			(closeLeaf.condition === undefined || bag?.close === true);
		const advancedLoadBlock = instance.envelope.advancedLoadBlock;
		const childlessClose =
			operation.action === "close" &&
			!closes &&
			advancedLoadBlock !== "omitted" &&
			advancedLoadBlock !== "update" &&
			(operation.writes?.length ?? 0) === 0;
		const resolveTargetId = (): {
			caseId: string;
			snapshotCaseType?: string;
			mergesExisting: boolean;
		} => {
			const target = operation.target;
			switch (target.kind) {
				case "new": {
					const allocation = allocations.get(index);
					if (allocation === undefined) {
						throw new Error(
							compilerBugMessage({
								where: "case-store.submissionEnvelope.resolveOperationProgram",
								invariant: `create instance ${index} has no allocation record`,
								detail:
									"Every `new`-target create allocates in the identity pass; a missing record is an ordering bug in this module.",
							}),
						);
					}
					const existing = knownRows.get(allocation.caseId);
					const openedType = openingRows?.get(allocation.caseId)?.case_type;
					if (
						allocation.identity === "exact" &&
						existing &&
						!(
							openedType === undefined &&
							hiddenReceivedIds.has(allocation.caseId) &&
							receivedFromThisDevice.has(allocation.caseId)
						) &&
						(openedType === undefined ||
							!matchesRestoredType(existing.caseType, openedType))
					)
						throw new SubmissionRejectedError({
							kind: "target",
							operationUuid: operation.uuid,
							slot: "target",
							reason: "not-found-or-out-of-scope",
						});
					return {
						caseId: allocation.caseId,
						...(existing === undefined
							? {}
							: { snapshotCaseType: existing.caseType }),
						mergesExisting: existing !== undefined,
					};
				}
				case "session": {
					if (instance.sessionCaseId === undefined) {
						throw new SubmissionRejectedError({
							kind: "target",
							operationUuid: operation.uuid,
							slot: "target",
							reason: "not-found-or-out-of-scope",
						});
					}
					const row = blankEndpointIds.has(instance.sessionCaseId)
						? undefined
						: knownRows.get(instance.sessionCaseId);
					if (row === undefined) {
						throw new SubmissionRejectedError({
							kind: "target",
							operationUuid: operation.uuid,
							slot: "target",
							reason: "not-found-or-out-of-scope",
						});
					}
					return {
						caseId: instance.sessionCaseId,
						snapshotCaseType: row.caseType,
						mergesExisting: false,
					};
				}
				case "op": {
					const { operationIds: producerIds } = operationBindingsFor(
						instances,
						allocations,
						index,
					);
					const caseId = producerIds.get(target.opUuid);
					if (caseId === "")
						throw new SubmissionRejectedError({
							kind: "target",
							operationUuid: operation.uuid,
							slot: "target",
							reason: "not-found-or-out-of-scope",
						});
					if (caseId === undefined) {
						throw new Error(
							compilerBugMessage({
								where: "case-store.submissionEnvelope.resolveOperationProgram",
								invariant: `operation \`${operation.uuid}\` references earlier create \`${target.opUuid}\` outside its correlated scope`,
								detail:
									"An `op` target reads the transaction's allocation record: root creates are visible everywhere, repeated creates only within their exact iteration. The authoring gate rejects uncorrelated references, so reaching this throw means an invalid program crossed the boundary.",
							}),
						);
					}
					return { caseId, mergesExisting: false };
				}
				case "worker-record": {
					// Resolved once, before any effect, from the acting worker's
					// own record in this app and Project.
					if (workerRecordCaseId === undefined) {
						throw new Error(
							compilerBugMessage({
								where: "case-store.submissionEnvelope.resolveOperationProgram",
								invariant: `operation \`${operation.uuid}\` targets the worker's record, which was not resolved`,
								detail:
									"The envelope resolves the worker's record for an executing worker update before applying any effects.",
							}),
						);
					}
					return {
						caseId: workerRecordCaseId,
						snapshotCaseType: USERCASE_CASE_TYPE,
						mergesExisting: false,
					};
				}
				case "expression": {
					const evaluated = usesCalculatedId
						? calculatedCaseLeafText(bag?.target)
						: evaluatedText(bag?.target);
					const row = evaluated === "" ? undefined : knownRows.get(evaluated);
					if (usesCalculatedId && deviceCreates.has(evaluated))
						return { caseId: evaluated, mergesExisting: false };
					// A directly supplied ID can reach HQ without Core loading
					// the case only when no action remains. Even an empty index
					// is an action. The current access check below still applies.
					if (
						usesCalculatedId &&
						(!childlessClose || placement.emptyIndex) &&
						openingRows !== undefined &&
						!openingRows.has(evaluated)
					)
						throw new SubmissionRejectedError({
							kind: "target",
							operationUuid: operation.uuid,
							slot: "target",
							reason: "not-found-or-out-of-scope",
						});
					if (childlessClose) {
						if (!row || evaluated.length > MAX_AUTHORED_CASE_ID_LENGTH)
							throw new SubmissionRejectedError({
								kind: "target",
								operationUuid: operation.uuid,
								slot: "target",
								reason: "not-found-or-out-of-scope",
							});
						// Core does not load a childless block's ID. HQ still
						// records a transaction and can create an untyped row
						// for an unknown ID. Accept only an authorized row.
						return {
							caseId: evaluated,
							snapshotCaseType: row.caseType,
							mergesExisting: false,
						};
					}
					const selected = knownDeviceRow(evaluated);
					// A native direct Advanced ID is already authenticated by the
					// opening. Its declared selection type can differ on an
					// automatic load or when a shared entry substitutes a choice.
					const directSelection =
						usesOpeningTarget && openingRows?.has(evaluated) === true;
					const expectedSnapshotType =
						(directSelection || usesCalculatedId
							? selected?.caseType
							: undefined) ??
						instance.envelope.expressionSnapshotTypes.target ??
						operation.caseType;
					const verdict = validateCaseOperationTargetDescriptor(
						{ caseId: evaluated },
						selected === undefined
							? undefined
							: {
									caseId: selected.caseId,
									caseType: selected.caseType,
									projectId: host.projectId,
								},
						{
							projectId: host.projectId,
							snapshotCaseType: expectedSnapshotType,
						},
					);
					if (!verdict.ok) {
						throw new SubmissionRejectedError({
							kind: "target",
							operationUuid: operation.uuid,
							slot: "target",
							reason: verdict.reason,
						});
					}
					return {
						caseId: verdict.descriptor.caseId,
						snapshotCaseType: verdict.descriptor.caseType,
						mergesExisting: false,
					};
				}
				default: {
					const _exhaustive: never = target;
					throw new Error(
						unhandledKindMessage({
							where: "case-store.submissionEnvelope.resolveOperationProgram",
							family: "CaseTarget",
							received: (_exhaustive as { kind?: unknown })?.kind,
							knownKinds: [
								"new",
								"op",
								"session",
								"expression",
								"worker-record",
							],
						}),
					);
				}
			}
		};
		const target = resolveTargetId();
		const dateText =
			operation.modifiedAt === undefined
				? undefined
				: evaluatedText(bag?.modifiedAt);
		// HQ receives a naive date as UTC. Core parses an unzoned clock in
		// the device’s zone, and holds milliseconds rather than HQ’s microseconds.
		const at =
			dateText === undefined ? undefined : receivedCaseModifiedAt(dateText);
		const deviceAt =
			dateText === undefined
				? undefined
				: evaluateInDeviceZone(
						resolveViewerTimeZone(program.viewerTimeZone),
						() => {
							const parsed = XPathDate.parse(dateText);
							return parsed === null
								? ""
								: new Date(parsed.instant()).toISOString();
						},
					) || undefined;
		if (dateText !== undefined && (at === undefined || deviceAt === undefined))
			throw new CaptureSubmissionRejectedError(
				"The case change needs a valid Date Modified value. Review the case change’s calculation.",
			);
		const deviceWorker =
			operation.modifiedBy !== undefined
				? evaluatedText(bag?.modifiedBy)
				: operation.placement?.kind === "save-to-case" &&
						operation.placement.blankModifier
					? ""
					: undefined;
		const worker = deviceWorker
			? receivedCaseDatetimeText(deviceWorker)
			: undefined;
		if (
			worker !== undefined &&
			Array.from(worker).length > MAX_CASE_SCALAR_TEXT_LENGTH
		)
			throw new CaptureSubmissionRejectedError(
				"The worker ID in the case change is longer than the 255 characters CommCare HQ accepts.",
			);
		const attribution: SubmittedCaseAttribution | undefined =
			at !== undefined || deviceWorker !== undefined
				? { at, deviceAt, worker, deviceWorker }
				: undefined;
		if (childlessClose) {
			resolvedInstances.push({
				...target,
				instance,
				index,
				executed: false,
				childlessBlock: true,
				...(attribution !== undefined && { attribution }),
				writes: [],
				links: [],
				viaWrites: [],
				closes: false,
			});
			continue;
		}

		if (
			usesCalculatedId &&
			target.snapshotCaseType !== undefined &&
			target.snapshotCaseType !== USERCASE_CASE_TYPE &&
			RESERVED_CASE_OPERATION_TYPES.has(target.snapshotCaseType)
		) {
			throw new SubmissionRejectedError({
				kind: "target",
				operationUuid: operation.uuid,
				slot: "target",
				reason: "case-type-mismatch",
			});
		}
		// A shared entry can replace the worker selection with an ordinary
		// record or the other way around. A generated assignment may repeat
		// the worker type only on the eligible worker record itself.
		const workerTarget = target.snapshotCaseType === USERCASE_CASE_TYPE;
		const assignsWorkerType =
			implicitType === USERCASE_CASE_TYPE ||
			guardCaseType === USERCASE_CASE_TYPE;
		if (
			(workerTarget || assignsWorkerType) &&
			(!workerTarget ||
				operation.action !== "update" ||
				closes ||
				explicitlyRetypes ||
				[implicitType, guardCaseType].some(
					(type) =>
						type !== undefined &&
						(operation.caseType !== USERCASE_CASE_TYPE ||
							type !== USERCASE_CASE_TYPE),
				) ||
				authored.guardTypeExpressions?.length ||
				operationGuardKinds(authored).some(
					(kind) => fixedRetypeGuardType(authored, kind) !== undefined,
				) ||
				((operation.owner || operation.rename) &&
					operation.target.kind !== "worker-record" &&
					!(
						instance.envelope.advancedWorkerLoad &&
						openingRows?.get(target.caseId)?.properties.hq_user_id ===
							host.actingUserId
					)) ||
				operation.links?.length)
		) {
			throw new SubmissionRejectedError({
				kind: "target",
				operationUuid: operation.uuid,
				slot: "target",
				reason: "managed-worker-record",
			});
		}
		if (
			openingRows &&
			operation.action !== "create" &&
			operation.target.kind === "expression" &&
			(operation.closeCondition || operation.closeAfter) &&
			!openingRows.has(target.caseId) &&
			!(usesCalculatedId && deviceCreates.has(target.caseId))
		) {
			throw new SubmissionRejectedError({
				kind: "target",
				operationUuid: operation.uuid,
				slot: "target",
				reason: "not-found-or-out-of-scope",
			});
		}

		// The same ID can survive a case type change, including across repeat
		// rows. Convert a write against the type the executed prefix left.
		const priorEffectType = caseTypesAfterEffects.get(target.caseId);
		const rollingType = priorEffectType ?? target.snapshotCaseType;
		const receivedType =
			priorEffectType === undefined
				? knownRows.get(target.caseId)?.receivedCaseType
				: receivedCaseDatetimeText(priorEffectType);
		const restoredType =
			rollingType === undefined
				? undefined
				: normalizeCaseScalarTextValue(rollingType);
		if (
			restoredType !== undefined &&
			restoredType !== operation.caseType &&
			(usesCalculatedId ||
				instance.envelope.directTargetTypes?.has(restoredType) ||
				(usesOpeningTarget && openingRows?.has(target.caseId)))
		) {
			const authoredCaseType = instance.authoredCaseType ?? operation.caseType;
			operation = { ...operation, caseType: restoredType };
			instance = {
				...instance,
				authoredCaseType,
				envelope: { ...instance.envelope, operation },
			};
		}

		const sendsNativePropertyText =
			usesCalculatedId && operation.caseType !== USERCASE_CASE_TYPE;
		if (sendsNativePropertyText)
			neutralTextProperties = new Set(
				operation.writes
					?.filter(
						({ property, via }) =>
							via === undefined && !isScalarColumnWrite(property),
					)
					.map(({ property }) => property),
			);

		const links: ResolvedLink[] = [];
		let ownerFromRelationship: string | undefined;
		for (const [linkIndex, link] of (operation.links ?? []).entries()) {
			let relationship = link.relationship;
			if (link.relationshipQuestion !== undefined) {
				const answer = evaluatedText(
					instance.formFields.get(link.relationshipQuestion),
				);
				if (answer !== "child" && answer !== "extension")
					throw new SubmissionRejectedError({
						kind: "expression",
						reason: "invalid-value",
						operationUuid: operation.uuid,
						operationId: operation.id,
						slot: "linked case relationship",
						fieldUuids: [link.relationshipQuestion],
					});
				relationship = answer;
				ownerFromRelationship =
					answer === "extension" ? UNOWNED_OWNER_ID : host.actingUserId;
			}
			const value = evaluatedText(bag?.links.get(linkIndex));
			const opened = openingRows?.get(value);
			const expectedSnapshotType =
				instance.envelope.expressionSnapshotTypes.links.get(linkIndex) ??
				link.targetType;
			const selectedLink =
				advancedIndexHoldsSelectedId(placement, link.target) &&
				opened !== undefined;
			const workerCaseForLink =
				link.target?.kind === "worker-record"
					? (openingWorkerLinkId ?? "")
					: undefined;
			// The selector runs on the cases at form open. A miss submits an
			// empty index, even when a matching case has since become visible.
			// A hit still has to pass the live access and self-link checks.
			let lookupId: string | undefined;
			if (link.nativeIndex === "lookup") {
				const type = openingRows
					? opened?.case_type
					: knownDeviceRow(value)?.caseType;
				lookupId = matchesRestoredType(type, expectedSnapshotType) ? value : "";
			}
			const directId =
				instance.envelope.nativeEntryLinkIds?.get(linkIndex) ??
				workerCaseForLink ??
				lookupId ??
				(link.target?.kind === "expression" &&
				(link.keepTargetId || selectedLink)
					? value
					: undefined);
			if (link.target === null || directId === "") {
				links.push({
					identifier: link.identifier,
					relationship,
					targetType: link.targetType,
					targetCaseId: null,
				});
				continue;
			}
			const slot = `link:${link.identifier}` as const;
			if (directId !== undefined) {
				const receivedId = receivedCaseDatetimeText(directId);
				if (
					normalizeCaseScalarTextValue(directId) === target.caseId ||
					receivedId ===
						(knownRows.get(target.caseId)?.receivedCaseId ??
							receivedCaseDatetimeText(target.caseId))
				)
					throw new SubmissionRejectedError({
						kind: "sequence",
						operationUuid: operation.uuid,
						slot,
						reason: "case-link-target-is-self",
					});
				// An unsynced case can still be held under its signed device ID
				// after it no longer appears in the current restore.
				const openedAlias = knownRows.get(directId);
				const restored =
					knownRows.get(receivedId) ??
					(openedAlias?.receivedCaseId === receivedId
						? openedAlias
						: undefined);
				if (
					restored === undefined &&
					!entryNamedByCaseId.has(directId) &&
					!entryNamedByCaseId.has(receivedId)
				)
					throw new SubmissionRejectedError({
						kind: "target",
						operationUuid: operation.uuid,
						slot,
						reason: "not-found-or-out-of-scope",
					});

				links.push({
					identifier: link.identifier,
					relationship,
					targetType: link.targetType,
					targetCaseId: directId,
					...(receivedId !== directId && { receivedTargetCaseId: receivedId }),
					keepTargetId: true,
				});
				continue;
			}
			const resolveLinkTarget = (): {
				caseId: string;
				snapshotCaseType?: string;
			} => {
				const linkTarget = link.target;
				if (linkTarget === null || linkTarget.kind === "new") {
					throw new Error(
						compilerBugMessage({
							where: "case-store.submissionEnvelope.resolveOperationProgram",
							invariant: `link \`${link.identifier}\` on operation \`${operation.uuid}\` carries a \`new\` target`,
							detail:
								"A link addresses an existing identity: an earlier create by operation uuid, the loaded session case, or a runtime expression. The authoring layer never produces a `new`-target link.",
						}),
					);
				}
				if (linkTarget.kind === "op") {
					// A native index can record the ID of a root case HQ
					// appends after this repeat's block.
					const caseId = operationBindingsFor(
						instances,
						allocations,
						index,
						true,
					).operationIds.get(linkTarget.opUuid);
					if (caseId === undefined) {
						throw new Error(
							compilerBugMessage({
								where: "case-store.submissionEnvelope.resolveOperationProgram",
								invariant: `link \`${link.identifier}\` on operation \`${operation.uuid}\` references create \`${linkTarget.opUuid}\` outside its correlated scope`,
								detail:
									"Same correlation contract as `op` targets: root creates everywhere, repeated creates within their exact iteration only.",
							}),
						);
					}
					return { caseId };
				}
				if (linkTarget.kind === "session") {
					if (
						instance.sessionCaseId === undefined ||
						!knownRows.has(instance.sessionCaseId)
					) {
						throw new SubmissionRejectedError({
							kind: "target",
							operationUuid: operation.uuid,
							slot,
							reason: "not-found-or-out-of-scope",
						});
					}
					return {
						caseId: instance.sessionCaseId,
						snapshotCaseType: knownRows.get(instance.sessionCaseId)?.caseType,
					};
				}
				// Guarded selectors see the same opening as unguarded ones.
				// A matching opening row still needs access at submission.
				const row = knownDeviceRow(value);
				const verdict = validateCaseOperationTargetDescriptor(
					{ caseId: value },
					row === undefined || (openingRows && !opened)
						? undefined
						: {
								caseId: row.caseId,
								caseType: opened?.case_type ?? row.caseType,
								projectId: host.projectId,
							},
					{
						projectId: host.projectId,
						snapshotCaseType: expectedSnapshotType,
					},
				);
				if (!verdict.ok) {
					throw new SubmissionRejectedError({
						kind: "target",
						operationUuid: operation.uuid,
						slot,
						reason: verdict.reason,
					});
				}
				return {
					caseId: verdict.descriptor.caseId,
					snapshotCaseType: verdict.descriptor.caseType,
				};
			};
			const resolvedLink = resolveLinkTarget();
			links.push({
				identifier: link.identifier,
				relationship,
				targetType: link.targetType,
				targetCaseId: resolvedLink.caseId || null,
				...((linksCaseIdWithoutTypeAssertion(link) ||
					(link.target.kind === "session" &&
						advancedIndexHoldsSelectedId(placement, link.target))) && {
					keepTargetId: true,
				}),
				...(resolvedLink.snapshotCaseType === undefined
					? {}
					: { snapshotCaseType: resolvedLink.snapshotCaseType }),
			});
		}

		// Text facets — one shared normalization contract with the XForm
		// calculate and HQ (`prepareCaseScalarTextValue`), applied to
		// every evaluated name/rename/owner INCLUDING the create's
		// default acting-user owner.
		const prepareText = (
			facet: "name" | "rename" | "owner",
			raw: string,
			blank: "allow" | "reject" = "reject",
			spelling?: "guarded-raw" | "native-raw",
		): string => {
			const prepared =
				spelling === "native-raw"
					? prepareNativeCaseScalarTextValue(raw, blank)
					: prepareCaseScalarTextValue(raw, blank, spelling === "guarded-raw");
			if (!prepared.ok) {
				throw new SubmissionRejectedError({
					kind: "text-value",
					operationUuid: operation.uuid,
					facet,
					reason: prepared.reason,
				});
			}
			return prepared.value;
		};
		const createScalars =
			operation.placement?.kind === "save-to-case"
				? operation.placement.createScalars
				: undefined;
		const updateOwner =
			operation.placement?.kind === "save-to-case"
				? operation.placement.nativeOwnerUpdate
				: undefined;
		let preparedName: string | undefined;
		if (operation.action === "create") {
			preparedName = prepareText(
				"name",
				evaluatedText(bag?.name),
				createScalars?.noTextGuard || instance.envelope.allowBlankCreateName
					? "allow"
					: "reject",
				createScalars?.rawName && createScalars.noTextGuard
					? "native-raw"
					: createScalars?.rawName || operation.keepNameText
						? "guarded-raw"
						: undefined,
			);
		}
		// HQ compares the missing owner_id child with the answer before
		// trimming. Boolean false equals that empty child, but the text "0"
		// differs. A skipped edit leaves a new case's create owner intact.
		const ownerAnswer = caseWriteValueField(operation.owner);
		const ownerText = calculatedCaseLeafText(bag?.owner);
		const ownerKept =
			operation.ownerOnlyIfChanged === true &&
			caseUpdateIsUnchanged(
				undefined,
				{
					property: "owner_id",
					sourceAnswer:
						ownerAnswer?.link === false ? ownerAnswer.field : undefined,
				},
				false,
				instance,
				program,
				viewerZone(),
				bag?.owner,
				ownerText,
			);
		let preparedOwner: string | undefined;
		const omittedCreateOwner =
			operation.action === "create" &&
			!instance.envelope.ownerInUpdate &&
			ownerFromRelationship === undefined &&
			(skippedOwners.has(index) ||
				(createScalars?.omitOwner && operation.owner === undefined));
		if (operation.action === "create") {
			// HQ writes the dynamic relationship's owner to create, then the
			// explicit owner leaf to update. An edit-mode blank skips that leaf.
			const explicitUpdate =
				(instance.envelope.ownerInUpdate ||
					ownerFromRelationship !== undefined) &&
				operation.owner !== undefined &&
				!skippedOwners.has(index);
			const groupOwner =
				operation.ownerCondition === undefined &&
				program.groupDefaults?.operations.includes(operation.uuid)
					? program.groupDefaults.owner
					: undefined;
			// A Vellum owner leaf can be absent or irrelevant. A present
			// default owner bind reads the submitting worker from the form.
			const ownerValue = explicitUpdate
				? ownerText
				: (ownerFromRelationship ??
					(omittedCreateOwner
						? (attribution?.deviceWorker ?? host.actingUserId)
						: (groupOwner ??
							(operation.owner === undefined
								? host.actingUserId
								: ownerText))));
			preparedOwner =
				(ownerKept && operation.ownerCondition === undefined) ||
				(instance.envelope.ownerInUpdate && skippedOwners.has(index))
					? (ownerFromRelationship ?? UNOWNED_OWNER_ID)
					: prepareText(
							"owner",
							ownerValue,
							explicitUpdate ? "allow" : "reject",
							explicitUpdate ||
								(createScalars?.rawOwner && createScalars.noTextGuard)
								? "native-raw"
								: createScalars?.rawOwner
									? "guarded-raw"
									: undefined,
						);
		} else if (
			operation.action === "update" &&
			operation.owner !== undefined &&
			!skippedOwners.has(index) &&
			!ownerKept &&
			!(
				instance.envelope.blankSavesNothing &&
				!sharedAnswerPresent(
					instance.envelope,
					"owner_id",
					operation.owner,
					ownerText,
				)
			)
		) {
			const nativeOwner = usesNativeUpdateOwner(instance.envelope);
			preparedOwner = prepareText(
				"owner",
				ownerText,
				nativeOwner ||
					instance.envelope.blankSavesNothing ||
					(updateOwner !== undefined && !updateOwner.guarded)
					? "allow"
					: "reject",
				nativeOwner
					? "native-raw"
					: updateOwner?.raw
						? updateOwner.guarded
							? "guarded-raw"
							: "native-raw"
						: undefined,
			);
		}
		const explicitRelationshipOwner =
			ownerFromRelationship !== undefined &&
			operation.action === "create" &&
			operation.owner !== undefined &&
			!skippedOwners.has(index) &&
			!ownerKept
				? prepareText("owner", ownerText, "allow", "native-raw")
				: undefined;
		const preparedLaterOwner =
			operation.ownerAfterCreate === undefined || skippedLaterOwners.has(index)
				? explicitRelationshipOwner
				: prepareText(
						"owner",
						evaluatedText(bag?.laterOwner),
						operation.ownerAfterCreate.nativeUpdate === undefined ||
							operation.ownerAfterCreate.nativeUpdate.guarded
							? "reject"
							: "allow",
						operation.ownerAfterCreate.nativeUpdate?.raw
							? "native-raw"
							: undefined,
					);
		const savedRename =
			operation.placement?.kind === "save-to-case"
				? operation.placement
				: undefined;
		const renameText = calculatedCaseLeafText(bag?.rename);
		let preparedRename =
			operation.rename === undefined ||
			skippedRenames.has(index) ||
			(instance.envelope.blankSavesNothing &&
				!sharedAnswerPresent(
					instance.envelope,
					"case_name",
					operation.rename,
					renameText,
				))
				? undefined
				: prepareText(
						"rename",
						renameText,
						writesFromBasicUserProperties(instance.envelope) ||
							instance.envelope.advancedWorkerLoad ||
							instance.envelope.basicOwnNameDay ||
							instance.envelope.nativeUpdateAnswerLeaves ||
							instance.envelope.allowBlankRename ||
							instance.envelope.blankSavesNothing ||
							savedRename?.noRenameGuard
							? "allow"
							: "reject",
						instance.envelope.nativeRenameSource === "answer"
							? "native-raw"
							: savedRename?.rawRename
								? savedRename.noRenameGuard
									? "native-raw"
									: "guarded-raw"
								: undefined,
					);

		// Executing writes, storage-converted against the operation's
		// RESULT type — the retype destination when the operation
		// retypes, since the validator resolves write properties against
		// `retype ?? caseType` and the wire applies the writes and the
		// type change in one block. A write with `via` is converted against
		// the type its chain reaches and saves to that case instead.
		const writes: SubmittedCaseProperty[] = [];
		const viaWrites: ResolvedViaWrite[] = [];
		const requiredTypes = instance.envelope.parentUserCaseTypes;
		if (
			!requiredTypes &&
			operation.writes?.some(
				(write) => !write.fromLinkedRecord && isParentUserWritePath(write.via),
			)
		)
			throw new CaptureSubmissionRejectedError(
				"Reopen the form to load the records this case change follows.",
			);
		const parentUserCaseId =
			requiredTypes &&
			(await lockParentUserWrite(
				trx,
				host,
				appId,
				operation.uuid,
				target.caseId,
				requiredTypes,
				opening,
				currentAccess,
			));
		const snapshots = new Map<string, StoredCaseValues | undefined>();
		const storedValuesOf = async (
			caseId: string,
		): Promise<StoredCaseValues | undefined> => {
			if (!snapshots.has(caseId)) {
				const captured = opening?.cases;
				const row = openingRows
					? openingRows.get(caseId)
					: await readStoredCaseValues(trx, host, appId, caseId);
				const restoredType = row && normalizeCaseScalarTextValue(row.case_type);
				const storedTypes =
					row &&
					(captured?.propertyTypes?.[row.case_type] ??
						(restoredType === undefined
							? undefined
							: captured?.propertyTypes?.[restoredType]));
				const decimals = storedTypes
					? Object.keys(storedTypes).filter(
							(key) => storedTypes[key] === "decimal",
						)
					: restoredType === undefined
						? []
						: schemaDecimalFields(program.caseTypeSchemas.get(restoredType));
				snapshots.set(caseId, row && withDeviceDecimals(row, decimals ?? []));
			}
			return snapshots.get(caseId);
		};
		// Compare with the opening name using the same answer or generated
		// sibling that a later calculation reads from this rename.
		const renameAnswer = caseWriteValueField(operation.rename);
		if (
			operation.renameOnlyIfChanged === true &&
			preparedRename !== undefined &&
			caseUpdateIsUnchanged(
				await storedValuesOf(target.caseId),
				{
					property: "case_name",
					sourceAnswer:
						renameAnswer?.link === false ? renameAnswer.field : undefined,
				},
				guardedFacet(instance.envelope, "rename"),
				instance,
				program,
				viewerZone(),
				bag?.rename,
				preparedRename,
			)
		)
			preparedRename = undefined;
		const emptyBlocks = new Set<string>();
		if (parentUserCaseId !== undefined) emptyBlocks.add(parentUserCaseId);
		const linkedTargets = new Map<string, SessionAnchor>();
		const linkedBlocks = new Map<string, string>();
		for (const [writeIndex, write] of (operation.writes ?? []).entries()) {
			const skipped = skippedWrites.get(index)?.has(writeIndex);
			if (skipped && write.via === undefined) continue;
			// HQ calculates the linked case ID from the entry snapshot. A
			// missing link produces an empty ID, which Core rejects. Preserve the
			// legacy unsigned fallback for old parent and host submissions.
			let linkedType: CasePropertyDataType | undefined;
			let linkedWrite: LinkedPropertyWrite | undefined;
			let destinationCaseId = target.caseId;
			let actualType =
				write.via === undefined
					? (operation.retype ?? restoredType)
					: target.snapshotCaseType;
			if (
				write.fromLinkedRecord ||
				(opening && followsRestoredWritePath(write))
			) {
				const via = write.via;
				if (
					!via?.length ||
					(write.fromLinkedRecord && !isLinkedRecordWritePath(via))
				)
					throw new CaptureSubmissionRejectedError(
						"This case change needs a path of named links.",
					);
				const path = via.map((step) => step.identifier).join("/");

				const linked =
					linkedTargets.get(path) ??
					(await lockLinkedRecord(
						trx,
						host,
						appId,
						operation.uuid,
						writeIndex,
						target.caseId,
						via,
						opening,
						currentAccess,
					));
				// The restored link identifies its destination. Other authored links
				// using the same name can lead to other case types.
				const restoredType = normalizeCaseScalarTextValue(linked.caseType);
				linkedTargets.set(path, linked);
				emptyBlocks.add(linked.caseId);
				if (skipped) continue;
				destinationCaseId = linked.caseId;
				actualType = restoredType;
				// Name, owner, external ID and location have their own case columns.
				// Only a dynamic property can add an entry to the reached type's schema.
				if (
					(write.fromLinkedRecord ||
						restoredType !== instance.envelope.viaCaseTypes?.get(writeIndex)) &&
					!isFacetWriteThroughIndex(write) &&
					!isScalarColumnWrite(write.property)
				) {
					const projection =
						write.value.kind === "date-coerce"
							? caseWriteValueField(write.value.value)
							: undefined;
					const day =
						projection?.link === false &&
						program.formFieldTypes?.get(projection.field) === "datetime";
					const answer = caseWriteValueField(write.value);
					const fieldType =
						answer && !answer.link && program.formFieldTypes?.get(answer.field);
					const answerType = write.untypedAnswer
						? "text"
						: day
							? "date"
							: write.fromLinkedRecord
								? fieldType
								: fieldType ||
									writeDataType(program, instance.envelope, writeIndex);
					if (!answerType)
						throw new CaptureSubmissionRejectedError(
							"The answer type could not be verified. Reopen the form.",
						);
					linkedWrite = {
						appId,
						caseType: actualType,
						caseId: linked.receivedCaseId ?? destinationCaseId,
						property: write.property,
						answerType,
						...((day || write.untypedAnswer) && { keepsSubmittedText: true }),
						catalog: program.caseTypeSchemas.get(actualType),
					};
					linkedType = await host.linkedPropertyType(
						trx,
						linkedWrite,
						"lookup",
					);
				}
			} else if (
				isParentUserWritePath(write.via) &&
				parentUserCaseId !== undefined &&
				requiredTypes
			) {
				actualType = requiredTypes[1];
				destinationCaseId = parentUserCaseId;
			} else if (write.via !== undefined) {
				const reached = opening
					? openedAncestorId(opening.cases.indices, target.caseId, write.via)
					: await ancestorCaseId(trx, host, appId, target.caseId, write.via);
				const slot = `write:${writeIndex}` as const;
				if (!reached) {
					if (!opening && !write.via.some((step) => step.identifier === "user"))
						continue;
					throw new SubmissionRejectedError({
						kind: "target",
						operationUuid: operation.uuid,
						slot,
						reason: "missing-connection",
					});
				}
				const current = await loadTargetRows(
					trx,
					host,
					appId,
					{ unheldIds: [reached], anyIds: [] },
					currentAccess,
					opening?.submittedCaseIds,
					opening?.cases.rows,
				);
				const destination = current.get(reached);
				const expected = instance.envelope.viaCaseTypes?.get(writeIndex);
				if (
					!destination ||
					(expected !== undefined &&
						normalizeCaseScalarTextValue(destination.caseType) !== expected)
				) {
					throw new SubmissionRejectedError({
						kind: "target",
						operationUuid: operation.uuid,
						slot,
						reason: destination
							? "case-type-mismatch"
							: "not-found-or-out-of-scope",
					});
				}
				actualType = destination.caseType;
				destinationCaseId = reached;
				if (opening) emptyBlocks.add(reached);
			}
			if (skipped) continue;
			if (
				!sendsNativePropertyText &&
				instance.authoredCaseType !== undefined &&
				actualType !== undefined &&
				write.via === undefined &&
				!isScalarColumnWrite(write.property) &&
				actualType !== USERCASE_CASE_TYPE
			) {
				// A carried datum supplies the actual case ID. Apply the
				// authored update keys and learn an undeclared key on that case.
				const catalog = program.caseTypeSchemas.get(actualType);
				const authored = program.caseTypeSchemas
					.get(instance.authoredCaseType)
					?.properties.find((field) => field.name === write.property);
				linkedWrite = {
					appId,
					caseType: actualType,
					caseId: destinationCaseId,
					property: write.property,
					answerType: authored?.data_type ?? "text",
					keepsSubmittedText: true,
					catalog,
				};
				linkedType = await host.linkedPropertyType(trx, linkedWrite, "lookup");
			}
			if (write.via !== undefined && actualType !== undefined)
				linkedBlocks.set(destinationCaseId, actualType);
			if (skipped) continue;
			if (
				actualType === USERCASE_CASE_TYPE &&
				!isFacetWriteThroughIndex(write) &&
				!(
					write.reservedName === true &&
					isSavedCasePropertySharingMetadata(write.property)
				) &&
				(!workerRecordWriteNameAllowed(write.property) ||
					(!isScalarColumnWrite(write.property) &&
						// A linked write learns its key on the record it reached,
						// as on any other type (`linkedPropertyType`).
						!(write.fromLinkedRecord && linkedWrite !== undefined) &&
						!program.caseTypeSchemas
							.get(USERCASE_CASE_TYPE)
							?.properties.some(
								(property) => property.name === write.property,
							)))
			) {
				throw new SubmissionRejectedError({
					kind: "target",
					operationUuid: operation.uuid,
					slot: `write:${writeIndex}`,
					reason: "managed-worker-record",
				});
			}
			// Bound form answers can arrive as lexical strings. Core holds a numeric
			// question as a number before comparing it with the case's text or
			// printing its value into the untyped update leaf.
			const writeResult = bag?.writes.get(writeIndex);
			const result = writeResult?.value;
			const leaf = copiedCaseLeaf(result);
			const evaluated = leaf === undefined ? result : leaf;
			const answerField = caseWriteValueField(write.value);
			const calculatedAnswer =
				answerField?.link === false &&
				program.formFieldCalculations?.has(answerField.field);
			const copiedCaseDay = copiesRestoredCalendarDay(write.value);
			const numericQuestion =
				answerField?.link === false &&
				program.formFieldHeld?.get(answerField.field) === "number";
			if (instance.envelope.blankSavesNothing && !writeResult?.present)
				continue;
			const sourceType =
				answerField && !answerField.link
					? program.formFieldTypes?.get(answerField.field)
					: undefined;
			const metadata = isSavedCaseMetadataWrite(write);
			const untypedClass =
				write.untypedAnswer && answerField?.link === false
					? instance.untypedAnswerClasses?.get(answerField.field)
					: undefined;
			// A question's answer the form holds as text is never read as a
			// number, a text property's linked numeric answer included.
			const heldText =
				answerField?.link === false &&
				program.formFieldHeld?.get(answerField.field) === "string";
			const numericAnswer =
				!calculatedAnswer &&
				(numericQuestion ||
					(linkedType === "text" &&
						!heldText &&
						(linkedWrite?.answerType === "int" ||
							linkedWrite?.answerType === "decimal"))) &&
				typeof evaluated === "string" &&
				evaluated.trim() !== ""
					? Number(evaluated)
					: evaluated;
			let preserveCaseLeaf = leaf !== undefined;
			let value: JsonValue | undefined;
			let deviceOpenedDate: string | null | undefined;
			if (write.property === CASE_OPENED_DAY_PROPERTY) {
				const text =
					numericAnswer instanceof Date && sourceType !== "datetime"
						? localDayText(numericAnswer)
						: calculatedCaseLeafText(numericAnswer);
				const date = caseOpenedDateWrite(text);
				if (date === undefined)
					throw new CaptureSubmissionRejectedError(
						"CommCare HQ could not save the case’s Date opened. Check the date in this case change.",
					);
				value = date.received;
				deviceOpenedDate = date.device;
			} else if (write.property === CASE_DEVICE_NAME_PROPERTY) {
				const text = evaluatedText(evaluated);
				const received = prepareFixedColumn(
					{ property: write.property, nativeScalar: "raw" },
					text,
				);
				if (!received.ok)
					throw new CaptureSubmissionRejectedError(
						"CommCare HQ could not save this case name because it is too long.",
					);
				value = received.value;
			} else if (
				isDeviceOnlySavedCaseUpdateProperty(write.property) ||
				isSavedCasePropertySharingMetadata(write.property)
			) {
				value = storedText(
					storageValueFromEvaluation(
						numericAnswer,
						copiedCaseDay
							? "date"
							: sourceType === "datetime" && !metadata && !write.untypedAnswer
								? "datetime"
								: "text",
						viewerZone(),
					),
				);
			} else if (isFacetWriteThroughIndex(write)) {
				// HQ adds the same native update to the parent block as it
				// does to the selected case. Only the name reads a trimmed
				// sibling (casePlacementPlan.ts::questionPath).
				const raw = evaluatedText(evaluated);
				value =
					write.property === "owner_id"
						? prepareText("owner", raw, "allow", "native-raw")
						: prepareText(
								"rename",
								raw,
								instance.envelope.allowBlankNameWrites?.has(writeIndex)
									? "allow"
									: "reject",
							);
			} else if (isTextScalarColumnWrite(write.property)) {
				const text =
					instance.envelope.basicExternalIdDay === true &&
					write.property === "external_id" &&
					evaluated instanceof Date
						? localDayText(evaluated)
						: calculatedCaseLeafText(evaluated);
				const prepared = prepareFixedColumn(write, text);
				if (!prepared.ok) {
					throw new SubmissionRejectedError({
						kind: "text-value",
						operationUuid: operation.uuid,
						facet: write.property,
						reason: prepared.reason,
					});
				}
				value = prepared.value;
			} else {
				const preservesSubmittedText =
					linkedType !== undefined &&
					linkedWrite?.keepsSubmittedText === true &&
					!isWriteAssignable(linkedWrite.answerType, linkedType, false);
				const dataType =
					preservesSubmittedText && linkedWrite !== undefined
						? linkedWrite.answerType
						: (linkedType ??
							writeDataType(program, instance.envelope, writeIndex));
				const submittedType =
					dataType === "text" &&
					sourceType === "datetime" &&
					!write.untypedAnswer
						? "datetime"
						: dataType;
				if (write.untypedAnswer) {
					// The commit gate checked the bind. A calculation with
					// heterogeneous branches deliberately has no one inferred type.
					if (
						!calculatedAnswer ||
						untypedClass === undefined ||
						typeof evaluated !== "string"
					)
						throw new CaptureSubmissionRejectedError(
							"The submitted form is missing the value of a calculated question. Reopen the form and try again.",
						);
					// The same output projection supplies the generated leaf.
					value = evaluated;
				} else {
					// A question's answer the form holds as text submits its text
					// into the untyped update leaf, a number property's included:
					// only an answer the form holds as a number, or a calculation's,
					// is converted. A text value a block saves beside its own
					// type change to a type that keeps the property a number
					// stays the text it is, a calculation's included
					// (`expression/textHeldBesideNumber.ts`).
					const keepsHeldText =
						((heldText && !calculatedAnswer) ||
							(!numericQuestion &&
								instance.envelope.textHeldBesideNumberWrites?.has(
									writeIndex,
								) === true)) &&
						(submittedType === "int" || submittedType === "decimal") &&
						typeof evaluated === "string" &&
						evaluated !== "";
					if (keepsHeldText) preserveCaseLeaf = true;
					value =
						(leaf !== undefined || keepsHeldText) &&
						typeof evaluated === "string"
							? evaluated
							: storageValueFromEvaluation(
									numericAnswer,
									submittedType,
									viewerZone(),
								);
				}
				// A computed answer is written through an untyped XForm bind.
				// Core submits infinity as text and a NaN calculation as a blank.
				// Only a nonfinite number the calculation produced reads this
				// way, as a number or as Java's spelling of one: other text that
				// names no number is what the bind would submit, and the
				// property's validation refuses it. Numeric questions still pass
				// the ordinary answer validation.
				if (
					(dataType === "int" || dataType === "decimal") &&
					(answerField === undefined || calculatedAnswer) &&
					(typeof numericAnswer === "number" ||
						(typeof numericAnswer === "string" &&
							JAVA_NONFINITE_TEXT.has(numericAnswer.trim()))) &&
					typeof value === "number" &&
					!Number.isFinite(value)
				) {
					value = submittedNumberText(value);
					preserveCaseLeaf = true;
				}
				// An untyped case bind submits the JavaRosa answer's lexical
				// value. Retain it on the durable row so the next restore reads
				// the same value as the device that submitted it.
				if (
					dataType === "decimal" &&
					typeof value === "number" &&
					Number.isFinite(value)
				) {
					value = numericAnswerText(value);
					preserveCaseLeaf = true;
				}
				// HQ indexes an emitted empty leaf. A skipped leaf never reaches this
				// write, including a blank skipped by an only-if-changed condition.
				if (value === undefined) value = dataType === "multi_select" ? [] : "";
				if (
					preservesSubmittedText ||
					(sendsNativePropertyText && write.via === undefined)
				) {
					value = storedText(value);
					preserveCaseLeaf = true;
				}
				// CommCare HQ copies a saved `hq_user_id` into the case's
				// external id, a 255-character column, so the text it copies
				// holds to that column's bound as an external id does.
				if (write.property === "hq_user_id") {
					const copied = prepareFixedColumn(write, storedText(value));
					if (!copied.ok)
						throw new SubmissionRejectedError({
							kind: "text-value",
							operationUuid: operation.uuid,
							facet: "hq_user_id",
							reason: copied.reason,
						});
					if (write.nativeScalar !== undefined) value = copied.value;
				}
			}
			// Saved only when the answer differs from the case's value when the
			// form opened, as HQ's `case/update` relevance compares the casedb
			// value with the answer. Core converts the retained direct datetime
			// to its calendar day for this comparison and for the untyped write.
			if (
				write.onlyIfChanged === true &&
				caseUpdateIsUnchanged(
					await storedValuesOf(destinationCaseId),
					{
						property: write.property,
						untypedAnswer: write.untypedAnswer,
						sourceAnswer:
							answerField?.link === false ? answerField.field : undefined,
					},
					usesTrimmedUpdate(instance.envelope, write),
					instance,
					program,
					viewerZone(),
					numericAnswer,
					deviceOpenedDate?.slice(0, 10) ?? storedText(value),
				)
			)
				continue;
			if (linkedWrite) await host.linkedPropertyType(trx, linkedWrite, "save");
			const lexical =
				typeof value === "string"
					? value
					: Array.isArray(value)
						? value.map(String).join(" ")
						: undefined;
			const received =
				lexical === undefined ? undefined : receivedCaseDatetimeText(lexical);
			const normalized = received !== undefined && received !== lexical;
			const savedNameLeaf = write.property === CASE_DEVICE_NAME_PROPERTY;
			const savedDeviceLeaf = isDeviceOnlySavedCaseUpdateProperty(
				write.property,
			);
			const deviceText =
				lexical !== undefined &&
				(savedNameLeaf ||
					savedDeviceLeaf ||
					write.nativeScalar === "raw" ||
					(write.via !== undefined && write.property === "owner_id"))
					? normalizeCaseScalarTextValue(lexical)
					: lexical;
			const submitted: SubmittedCaseProperty = {
				property: write.property,
				...(preserveCaseLeaf && { copiedCaseLeaf: true }),
				...(deviceOpenedDate !== undefined && { deviceOpenedDate }),
				value: normalized
					? Array.isArray(value)
						? caseChoiceValueTokens(received)
						: received
					: value,
				...((savedNameLeaf || savedDeviceLeaf || deviceText !== received) && {
					deviceValue: Array.isArray(value) ? value.map(String) : deviceText,
				}),
			};
			if (write.via !== undefined) {
				viaWrites.push({
					path: write.via.map((step) => step.identifier).join("/"),
					caseId: destinationCaseId,
					...(actualType !== undefined && {
						submittedCaseType: normalizeCaseScalarTextValue(actualType),
					}),
					...(write.fromLinkedRecord && { linkedCaseType: actualType }),
					...submitted,
				});
			} else {
				writes.push(submitted);
			}
		}

		const targetTypes = new Map(linkedBlocks);
		for (const linked of linkedTargets.values())
			targetTypes.set(linked.caseId, linked.caseType);
		for (const write of viaWrites) emptyBlocks.delete(write.caseId);

		const ownUpdate = instance.envelope.blankSavesNothing
			? sharedAnswerPresent(
					instance.envelope,
					"case_name",
					operation.rename,
					renameText,
				) ||
				sharedAnswerPresent(
					instance.envelope,
					"owner_id",
					operation.owner,
					ownerText,
				) ||
				(operation.writes ?? []).some(
					(write, writeIndex) =>
						write.via === undefined && bag?.writes.get(writeIndex)?.present,
				)
			: instance.envelope.declaresOwnUpdate === true ||
				operation.rename !== undefined ||
				operation.owner !== undefined ||
				operation.writes?.some((write) => write.via === undefined) === true;
		const hasDeviceAction =
			advancedLoadBlock === undefined
				? !instance.envelope.own ||
					operation.action === "create" ||
					closes ||
					links.length > 0 ||
					ownUpdate
				: advancedLoadBlock === "update" || closes;
		// A saved guard uses the physical block's type even when the selected
		// record has another type. A create follows its own type calculation.
		const defaultGuardType =
			operation.retype ??
			(authored.action === "create"
				? operation.caseType
				: (guardCaseType ?? authored.caseType));
		const guardEffects =
			authored.placement?.kind === "save-to-case" &&
			(authored.placement.fixedGuardTypes !== undefined ||
				authored.placement.skippedGuardTypes !== undefined ||
				authored.guardTypeExpressions !== undefined)
				? operationGuardKinds(authored).map((kind) => {
						const expression = guardTypeExpressionOf(authored, kind);
						if (expression !== undefined)
							return readTypeSpellings(bag?.guardTypes.get(kind), expression);
						const caseType =
							fixedRetypeGuardType(authored, kind) ??
							(skippedRetypes.has(index)
								? skippedRetypeGuardType(authored, kind)
								: undefined) ??
							defaultGuardType;
						return {
							caseType,
							deviceType: caseTypeOnDevice(operation, deviceCaseType, caseType),
						};
					})
				: [];
		const earlierGuardTypes = guardEffects
			.slice(0, -1)
			.map(({ caseType }) => caseType);
		const deviceGuardTypes = guardEffects.map(({ deviceType }) => deviceType);
		const retypeFromGuard =
			guardEffects.at(-1)?.caseType ??
			fixedRetypeGuardType(authored) ??
			(skippedRetypes.has(index)
				? skippedRetypeGuardType(authored)
				: undefined) ??
			(guardCaseType !== undefined ? defaultGuardType : undefined);
		if (operation.action === "create") deviceCreates.add(target.caseId);
		if (
			operation.action === "create" ||
			operation.retype !== undefined ||
			retypeFromGuard !== undefined
		)
			caseTypesAfterEffects.set(
				target.caseId,
				deviceGuardTypes.at(-1) ??
					caseTypeOnDevice(operation, deviceCaseType, retypeFromGuard),
			);
		resolvedInstances.push({
			...(retypeFromGuard !== undefined && { retypeFromGuard }),
			...(earlierGuardTypes.length > 0 && { earlierGuardTypes }),
			...(deviceGuardTypes.length > 0 && { deviceGuardTypes }),
			instance,
			index,
			executed: true,
			...((hasDeviceAction || retypeFromGuard !== undefined) && {
				deviceCaseAction: true as const,
			}),
			caseId: target.caseId,
			...(target.snapshotCaseType === undefined
				? {}
				: { snapshotCaseType: target.snapshotCaseType }),
			mergesExisting: target.mergesExisting,
			...(targetsCaseIdWithoutTypeAssertion(authored) && { targetById: true }),
			// A later create can run first on HQ and change the row's type.
			// The submitted leaves still have the types used by this block.
			...(operation.action !== "create" && {
				submittedCaseType: operation.caseType,
			}),
			...(receivedType !== undefined &&
				restoredType !== undefined &&
				receivedType !== restoredType && {
					receivedCaseType: receivedType,
				}),
			...(neutralTextProperties !== undefined && { neutralTextProperties }),
			...(deviceCaseType !== undefined && { deviceCaseType }),
			...(allocations.get(index)?.identity === "exact" && {
				exactCreateId: true,
			}),
			...(allocations.get(index)?.identity === "derived" && {
				keyedCreateId: true,
			}),
			...(allocations.get(index)?.entryNamed === true
				? { entryNamed: true }
				: {}),
			...(preparedName === undefined ? {} : { preparedName }),
			...(preparedRename === undefined ? {} : { preparedRename }),
			...(preparedOwner === undefined ? {} : { preparedOwner }),
			...(omittedCreateOwner && { omittedCreateOwner: true as const }),
			...(preparedLaterOwner === undefined ? {} : { preparedLaterOwner }),
			...(attribution !== undefined && { attribution }),
			writes,
			links,
			// HQ orders the blocks by link path and the leaves by property.
			// In one case's device record the later owner spelling wins.
			viaWrites: viaWrites.sort((a, b) =>
				a.path < b.path
					? -1
					: a.path > b.path
						? 1
						: a.property < b.property
							? -1
							: a.property > b.property
								? 1
								: 0,
			),
			...(targetTypes.size && { linkedTargetTypes: targetTypes }),
			...(emptyBlocks.size && { emptyLinkedCaseIds: [...emptyBlocks] }),
			closes,
		});
	}

	// The rolling type proof over the SERVER-resolved sequence — the
	// runtime complement of the static alias analysis, keyed by
	// concrete opaque id so runtime aliases and duplicate repeat keys
	// fold onto one identity.
	const typeSteps: ResolvedCaseOperationTypeStep[] = [];
	for (const entry of resolvedInstances) {
		if (!entry.executed) continue;
		const operation = entry.instance.envelope.operation;
		const opened = instances[entry.index].envelope;
		const authored = opened.savedOperation ?? opened.operation;
		typeSteps.push({
			operationUuid: operation.uuid,
			action: operation.action,
			target: {
				caseId: entry.caseId,
				...(entry.snapshotCaseType === undefined
					? {}
					: { snapshotCaseType: entry.snapshotCaseType }),
			},
			expectedCaseType:
				operation.action === "create" && operation.retype === undefined
					? (entry.deviceCaseType ?? operation.caseType)
					: operation.caseType,
			...((entry.targetById ||
				(entry.instance.envelope.own &&
					entry.writes.length === 0 &&
					entry.preparedRename === undefined &&
					entry.preparedOwner === undefined)) && { targetById: true }),
			...((entry.exactCreateId || entry.keyedCreateId) && {
				createsWithExplicitId: true,
			}),
			...(caseOperationProtectsAuthoredKey(authored) &&
				!skippedRetypes.has(entry.index) && {
					protectsAuthoredKey: true,
				}),
			...(operation.retype === undefined
				? {}
				: { resultCaseType: entry.deviceCaseType ?? operation.retype }),
			links: entry.links.flatMap((link) =>
				link.targetCaseId === null
					? []
					: [
							{
								slot: link.identifier,
								target: {
									caseId: link.targetCaseId,
									...(link.snapshotCaseType === undefined
										? {}
										: { snapshotCaseType: link.snapshotCaseType }),
								},
								...(link.keepTargetId
									? {}
									: { expectedCaseType: link.targetType }),
							},
						],
			),
		});
		if (entry.retypeFromGuard !== undefined)
			typeSteps.push({
				operationUuid: operation.uuid,
				action: "update",
				target: { caseId: entry.caseId },
				targetById: true,
				expectedCaseType: operation.caseType,
				resultCaseType:
					entry.deviceGuardTypes?.at(-1) ??
					caseTypeOnDevice(
						operation,
						entry.deviceCaseType,
						entry.retypeFromGuard,
					),
			});
		for (const [caseId, caseType] of entry.linkedTargetTypes ?? []) {
			typeSteps.push({
				operationUuid: operation.uuid,
				action: "update",
				target: {
					caseId,
					snapshotCaseType: caseType,
				},
				expectedCaseType: caseType,
			});
		}
	}
	const verdict = validateResolvedCaseOperationTypeSequence(typeSteps);
	if (!verdict.ok) {
		throw new SubmissionRejectedError({
			kind: "sequence",
			operationUuid: verdict.operationUuid,
			slot: verdict.slot,
			reason: verdict.reason,
		});
	}

	return {
		resolved: resolvedInstances,
		...(registeredCaseId === undefined ? {} : { registeredCaseId }),
	};
}

function caseTypeOnDevice(
	operation: TargetedCaseOperation,
	deviceSpelling: string | undefined,
	guardType: string | undefined,
): string {
	const effectType = operation.retype ?? operation.caseType;
	return guardType !== undefined && guardType !== effectType
		? normalizeCaseScalarTextValue(guardType)
		: (deviceSpelling ?? normalizeCaseScalarTextValue(effectType));
}

/** Every route to a worker record uses the same eligibility as its direct
 * worker-record supply. A typed list, a raw ID or an earlier connection
 * can supply an ID but cannot grant access to another worker's record. */
function workerRowAvailable(actingUserId: string) {
	return sql<boolean>`(c.case_type <> ${USERCASE_CASE_TYPE} or
		(c.status = 'open' and c.owner_id = ${actingUserId} and c.properties->>'hq_user_id' = ${actingUserId}))`;
}

async function loadSelectedCaseAnchors(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	ordinary: ApplySubmissionArgs["ordinary"],
	caseIds: readonly string[],
	currentAccess?: RestoreScopeQuery,
	submittedCaseIds: readonly string[] = [],
	openedRows: readonly CaseRow[] = [],
): Promise<ReadonlyMap<string, SessionAnchor>> {
	if (caseIds.length === 0) return new Map();
	const byId = await loadTargetRows(
		trx,
		host,
		appId,
		{ unheldIds: [], anyIds: caseIds },
		currentAccess,
		submittedCaseIds,
		openedRows,
	);
	for (const caseId of caseIds) {
		const row = byId.get(caseId);
		if (row === undefined) {
			rejectSelection({
				kind: "selection",
				reason: "not-found-or-out-of-scope",
				caseId,
			});
		}
		const restoredType = normalizeCaseScalarTextValue(row.caseType);
		if (
			(ordinary.kind === "followup" || ordinary.kind === "close") &&
			(ordinary.openedRecordTypes
				? ordinary.openedRecordTypes.get(caseId) !== row.caseType
				: restoredType !== ordinary.caseType &&
					!ordinary.additionalCaseTypes?.includes(restoredType))
		) {
			rejectSelection({
				kind: "selection",
				reason: "case-type-mismatch",
				caseId,
				expectedCaseType: ordinary.caseType,
				actualCaseType: row.caseType,
			});
		}
	}
	return byId;
}

/**
 * One tenant-bound load for every id a target may resolve to.
 * `unheldIds` (runtime expression results) additionally exclude held
 * cases; `anyIds` (the session case, authored create ids probing for
 * a merge) load regardless of hold state.
 */
async function loadTargetRows(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	ids: { unheldIds: readonly string[]; anyIds: readonly string[] },
	currentAccess?: RestoreScopeQuery,
	submittedCaseIds: readonly string[] = [],
	openedRows: readonly CaseRow[] = [],
): Promise<ReadonlyMap<string, SessionAnchor>> {
	const rows = new Map<string, SessionAnchor>();
	// A case the device holds from this actor's own unsynced submission is
	// its to write though the current restore omits it (one it closed).
	const submitted = new Set(submittedCaseIds);

	const aliases = new Map(
		openedRows.flatMap((row) =>
			row.deviceReceivedCaseId !== undefined &&
			(row.deviceReceivedCaseId === row.case_id || submitted.has(row.case_id))
				? [[row.case_id, row] as const]
				: [],
		),
	);
	const openedTypes = new Map(
		openedRows.flatMap((row) =>
			hasReceivedCaseTypeSpelling(row)
				? [[row.case_id, row.case_type] as const]
				: [],
		),
	);
	const load = async (
		caseIds: readonly string[],
		excludeHeld: boolean,
		restrict = true,
	): Promise<void> => {
		const distinct = [...new Set(caseIds)].filter(
			(id) => submitted.has(id) !== restrict,
		);
		if (distinct.length === 0) return;
		const storedIds = [
			...new Set(
				distinct.map((id) => aliases.get(id)?.deviceReceivedCaseId ?? id),
			),
		];
		let qb = (currentAccess?.creator ?? trx)
			.selectFrom("cases as c")
			.select(["c.case_id", "c.case_type"])
			.where("c.app_id", "=", appId)
			.where("c.project_id", "=", host.projectId)
			.where(workerRowAvailable(host.actingUserId))
			.where(sql<boolean>`c.case_id = ANY(${storedIds}::text[])`)
			.orderBy("c.case_id")
			.forUpdate("c");
		if (currentAccess && restrict) qb = currentAccess.restrict(qb, "c");
		if (excludeHeld) {
			qb = qb.where(({ not, exists, selectFrom }) =>
				not(
					exists(
						selectFrom("parked_case_values as held")
							.select("held.id")
							.whereRef("held.case_id", "=", "c.case_id")
							.where("held.dismissed_at", "is", null),
					),
				),
			);
		}
		const stored = new Map(
			(await qb.execute()).map((row) => [row.case_id, row]),
		);
		for (const id of distinct) {
			const alias = aliases.get(id);
			const row = stored.get(alias?.deviceReceivedCaseId ?? id);
			if (row) {
				const openedType = openedTypes.get(id);
				const deviceKeptType =
					openedType !== undefined &&
					receivedCaseDatetimeText(openedType) === row.case_type;
				rows.set(id, {
					caseId: id,
					caseType:
						alias?.case_type ?? (deviceKeptType ? openedType : row.case_type),
					...(alias && { receivedCaseId: row.case_id }),
					...(deviceKeptType && { receivedCaseType: row.case_type }),
				});
			}
		}
	};
	await load(ids.unheldIds, true);
	await load(ids.anyIds, false);
	await load(ids.unheldIds, true, false);
	await load(ids.anyIds, false, false);
	return rows;
}

// ---------------------------------------------------------------
// Effects
// ---------------------------------------------------------------

const serverCaseBlockRank = {
	create: 0,
	update: 1,
	index: 2,
	close: 3,
} as const;

interface ServerCaseBlock {
	readonly caseId: string;
	readonly rank: keyof typeof serverCaseBlockRank;
	readonly apply: () => Promise<void>;
}

/** HQ orders the blocks for each received ID by their first action rank.
 * Equal ranks keep document order, including the order of repeat rows. */
async function applyServerCaseBlocks(
	blocks: readonly ServerCaseBlock[],
): Promise<ReadonlySet<string>> {
	const reordered = new Map<string, IterableIterator<ServerCaseBlock>>();
	for (const [caseId, group] of Map.groupBy(blocks, (block) => block.caseId)) {
		const rankOf = (block: ServerCaseBlock) => serverCaseBlockRank[block.rank];
		if (group.some((block, i) => i > 0 && rankOf(group[i - 1]) > rankOf(block)))
			reordered.set(
				caseId,
				group.sort((left, right) => rankOf(left) - rankOf(right)).values(),
			);
	}
	for (const block of blocks)
		await (reordered.get(block.caseId)?.next().value ?? block).apply();
	return new Set(reordered.keys());
}

async function applyOperationEffects(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	resolved: readonly ResolvedInstance[],
	ordinary: ApplySubmissionArgs["ordinary"],
	device: DeviceExternalIds,
	deviceOwners: Map<string, DeviceOwner>,
	deviceCaseIdLeaves: Set<string>,
	devicePropertySpellings: DevicePropertySpellings,
	receivedIds: ReadonlyMap<string, string>,
	receivedRows: ReadonlyMap<string, SessionAnchor>,
	opened: readonly CaseRow[],
) {
	// Ids this envelope has already created: a later duplicate-key
	// create of the SAME submission (duplicate repeat values) merges
	// onto the in-transaction row exactly as it would merge onto a
	// prior submission's row — the resolution-time probe only sees
	// pre-envelope rows.
	const createdInEnvelope = new Set<string>();
	const oneCaseForm =
		(ordinary.kind === "followup" || ordinary.kind === "close") &&
		ordinary.selection.kind === "single";
	const keepDeviceText = (
		caseId: string,
		property: string,
		deviceValue: SubmittedCaseProperty["deviceValue"],
	) => {
		const kept = devicePropertySpellings.get(caseId);
		if (deviceValue !== undefined) {
			const spellings =
				kept ?? (Object.create(null) as Record<string, string | string[]>);
			spellings[property] = deviceValue;
			if (!kept) devicePropertySpellings.set(caseId, spellings);
		} else if (kept) delete kept[property];
	};
	const splitNameIds = new Set<string>();
	for (const entry of resolved) {
		if (!entry.executed) continue;
		if (
			entry.writes.some((write) => write.property === CASE_DEVICE_NAME_PROPERTY)
		)
			splitNameIds.add(entry.caseId);
		for (const write of entry.viaWrites)
			if (write.property === CASE_DEVICE_NAME_PROPERTY)
				splitNameIds.add(write.caseId);
	}
	const deviceNames = new Map(
		opened.flatMap((row) =>
			splitNameIds.has(row.case_id)
				? [[row.case_id, row.case_name] as const]
				: [],
		),
	);
	// Older preview callers don't carry a signed opening. For any existing
	// alias target they didn't supply, capture the prior device name before
	// HQ's block order updates the server column.
	const namesMissing = [...splitNameIds].filter((id) => !deviceNames.has(id));
	if (namesMissing.length > 0) {
		const names = await trx
			.selectFrom("cases")
			.select(["case_id", "case_name"])
			.where("app_id", "=", appId)
			.where("project_id", "=", host.projectId)
			.where(
				"case_id",
				"in",
				namesMissing.map((id) => receivedIds.get(id) ?? id),
			)
			.execute();
		const namesById = new Map(names.map((row) => [row.case_id, row.case_name]));
		for (const id of namesMissing) {
			const name = namesById.get(receivedIds.get(id) ?? id);
			if (name !== undefined) deviceNames.set(id, name);
		}
	}
	const blocks: ServerCaseBlock[] = [];
	for (const submitted of resolved) {
		const entry =
			receivedIds.size === 0 && !hasReceivedLinkIdentity(submitted)
				? submitted
				: receiveOperationIdentities(submitted, receivedIds, receivedRows);
		const localId = submitted.caseId;
		const externalIds = localId === entry.caseId ? device : new Map();

		if (!entry.executed) {
			if (entry.childlessBlock && entry.snapshotCaseType !== undefined)
				blocks.push({
					caseId: entry.caseId,
					rank: "update",
					apply: () =>
						stampModified(trx, host, appId, entry.caseId, entry.attribution),
				});
			continue;
		}
		const operation = entry.instance.envelope.operation;
		if (operation.action === "create" || operation.retype !== undefined) {
			const type = operation.retype ?? operation.caseType;
			const onDevice =
				entry.deviceCaseType ?? normalizeCaseScalarTextValue(type);
			const received = receivedCaseDatetimeText(type);
			keepDeviceText(
				localId,
				"case_type",
				onDevice === received ? undefined : onDevice,
			);
		}
		const name = entry.preparedRename ?? entry.preparedName;
		if (name !== undefined) {
			const deviceName = normalizeCaseScalarTextValue(name);
			if (splitNameIds.has(localId)) deviceNames.set(localId, deviceName);
			else
				keepDeviceText(
					localId,
					"case_name",
					receivedCaseDatetimeText(name) === deviceName
						? undefined
						: deviceName,
				);
		}

		// The device applies create's owner, then update's facets and custom
		// leaves in wire order. A late owner binding runs after those leaves.
		const savedPlacement =
			operation.placement?.kind === "save-to-case"
				? operation.placement
				: undefined;
		const nativeOwner =
			operation.ownerAfterCreate?.nativeUpdate ??
			savedPlacement?.nativeOwnerUpdate;
		const priorTypeRow =
			nativeOwner !== undefined &&
			(operation.retype !== undefined ||
				operation.retypeExpression !== undefined) &&
			(savedPlacement?.retypeIndex ??
				(operation.rename === undefined ? 0 : 1)) < nativeOwner.position;
		const priorRenameRow =
			nativeOwner !== undefined &&
			operation.rename !== undefined &&
			(savedPlacement?.renameIndex ?? 0) < nativeOwner.position;
		const userIdPosition =
			operation.writes?.findIndex(
				(write) => write.property === "userid" && write.via === undefined,
			) ?? -1;
		const ownerAfterWrites =
			operation.ownerAfterCreate?.keepOwnerTextAfterWrites ||
			(nativeOwner !== undefined &&
				userIdPosition >= 0 &&
				userIdPosition <
					nativeOwner.position - Number(priorTypeRow) - Number(priorRenameRow));
		// Core trims an update's owner in the device database only. HQ and
		// other binds in the form still read the submitted spelling.
		const updateOwner =
			operation.action === "update" &&
			entry.preparedOwner !== undefined &&
			usesNativeUpdateOwner(entry.instance.envelope)
				? normalizeCaseScalarTextValue(entry.preparedOwner)
				: entry.preparedOwner;
		const questionRelationship = operation.links?.some(
			(link) => link.relationshipQuestion !== undefined,
		);
		const lateOwner =
			operation.action === "create" ? entry.preparedLaterOwner : updateOwner;
		const earlyOwner =
			(!ownerAfterWrites ? lateOwner : undefined) ??
			(operation.action === "create" ? entry.preparedOwner : undefined);
		if (earlyOwner !== undefined)
			deviceOwners.set(localId, {
				value:
					questionRelationship ||
					nativeOwner !== undefined ||
					entry.instance.envelope.ownerInUpdate
						? normalizeCaseScalarTextValue(earlyOwner)
						: earlyOwner,
			});
		for (const write of entry.writes) {
			keepDeviceText(localId, write.property, write.deviceValue);
			if (write.property === "case-id") deviceCaseIdLeaves.add(localId);
			if (write.property === "userid")
				deviceOwners.set(localId, {
					value: storedText(write.deviceValue ?? write.value),
				});
		}
		if (
			entry.instance.envelope.sharedOwnerFollowsUserId &&
			updateOwner !== undefined
		)
			deviceOwners.set(localId, { value: updateOwner });
		if (ownerAfterWrites && lateOwner !== undefined)
			deviceOwners.set(localId, {
				value:
					nativeOwner !== undefined || questionRelationship
						? normalizeCaseScalarTextValue(lateOwner)
						: lateOwner,
			});

		const rank =
			operation.action === "create"
				? "create"
				: entry.writes.length > 0 ||
						entry.preparedRename !== undefined ||
						entry.preparedOwner !== undefined ||
						operation.retype !== undefined
					? "update"
					: entry.links.length > 0
						? "index"
						: entry.closes
							? "close"
							: "update";
		blocks.push({
			caseId: entry.caseId,
			rank,
			apply: async () => {
				if (operation.action === "create") {
					await applyCreateEffect(
						trx,
						host,
						appId,
						entry,
						operation,
						createdInEnvelope,
						externalIds,
					);
					if (entry.preparedLaterOwner !== undefined)
						await setOwner(
							trx,
							host,
							appId,
							entry.caseId,
							entry.preparedLaterOwner,
							entry.attribution,
						);
				} else {
					const overwrite =
						entry.instance.envelope.requiredDateRetypeProperty ??
						entry.instance.envelope.optionalDateRetypeProperty;
					if (
						overwrite !== undefined &&
						(!createdInEnvelope.has(entry.caseId) ||
							operation.target.kind !== "op")
					) {
						throw new SubmissionRejectedError({
							kind: "retype-not-portable",
							operationUuid: operation.uuid,
							caseId: entry.caseId,
							toCaseType: operation.retype ?? operation.caseType,
							failures: [
								{
									path: `/${overwrite}`,
									message: "The case was not created by this submission.",
								},
							],
						});
					}
					await applyMutationEffect(
						trx,
						host,
						appId,
						entry,
						operation,
						externalIds,
					);
				}

				await applySavedCaseProperties(
					trx,
					host,
					appId,
					entry.caseId,
					entry.writes,
					entry.attribution,
				);

				if (entry.closes) {
					const newType =
						operation.retype ??
						(operation.action === "create" ? operation.caseType : undefined);
					const physicalType =
						newType === undefined
							? entry.receivedCaseType
							: receivedCaseDatetimeText(newType);
					await host.closeCase(trx, {
						appId,
						caseId: entry.caseId,
						attribution: entry.attribution,
						...(entry.targetById && { targetById: true }),
						...(physicalType !== undefined &&
							(entry.neutralTextProperties !== undefined ||
								physicalType !== newType) && {
								neutralCaseType: physicalType,
							}),
					});
				}

				for (const link of entry.links) {
					await applyLinkEffect(trx, host, appId, entry.caseId, {
						...link,
						targetType: receivedCaseDatetimeText(link.targetType),
					});
				}

				// A recognized targeted action advances its timestamp even when
				// every update leaf is irrelevant. The submitted update element
				// remains present in Core, and a separate close can be idempotent.
				// Preserve the existing own-case behavior: one selected case gets
				// HQ's history timestamp. A shared group can submit an empty update.
				const writesNothing =
					entry.writes.length === 0 &&
					entry.preparedRename === undefined &&
					entry.preparedOwner === undefined &&
					(operation.retype === undefined ||
						operation.retype === operation.caseType);
				const own = entry.instance.envelope.own;
				const advancedLoadBlock = entry.instance.envelope.advancedLoadBlock;
				if (
					writesNothing &&
					(advancedLoadBlock === undefined
						? !own ||
							(operation.action === "update" &&
								!entry.closes &&
								(entry.links.length > 0 ||
									oneCaseForm ||
									entry.deviceCaseAction === true))
						: advancedLoadBlock !== "omitted" && !entry.closes)
				) {
					await stampModified(
						trx,
						host,
						appId,
						entry.caseId,
						entry.attribution,
					);
				}
			},
		});

		const guardTypes = [
			...(entry.earlierGuardTypes ?? []),
			...(entry.retypeFromGuard === undefined ? [] : [entry.retypeFromGuard]),
		];
		for (const [index, caseType] of guardTypes.entries()) {
			const received = receivedCaseDatetimeText(caseType);
			const deviceType =
				entry.deviceGuardTypes?.[index] ??
				caseTypeOnDevice(operation, entry.deviceCaseType, caseType);
			keepDeviceText(
				localId,
				"case_type",
				deviceType === received ? undefined : deviceType,
			);
			blocks.push({
				caseId: entry.caseId,
				rank: "update",
				apply: () =>
					applyRetypeEffect(
						trx,
						host,
						appId,
						entry,
						caseType,
						externalIds,
						"guard",
					),
			});
		}

		// HQ emits one block per index path in lexical order. Different paths
		// can reach the same row and write the same key in consecutive blocks.
		for (const id of entry.emptyLinkedCaseIds ?? [])
			blocks.push({
				caseId: id,
				rank: "update",
				apply: () => stampModified(trx, host, appId, id),
			});
		const viaBlocks = Map.groupBy(submitted.viaWrites, (write) => write.path);
		for (const writes of viaBlocks.values()) {
			const localTargetId = writes[0].caseId;
			const caseId = receivedIds.get(localTargetId) ?? localTargetId;
			for (const write of writes) {
				if (write.property === "case_name" && splitNameIds.has(localTargetId))
					deviceNames.set(
						localTargetId,
						storedText(write.deviceValue ?? write.value),
					);
				else keepDeviceText(localTargetId, write.property, write.deviceValue);
				if (write.property === "case-id") deviceCaseIdLeaves.add(localTargetId);
				if (write.property === "owner_id" || write.property === "userid")
					deviceOwners.set(localTargetId, {
						value: storedText(write.deviceValue ?? write.value),
					});
			}
			blocks.push({
				caseId,
				rank: "update",
				apply: async () => {
					const named = writes.findLast(
						(write) => write.property === "case_name",
					);
					const owned = writes.findLast(
						(write) => write.property === "owner_id",
					);
					const part = partitionWrites(
						writes.filter(
							(write) =>
								write.property !== "case_name" && write.property !== "owner_id",
						),
					);
					const { patch, scalars } = part;
					if (caseId === localTargetId)
						await noteDeviceExternalId(trx, host, appId, caseId, part, device);
					if (
						Object.keys(patch).length > 0 ||
						Object.keys(scalars).length > 0 ||
						writes.some((write) =>
							isDeviceOnlySavedCaseUpdateProperty(write.property),
						) ||
						named !== undefined
					) {
						const writeType = writes[0].submittedCaseType;
						await host.updateCase(
							trx,
							{
								appId,
								caseId,
								...(writeType !== undefined && {
									submittedCaseType: writeType,
								}),
								preserveExistingProperties: writes.some(
									(write) => write.linkedCaseType !== undefined,
								),
								...((named?.value === "" || scalars.case_name === "") && {
									allowBlankName: true,
								}),
								...(scalars.case_name !== undefined && { keepNameText: true }),
								patch: {
									...(named !== undefined && {
										case_name: storedText(named.value),
									}),
									...scalars,
									...(Object.keys(patch).length > 0
										? { properties: patch }
										: {}),
								},
							},
							part.copiedCaseLeaves,
						);
					}
					await applySavedCaseProperties(trx, host, appId, caseId, writes);
					if (owned !== undefined)
						await setOwner(trx, host, appId, caseId, storedText(owned.value));
				},
			});
		}
	}
	for (const [caseId, caseName] of deviceNames)
		keepDeviceText(caseId, "case_name", normalizeCaseScalarTextValue(caseName));
	return applyServerCaseBlocks(blocks);
}

/** Preserve HQ's ordinary properties beside the columns of the same name.
 * The submitted block and these values commit in the same transaction. */
async function applySavedCaseProperties(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	caseId: string,
	writes: ResolvedInstance["writes"],
	attribution?: SubmittedCaseAttribution,
): Promise<void> {
	const saved = Object.fromEntries(
		writes.flatMap((write) =>
			isSavedCasePropertySharingMetadata(write.property)
				? [[write.property, storedText(write.value)]]
				: [],
		),
	);
	if (Object.keys(saved).length === 0) return;
	await trx
		.updateTable("cases as c")
		.set({
			saved_case_properties: sql<string>`c.saved_case_properties || ${JSON.stringify(saved)}::jsonb`,
			...submittedCaseStamp(host.actingUserId, attribution),
		})
		.where("c.app_id", "=", appId)
		.where("c.project_id", "=", host.projectId)
		.where("c.case_id", "=", caseId)
		.execute();
}

/**
 * Split resolved writes into the property patch and the row's scalar
 * columns, as CommCare HQ's server applies one block's `<update>`
 * (`update_strategy.py::SqlCaseUpdateStrategy._apply_update_action`):
 * `external_id` to its column, `location_id` to the case's location column and
 * not its properties, `name` to the case name column, and `hq_user_id` to
 * its property and, copied, to the external id. HQ applies the block's known
 * keys before the custom leaves, so either copy overrides its known key.
 *
 * `deviceExternalId` is what a device holds of the external id where it
 * differs from the server's: a device applies `hq_user_id` as a property alone
 * (`CaseXmlParser.updateCase`) until its next sync, so it keeps the block's own
 * `external_id` (`explicit`) or, with none, the one the case held (`kept`).
 */
function partitionWrites(writes: ResolvedInstance["writes"]): {
	copiedCaseLeaves: ReadonlySet<string>;
	patch: JsonObject;
	scalars: {
		case_name?: string;
		external_id?: string;
		location_id?: string;
		opened_on?: string;
	};
	deviceExternalId?: "kept" | { readonly explicit: string };
} {
	const patch: JsonObject = {};
	const copiedCaseLeaves = new Set<string>();
	const scalars: {
		case_name?: string;
		external_id?: string;
		location_id?: string;
		opened_on?: string;
	} = {};
	let copied: string | undefined;
	let externalOnDevice: string | undefined;
	for (const write of writes) {
		if (
			isDeviceOnlySavedCaseUpdateProperty(write.property) ||
			isSavedCasePropertySharingMetadata(write.property)
		)
			continue;
		if (isScalarColumnWrite(write.property)) {
			if (typeof write.value !== "string") {
				throw new Error(
					compilerBugMessage({
						where: "case-store.submissionEnvelope.partitionWrites",
						invariant: `an admitted ${write.property} write did not carry its prepared scalar string`,
						detail:
							"Resolution normalizes a scalar column's write separately before generic JSON conversion; blank is a real empty-string scalar write and must never become a JSONB removal.",
					}),
				);
			}
			if (write.property === CASE_OPENED_DAY_PROPERTY)
				scalars.opened_on = write.value;
			else if (write.property === CASE_DEVICE_NAME_PROPERTY)
				scalars.case_name = write.value;
			else scalars[write.property] = write.value;
			if (write.property === "external_id")
				externalOnDevice =
					typeof write.deviceValue === "string"
						? write.deviceValue
						: write.value;
			continue;
		}
		if (write.property === "hq_user_id") copied = storedText(write.value);
		patch[write.property] = write.value;
		if (write.copiedCaseLeaf) copiedCaseLeaves.add(write.property);
		else copiedCaseLeaves.delete(write.property);
	}
	if (copied !== undefined) scalars.external_id = copied;
	const deviceExternalId =
		externalOnDevice === undefined
			? copied === undefined
				? undefined
				: "kept"
			: externalOnDevice === scalars.external_id
				? undefined
				: { explicit: externalOnDevice };
	return { patch, scalars, deviceExternalId, copiedCaseLeaves };
}

/**
 * The external id a device holds for each case whose external id this
 * submission set only through CommCare HQ's `hq_user_id` copy: the id it held
 * before the submission, or the one a later block of the submission wrote
 * explicitly. The case store holds HQ's copy; the submission's device patch
 * holds this until the device's next sync reads the server's.
 */
export type DeviceExternalIds = Map<string, string | null>;

/** Note, before a block's write lands, what a device keeps of its case's
 *  external id (`DeviceExternalIds`). */
async function noteDeviceExternalId(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	caseId: string,
	part: ReturnType<typeof partitionWrites>,
	device: DeviceExternalIds,
): Promise<void> {
	const held = part.deviceExternalId;
	if (held !== undefined && held !== "kept") {
		device.set(caseId, held.explicit);
		return;
	}
	if (held === "kept") {
		if (device.has(caseId)) return;
		const row = await trx
			.selectFrom("cases as c")
			.select("c.external_id")
			.where("c.app_id", "=", appId)
			.where("c.project_id", "=", host.projectId)
			.where("c.case_id", "=", caseId)
			.executeTakeFirst();
		device.set(caseId, row?.external_id ?? null);
		return;
	}
	if (part.scalars.external_id !== undefined && device.has(caseId))
		device.set(caseId, part.scalars.external_id);
}

/** A native leaf keeps its spelling on HQ. Core's extra UTF-16 limit
 * applies to the external ID. The copied ID and location are ordinary device properties. */
function prepareFixedColumn(
	write: Pick<CaseOperationWrite, "property" | "nativeScalar">,
	text: string,
) {
	if (write.nativeScalar === undefined)
		return prepareCaseScalarTextValue(text, "allow");
	const value =
		write.nativeScalar === "trimmed"
			? normalizeCaseScalarTextValue(text)
			: text;
	if (write.property === "external_id")
		return prepareNativeCaseScalarTextValue(value, "allow");
	return Array.from(value).length > MAX_CASE_SCALAR_TEXT_LENGTH
		? { ok: false as const, reason: "too-long" as const, value }
		: { ok: true as const, value };
}

function isTextScalarColumnWrite(
	property: string,
): property is "external_id" | "location_id" {
	return property === "external_id" || property === "location_id";
}

/** A write CommCare HQ stores in a case column. */
function isScalarColumnWrite(
	property: string,
): property is
	| "external_id"
	| "location_id"
	| typeof CASE_OPENED_DAY_PROPERTY
	| typeof CASE_DEVICE_NAME_PROPERTY {
	return (
		isTextScalarColumnWrite(property) ||
		property === CASE_OPENED_DAY_PROPERTY ||
		property === CASE_DEVICE_NAME_PROPERTY
	);
}

function rejectTakenCaseId(caseId: string): never {
	throw new SubmissionRejectedError({
		kind: "new-case",
		reason: "case-id-taken",
		caseId,
	});
}

async function applyCreateEffect(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	entry: ResolvedInstance,
	operation: TargetedCaseOperation,
	createdInEnvelope: Set<string>,
	device: DeviceExternalIds,
): Promise<void> {
	const part = partitionWrites(entry.writes);
	const { patch, scalars } = part;
	const neutral =
		entry.neutralTextProperties === undefined
			? {}
			: { neutralTextProperties: entry.neutralTextProperties };
	const finalName = entry.preparedRename ?? entry.preparedName;
	const hasNameLeaf = scalars.case_name !== undefined;
	const keepNameText =
		hasNameLeaf ||
		(operation.placement?.kind === "save-to-case" &&
			(entry.preparedRename === undefined
				? operation.placement.createScalars?.rawName === true ||
					operation.keepNameText === true
				: operation.placement.rawRename === true));
	const allowsNativeName =
		hasNameLeaf ||
		finalName === "" ||
		(operation.placement?.kind === "save-to-case" &&
			((entry.preparedRename !== undefined &&
				operation.placement.noRenameGuard) ||
				operation.placement.createScalars?.rawName === true ||
				operation.placement.createScalars?.noTextGuard === true));
	if (entry.mergesExisting || createdInEnvelope.has(entry.caseId)) {
		// Core and HQ set the type on a create even when its ID already exists.
		if (
			entry.exactCreateId ||
			entry.keyedCreateId ||
			entry.entryNamed ||
			(operation.retype !== undefined &&
				operation.retype !== operation.caseType)
		) {
			await applyRetypeEffect(
				trx,
				host,
				appId,
				{ ...entry, preparedRename: finalName },
				operation.retype ?? operation.caseType,
				device,
			);
		} else if (
			finalName !== undefined ||
			entry.writes.some((write) =>
				isDeviceOnlySavedCaseUpdateProperty(write.property),
			) ||
			Object.keys(scalars).length > 0 ||
			Object.keys(patch).length > 0
		) {
			await noteDeviceExternalId(trx, host, appId, entry.caseId, part, device);
			await host.updateCase(
				trx,
				{
					appId,
					caseId: entry.caseId,
					attribution: entry.attribution,
					submittedCaseType: entry.submittedCaseType,
					...neutral,
					...(allowsNativeName && { allowBlankName: true as const }),
					...(keepNameText && { keepNameText: true as const }),
					patch: {
						...(finalName === undefined
							? {}
							: { case_name: receivedCaseDatetimeText(finalName) }),
						...scalars,
						...(Object.keys(patch).length > 0 ? { properties: patch } : {}),
					},
				},
				part.copiedCaseLeaves,
			);
		}
		if (entry.preparedOwner !== undefined && !entry.omittedCreateOwner) {
			await setOwner(
				trx,
				host,
				appId,
				entry.caseId,
				entry.preparedOwner,
				entry.attribution,
			);
		}
		return;
	}
	if (finalName === undefined) {
		throw new Error(
			compilerBugMessage({
				where: "case-store.submissionEnvelope.applyCreateEffect",
				invariant: `create \`${operation.uuid}\` reached its effect without a prepared name`,
				detail:
					"Resolution prepares every executing create's name (rejecting blank) before any effect; a missing value here is an ordering bug in this module.",
			}),
		);
	}
	// Blank writes on a fresh create simply never mint the key — the
	// two-state collapse (absent reads as blank) every storage write keeps.
	// A fresh case has no external id on the device until its next sync.
	if (part.deviceExternalId !== undefined)
		device.set(
			entry.caseId,
			part.deviceExternalId === "kept" ? null : part.deviceExternalId.explicit,
		);
	await host.insertCase(
		trx,
		{
			appId,
			...neutral,
			seed: {
				caseType: operation.retype ?? operation.caseType,
				caseName: scalars.case_name ?? receivedCaseDatetimeText(finalName),
				...(scalars.external_id === undefined
					? {}
					: { externalId: scalars.external_id }),
				...(scalars.location_id === undefined
					? {}
					: { locationId: scalars.location_id }),
				...(scalars.opened_on !== undefined && { openedOn: scalars.opened_on }),
				properties: patch,
			},
			...((allowsNativeName ||
				(operation.action === "create" && operation.keepNameText)) && {
				allowEmptyName: true as const,
			}),
			...(keepNameText && { keepNameText: true as const }),
			caseId: entry.caseId,
			attribution: entry.attribution,
			...(entry.omittedCreateOwner
				? { ownerId: entry.attribution?.worker ?? host.actingUserId }
				: entry.preparedOwner === undefined
					? {}
					: {
							ownerId: receivedCaseOwner(
								entry.preparedOwner,
								entry.attribution?.worker ?? host.actingUserId,
							),
						}),
			// A case the entry's session names is created with the id the form
			// read. A row already holding it, in any tenant, refuses the whole
			// submission inside this transaction rather than merging; an exact
			// retry of a saved entry replays its receipt before reaching here.
			...(entry.entryNamed || entry.exactCreateId || entry.keyedCreateId
				? {
						caseIdTaken: () => {
							if (entry.exactCreateId || entry.keyedCreateId)
								throw new SubmissionRejectedError({
									kind: "target",
									operationUuid: operation.uuid,
									slot: "target",
									reason: "not-found-or-out-of-scope",
								});
							rejectTakenCaseId(entry.caseId);
						},
					}
				: {}),
		},
		part.copiedCaseLeaves,
	);
	createdInEnvelope.add(entry.caseId);
}

async function applyMutationEffect(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	entry: ResolvedInstance,
	operation: TargetedCaseOperation,
	device: DeviceExternalIds,
): Promise<void> {
	if (operation.retype !== undefined) {
		// A retyping operation applies its writes, rename, and the type
		// change as ONE unit — the wire emits them in a single <update>
		// block that Core/HQ apply together, so the writes are
		// destination-typed and land on the destination-typed row.
		await applyRetypeEffect(trx, host, appId, entry, operation.retype, device);
	} else {
		const part = partitionWrites(entry.writes);
		const { patch, scalars } = part;
		await noteDeviceExternalId(trx, host, appId, entry.caseId, part, device);
		if (
			Object.keys(patch).length > 0 ||
			entry.writes.some((write) =>
				isDeviceOnlySavedCaseUpdateProperty(write.property),
			) ||
			entry.preparedRename !== undefined ||
			Object.keys(scalars).length > 0
		) {
			const savedRename =
				operation.placement?.kind === "save-to-case"
					? operation.placement
					: undefined;
			await host.updateCase(
				trx,
				{
					appId,
					caseId: entry.caseId,
					submittedCaseType: entry.submittedCaseType,
					attribution: entry.attribution,
					...(entry.neutralTextProperties !== undefined && {
						neutralTextProperties: entry.neutralTextProperties,
					}),
					...((entry.instance.envelope.basicOwnNameDay ||
						entry.instance.envelope.advancedWorkerLoad ||
						entry.instance.envelope.nativeUpdateAnswerLeaves ||
						entry.instance.envelope.allowBlankRename ||
						savedRename?.noRenameGuard ||
						scalars.case_name !== undefined) && {
						allowBlankName: true,
					}),
					...((entry.instance.envelope.nativeRenameSource === "answer" ||
						savedRename?.rawRename ||
						scalars.case_name !== undefined) && { keepNameText: true }),
					patch: {
						...(entry.preparedRename === undefined
							? {}
							: { case_name: receivedCaseDatetimeText(entry.preparedRename) }),
						...scalars,
						...(Object.keys(patch).length > 0 ? { properties: patch } : {}),
					},
				},
				part.copiedCaseLeaves,
			);
		}
	}
	if (entry.preparedOwner !== undefined) {
		await setOwner(
			trx,
			host,
			appId,
			entry.caseId,
			entry.preparedOwner,
			entry.attribution,
		);
	}
}

/** A native type update atomically merges the submitted leaves and keeps the
 * existing values. The destination schema validates only leaves being saved. */
async function applyRetypeEffect(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	entry: ResolvedInstance,
	toCaseType: string,
	device: DeviceExternalIds,
	block: "main" | "guard" = "main",
): Promise<void> {
	const operationUuid = entry.instance.envelope.operation.uuid;
	const row = await trx
		.selectFrom("cases as c")
		.select(["c.case_type", "c.properties"])
		.where("c.app_id", "=", appId)
		.where("c.case_id", "=", entry.caseId)
		.where("c.project_id", "=", host.projectId)
		.forUpdate()
		.executeTakeFirst();
	if (row === undefined) throw new CaseNotFoundError(entry.caseId);

	// Two device IDs can address one stored row. The row locked for this
	// update can therefore have a different type from the device snapshot.
	if (
		entry.instance.envelope.operation.action !== "create" &&
		(block === "guard" || entry.instance.envelope.implicitType !== undefined) &&
		(row.case_type === USERCASE_CASE_TYPE) !==
			(toCaseType === USERCASE_CASE_TYPE)
	)
		throw new SubmissionRejectedError({
			kind: "target",
			operationUuid,
			slot: "target",
			reason: "managed-worker-record",
		});

	const part = partitionWrites(block === "main" ? entry.writes : []);
	const { patch, scalars } = part;
	const envelope = block === "main" ? entry.instance.envelope : undefined;
	const requiredOverwrite = envelope?.requiredDateRetypeProperty;
	const overwritten = requiredOverwrite ?? envelope?.optionalDateRetypeProperty;
	if (
		overwritten !== undefined &&
		(!Object.hasOwn(patch, overwritten) ||
			typeof patch[overwritten] !== "string" ||
			(requiredOverwrite !== undefined && patch[overwritten] === ""))
	) {
		throw new SubmissionRejectedError({
			kind: "retype-not-portable",
			operationUuid,
			caseId: entry.caseId,
			toCaseType,
			failures: [
				{
					path: `/${overwritten}`,
					message:
						requiredOverwrite === undefined
							? "The date response was missing from the submission."
							: "The required date was missing.",
				},
			],
		});
	}
	await noteDeviceExternalId(trx, host, appId, entry.caseId, part, device);
	if (Object.keys(patch).length > 0) {
		await host.validateProperties(
			trx,
			{
				appId,
				caseType: toCaseType,
				properties: patch,
				...(entry.neutralTextProperties !== undefined && {
					neutralTextProperties: entry.neutralTextProperties,
				}),
				writtenProperties: patch,
			},
			part.copiedCaseLeaves,
		);
	}
	const fromCaseType = normalizeCaseScalarTextValue(row.case_type);
	const toStoredType = normalizeCaseScalarTextValue(toCaseType);
	const retained = { ...row.properties };
	if (
		fromCaseType !== toStoredType &&
		Object.entries(retained).some(
			([key, value]) => typeof value === "number" && !Object.hasOwn(patch, key),
		)
	) {
		const declarations = await host.readPropertyTypes(trx, appId, [
			fromCaseType,
			toStoredType,
		]);
		for (const [key, value] of Object.entries(retained)) {
			if (typeof value !== "number" || Object.hasOwn(patch, key)) continue;
			const before = declarations[fromCaseType]?.[key];
			const after = declarations[toStoredType]?.[key];
			if (before !== after)
				retained[key] = restoredCasePropertyText(value, before);
		}
	}

	await trx
		.updateTable("cases as c")
		.set({
			case_type: receivedCaseDatetimeText(toCaseType),
			properties: JSON.stringify({ ...retained, ...patch }),
			legacy_time_tags: sql<string>`c.legacy_time_tags - ${Object.keys(patch)}::text[]`,
			...(block === "main" &&
				entry.preparedRename !== undefined && {
					case_name: receivedCaseDatetimeText(entry.preparedRename),
				}),
			...scalars,
			...submittedCaseStamp(host.actingUserId, entry.attribution),
		})
		.where("c.app_id", "=", appId)
		.where("c.case_id", "=", entry.caseId)
		.where("c.project_id", "=", host.projectId)
		.execute();
}

/** HQ fills a missing real owner and keeps the greatest modified time. */
export function submittedCaseStamp(
	worker: string,
	attribution?: SubmittedCaseAttribution,
) {
	const attributedWorker = attribution?.worker ?? worker;
	return {
		owner_id: sql<string>`coalesce(nullif(c.owner_id, ''), ${attributedWorker})`,
		modified_by: attributedWorker,
		opened_by: sql<string>`coalesce(nullif(c.opened_by, ''), ${attributedWorker})`,
		modified_on:
			attribution?.at === undefined
				? sql<Date>`greatest(now(), c.modified_on)`
				: sql<Date>`greatest(${attribution.at}::timestamptz, c.modified_on)`,
	};
}

async function stampModified(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	caseId: string,
	attribution?: SubmittedCaseAttribution,
): Promise<void> {
	await trx
		.updateTable("cases as c")
		.set(submittedCaseStamp(host.actingUserId, attribution))
		.where("c.app_id", "=", appId)
		.where("c.case_id", "=", caseId)
		.where("c.project_id", "=", host.projectId)
		.execute();
}

/** HQ supplies the submitting user when a case update leaves no owner.
 * Core keeps the empty owner in the local case patch until the next restore. */
function receivedCaseOwner(ownerId: string, actingUserId: string): string {
	return receivedCaseDatetimeText(ownerId) || actingUserId;
}

async function setOwner(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	caseId: string,
	ownerId: string,
	attribution?: SubmittedCaseAttribution,
): Promise<void> {
	await trx
		.updateTable("cases as c")
		.set({
			...submittedCaseStamp(host.actingUserId, attribution),
			owner_id: receivedCaseOwner(
				ownerId,
				attribution?.worker ?? host.actingUserId,
			),
		})
		.where("c.app_id", "=", appId)
		.where("c.case_id", "=", caseId)
		.where("c.project_id", "=", host.projectId)
		.execute();
}

/**
 * Identifier-keyed link CRUD, persisting the AUTHORED relationship —
 * the first writer to put a non-`child` value in
 * `case_indices.relationship`. One identifier is one slot per case: a
 * new target replaces the edge; a null target removes it, mirroring
 * the wire where an empty index value removes the link. A `parent`
 * identifier also maintains the denormalized `parent_case_id`, which holds
 * the case's `parent` index alone, as every other writer keeps it
 * (`store.ts::parentColumn`). A search claim's `host` index is written here
 * too (`PostgresCaseStore.claimCases`).
 */
export async function applyLinkEffect(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	caseId: string,
	link: ResolvedLink,
): Promise<void> {
	await replaceCaseIndex(
		trx,
		{ appId, projectId: host.projectId },
		caseId,
		link.identifier,
		link.targetCaseId === null
			? null
			: {
					id: link.targetCaseId,
					caseType: link.targetType,
					relationship: link.relationship,
				},
	);
	if (link.identifier === "parent") {
		await trx
			.updateTable("cases as c")
			.set({ parent_case_id: link.targetCaseId })
			.where("c.app_id", "=", appId)
			.where("c.case_id", "=", caseId)
			.where("c.project_id", "=", host.projectId)
			.execute();
	}
}

// ---------------------------------------------------------------
// Reads of the pre-submission snapshot
// ---------------------------------------------------------------

/** The shared group's and row's presence test uses its emitted source. */
function sharedSourcePresent(
	envelope: ProgramStep,
	property: string,
	request: EvalRequest,
	value: unknown,
): boolean {
	// An answer calculation can already be wrapped as blank here. The
	// source of a numeric calculation, even NaN, always has a string.
	return (
		request.numberCalculation !== undefined ||
		sharedAnswerPresent(envelope, property, request.expression, value)
	);
}

function sharedAnswerPresent(
	envelope: ProgramStep,
	property: string,
	expression: DomainExpression | undefined,
	value: unknown,
): boolean {
	const text = evaluatedText(value);
	return sharedReadsTrimmedText(envelope, property, expression)
		? !blankText(text)
		: text !== "";
}

/** Whether a value is blank once trimmed as Core trims a case scalar. */
function blankText(value: string): boolean {
	const prepared = prepareCaseScalarTextValue(value, "allow");
	return prepared.ok ? prepared.value === "" : false;
}

/**
 * The text a case value holds on a device: a stored string as it is, a
 * number or yes/no as its text, a multiple choice as its space-separated
 * tokens, and an absent value as blank.
 */
function storedText(value: JsonValue | undefined): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "string") return value;
	if (typeof value === "number") return submittedNumberText(value) ?? "";
	if (typeof value === "boolean") return String(value);
	if (Array.isArray(value))
		return value.map((entry) => storedText(entry)).join(" ");
	return JSON.stringify(value);
}

interface StoredCaseValues {
	readonly case_type: string;
	readonly decimalProperties?: readonly string[];
	readonly legacy_time_tags?: Readonly<Record<string, string>>;
	readonly case_id: string;
	readonly owner_id: string | null;
	readonly modified_by?: string | null;
	readonly case_name: string;
	readonly external_id: string | null;
	readonly location_id?: string | null;
	readonly opened_on?: Date | null;
	readonly modified_on?: Date | null;
	readonly deviceLocalModifiedOn?: true;
	readonly saved_case_properties?: Readonly<Record<string, string>>;
	readonly properties: JsonObject;
}

/** Core compares against the child the update names in the opening. */
function caseWriteComparisonValue(
	row: StoredCaseValues,
	property: string,
	zone: string,
): JsonValue | undefined {
	switch (property) {
		case "case_name":
		case "external_id":
		case "location_id":
			return row[property];
		case CASE_OPENED_DAY_PROPERTY:
			return row.opened_on?.toISOString().slice(0, 10);
		case "status":
			return row.saved_case_properties?.status;
		case "last_modified": {
			const timestamp = row.modified_on;
			if (!timestamp) return;
			return (
				row.deviceLocalModifiedOn
					? instantDatetimeValue(timestamp.getTime(), zone)
					: timestamp.toISOString()
			).slice(0, 10);
		}
		default:
			return row.properties[property];
	}
}

/** One case's values as the pre-submission snapshot holds them. */
async function readStoredCaseValues(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	caseId: string,
): Promise<StoredCaseValues | undefined> {
	const row = await trx
		.selectFrom("cases as c")
		.select([
			"c.case_id",
			"c.case_type",
			"c.owner_id",
			"c.modified_by",
			"c.case_name",
			"c.external_id",
			"c.location_id",
			"c.opened_on",
			"c.modified_on",
			"c.saved_case_properties",
			"c.properties",
			"c.legacy_time_tags",
		])
		.where("c.app_id", "=", appId)
		.where("c.project_id", "=", host.projectId)
		.where("c.case_id", "=", caseId)
		.executeTakeFirst();
	return row;
}

/**
 * The case `via`'s indices reach from `caseId` in the pre-submission
 * snapshot, each step the index of that identifier, as CommCare HQ names it
 * (`xform.py::get_case_parent_id_xpath`, one `index/<identifier>` per step).
 * Undefined where a step finds no index, or an index to no case of this app
 * and Project.
 */
function openedAncestorId(
	indices: NonNullable<
		CaseOperationProgram["openingReads"]
	>["cases"]["indices"],
	caseId: string,
	via: CaseWriteVia,
): string | undefined {
	let current = caseId;
	for (const step of via) {
		const edge = indices.find(
			(row) =>
				row.case_id === current &&
				row.identifier === step.identifier &&
				row.depth === 1,
		);
		if (!edge) return undefined;
		current = edge.ancestor_id;
	}
	return current;
}

/** Authorize both signed endpoints before any case effect. A terminal ID
 * remains mandatory when HQ emits its empty update block. */
async function lockParentUserWrite(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	operationUuid: Uuid,
	origin: string,
	types: readonly [string, string],
	opening: CaseOperationProgram["openingReads"],
	currentAccess: RestoreScopeQuery | undefined,
): Promise<string> {
	if (!opening)
		throw new CaptureSubmissionRejectedError(
			"Reopen the form to load the records this case change follows.",
		);
	const reject = (
		reason:
			| "missing-connection"
			| "case-type-mismatch"
			| "not-found-or-out-of-scope",
	): never => {
		throw new SubmissionRejectedError({
			kind: "target",
			operationUuid,
			slot: "target",
			reason,
		});
	};
	const parent = openedAncestorId(opening.cases.indices, origin, [
		{ identifier: "parent" },
	]);
	if (parent === undefined) return reject("missing-connection");
	const terminal = openedAncestorId(opening.cases.indices, parent, [
		{ identifier: "user" },
	]);
	if (terminal === undefined) return reject("missing-connection");
	const ids = [parent, terminal];
	ids.forEach((id, index) => {
		const row = opening.cases.rows.find(
			(row) => row.case_id === id && row.app_id === appId,
		);
		if (!row) reject("not-found-or-out-of-scope");
		else if (normalizeCaseScalarTextValue(row.case_type) !== types[index])
			reject("case-type-mismatch");
	});
	const rows = await loadTargetRows(
		trx,
		host,
		appId,
		{ unheldIds: ids, anyIds: [] },
		currentAccess,
		opening.submittedCaseIds,
		opening.cases.rows,
	);
	ids.forEach((id, index) => {
		const row = rows.get(id);
		if (!row) reject("not-found-or-out-of-scope");
		else if (normalizeCaseScalarTextValue(row.caseType) !== types[index])
			reject("case-type-mismatch");
	});
	return terminal;
}

/** Follow the same ordered index IDs used to build the worker's submitted case block.
 * Each record determines its own type. An edge's cached target type can be stale. */
export function openingLinkedRoute(
	opening: NonNullable<CaseOperationProgram["openingReads"]>,
	appId: string,
	origin: string,
	via: CaseWriteVia,
) {
	const row = (id: string) =>
		opening.cases.rows.find(
			(item) => item.case_id === id && item.app_id === appId,
		);
	let current = row(origin);
	if (!current) return { reason: "not-found-or-out-of-scope" as const };
	const route = [current];
	const edges: (typeof opening.cases.indices)[number][] = [];
	for (const step of via) {
		const id = current.case_id;
		const matches = opening.cases.indices.filter(
			(edge) =>
				edge.depth === 1 &&
				edge.case_id === id &&
				edge.identifier === step.identifier,
		);
		if (matches.length !== 1) return { reason: "missing-connection" as const };
		current = row(matches[0].ancestor_id);
		if (!current) return { reason: "not-found-or-out-of-scope" as const };
		route.push(current);
		edges.push(matches[0]);
	}
	return { route, edges, destination: current };
}

/** Recheck every record on the signed route under the current worker scope. */
async function lockLinkedRecord(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	operationUuid: Uuid,
	writeIndex: number,
	origin: string,
	via: CaseWriteVia,
	opening: CaseOperationProgram["openingReads"],
	currentAccess: RestoreScopeQuery | undefined,
): Promise<SessionAnchor> {
	const reject = (
		reason:
			| "missing-connection"
			| "case-type-mismatch"
			| "not-found-or-out-of-scope",
	): never => {
		throw new SubmissionRejectedError({
			kind: "target",
			operationUuid,
			slot: `write:${writeIndex}`,
			reason,
		});
	};
	if (!opening)
		throw new CaptureSubmissionRejectedError(
			"Reopen the form to load its linked record.",
		);
	const signed = openingLinkedRoute(opening, appId, origin, via);
	if (signed.reason) return reject(signed.reason);
	// A link can reach the worker's own record, as CommCare's case block
	// writes whatever case the restored index names. The route check below
	// admits only the acting worker's open record (`workerRowAvailable`), and
	// the write keeps the worker record's key rules. A linked write to a claim
	// or owner-mapping record stays refused here: Nova does not hold one, as
	// no native walk has shown what CommCare does with it.
	const destinationType = normalizeCaseScalarTextValue(
		signed.destination.case_type,
	);
	if (
		destinationType !== USERCASE_CASE_TYPE &&
		RESERVED_CASE_OPERATION_TYPES.has(destinationType)
	)
		return reject("case-type-mismatch");
	const rows = await loadTargetRows(
		trx,
		host,
		appId,
		{ unheldIds: signed.route.map((item) => item.case_id), anyIds: [] },
		currentAccess,
		opening.submittedCaseIds,
		opening.cases.rows,
	);
	for (const item of signed.route) {
		const current = rows.get(item.case_id);
		if (!current) return reject("not-found-or-out-of-scope");
		if (
			current.caseType !== item.case_type &&
			current.caseType !== receivedCaseDatetimeText(item.case_type)
		)
			return reject("case-type-mismatch");
	}
	// CommCare submits the resolved ID from the worker's open form. A
	// concurrent change to the origin's links does not choose a new case.
	// The physical witness is needed only for a locally spelled case ID
	// that HQ has already coalesced into another row.
	const aliasEdges = signed.edges.flatMap((edge) => {
		const received = rows.get(edge.case_id)?.receivedCaseId;
		if (!received) return [];
		if (!opening.aliasLinks || !Object.hasOwn(opening.aliasLinks, received))
			return reject("missing-connection");
		const held = opening.aliasLinks[received];
		return [
			{
				caseId: received,
				identifier: edge.identifier,
				expected: Object.hasOwn(held, edge.identifier)
					? held[edge.identifier]
					: undefined,
			},
		];
	});
	if (aliasEdges.length > 0) {
		const live = await trx
			.selectFrom("case_indices")
			.select([
				"case_id",
				"ancestor_id",
				"identifier",
				"target_case_type",
				"relationship",
			])
			.where(
				"case_id",
				"in",
				aliasEdges.map(({ caseId }) => caseId),
			)
			.where("depth", "=", 1)
			.execute();
		for (const { caseId, identifier, expected } of aliasEdges) {
			const matches = live.filter(
				(row) => row.case_id === caseId && row.identifier === identifier,
			);
			const actual = matches[0] && aliasLinkDigest(matches[0]);
			if (matches.length > 1 || actual !== expected)
				return reject("missing-connection");
		}
	}
	const destination = rows.get(signed.destination.case_id);
	if (destination === undefined) return reject("not-found-or-out-of-scope");
	return destination;
}

async function ancestorCaseId(
	trx: Transaction<Database>,
	host: SubmissionEnvelopeHost,
	appId: string,
	caseId: string,
	via: CaseWriteVia,
): Promise<string | undefined> {
	let current = caseId;
	for (const step of via) {
		const row = await trx
			.selectFrom("case_indices as i")
			.innerJoin("cases as a", "a.case_id", "i.ancestor_id")
			.select("i.ancestor_id")
			.where("i.case_id", "=", current)
			.where("i.identifier", "=", step.identifier)
			.where("i.depth", "=", 1)
			.where("a.app_id", "=", appId)
			.where("a.project_id", "=", host.projectId)
			.orderBy("i.ancestor_id")
			.limit(1)
			.executeTakeFirst();
		if (row === undefined) return undefined;
		current = row.ancestor_id;
	}
	return current;
}
