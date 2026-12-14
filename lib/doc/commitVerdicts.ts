/**
 * Mutation-commit verdicts — the shared "may this batch commit?"
 * decision every write surface consults BEFORE persisting or
 * dispatching a mutation batch.
 *
 * The generalization of the `identifierVerdicts.ts` pattern from one
 * rule family (field ids) to the whole validator: apply the batch to a
 * candidate doc, run the absolute whole-candidate gate
 * (`lib/commcare/validator/gate.ts::evaluateCommit`), and return a typed verdict.
 * One verdict, every caller — the SA/MCP tool workspace
 * (`lib/agent/workspace/canonicalWorkspace.ts::gateAdmittedBatch`, behind
 * `lib/agent/tools/common.ts::guardedMutate`) and the builder's
 * dispatch hook (`useBlueprintMutations`) consume the same composition, so
 * "rejected here, accepted there" can't drift between surfaces.
 *
 * Semantics live in the validator gate — the gating-class filter is never
 * re-derived here. Absolute/server boundaries evaluate the whole document.
 * The Builder additionally preserves validity by induction for conservatively
 * classified mutation footprints: app-wide and lookup rules plus the complete
 * touched form/module run, while every unclassified edit falls back to the
 * absolute gate. Reducers do not validate; every lifecycle path must prepare
 * and evaluate before accepting a state.
 *
 * Pure — the candidate `nextDoc` is computed via Immer `produce` over
 * the same `applyMutations` reducer every committed batch runs through.
 * Accepting callers commit the candidate itself (the builder's `commitDoc`,
 * the MCP transactional write), so the doc the gate validated IS the doc that
 * lands, at one reducer run per dispatch. Every reducer is deterministic —
 * mutations carry the identities they install rather than minting them on the
 * way past — so re-running would reach the same document; committing the
 * candidate is about doing the work once, not about avoiding a divergence.
 */

import { produce } from "immer";
import { matchModeRunsOnDevice } from "@/lib/commcare/csql/matchModes";
import {
	type CsqlRepresentabilityIssue,
	checkCsqlRepresentability,
} from "@/lib/commcare/csql/representability";
import { walkCsqlOnDeviceNodes } from "@/lib/commcare/csql/runtimeWalk";
import { classifyRelatedCaseSearchExpression } from "@/lib/commcare/suite/case-search/relatedCaseProjection";
import type { ValidationScope } from "@/lib/commcare/validator";
import {
	type ValidationError,
	validationError,
} from "@/lib/commcare/validator/errors";
import { formLogicFinding } from "@/lib/commcare/validator/formLogicFindings";
import {
	type CommitVerdict,
	evaluateBoundary,
	evaluateCommit,
	evaluateCommitAndBoundarySteps,
	evaluateScopedCommit,
} from "@/lib/commcare/validator/gate";
import { validateLookupReferences } from "@/lib/commcare/validator/lookupReferences";
import { lookupTypeIndex } from "@/lib/commcare/validator/lookupTypeContext";
import {
	findOnDeviceDateAddIssue,
	type OnDeviceDateAddIssue,
} from "@/lib/commcare/validator/onDeviceCompatibility";

export { formLogicFinding } from "@/lib/commcare/validator/formLogicFindings";
export { lookupTypeIndex } from "@/lib/commcare/validator/lookupTypeContext";

import { hqOfferedChildCaseTypes } from "@/lib/commcare/hqOfferedChildTypes";
import { emittedModuleKind } from "@/lib/commcare/moduleKind";
import { implicitSharedLookupChange } from "@/lib/commcare/validator/rules/caseOperations";
import {
	CASE_LIST_ORDER_RULES,
	MODULE_RULES,
} from "@/lib/commcare/validator/rules/module";
import { implicitTabMembershipChange } from "@/lib/doc/caseDetailTabMutations";
import {
	type CasePropertyRenamePlan,
	type CasePropertyRenamePlanIssue,
	planCasePropertyRenames,
} from "@/lib/doc/casePropertyRenames";
import { deepEqual } from "@/lib/doc/deepEqual";
import { incrementalValidationScope } from "@/lib/doc/incrementalValidationScope";
import {
	type LookupValidationContext,
	PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS,
} from "@/lib/doc/lookupReferences";
import {
	type AdmittedMutationBatch,
	admitMutationBatch,
	concatAdmittedMutationBatches,
	MutationWireCanonicalityError,
} from "@/lib/doc/mutationAdmission";
import {
	type MutationIdentityAdmissionIssue,
	mutationIdentityAdmissionIssue,
} from "@/lib/doc/mutationIdentityAdmission";
import { hasMutationPrevalidation } from "@/lib/doc/mutationPrevalidation";
import {
	type MutationSequenceAdmissionIssue,
	mutationSequenceAdmissionIssue,
} from "@/lib/doc/mutationSequenceAdmission";
import { applyMutations } from "@/lib/doc/mutations";
import { mutationTargetsInvalid } from "@/lib/doc/mutationTargetAdmission";
import {
	openingAssignment,
	openingAssignmentDigest,
} from "@/lib/doc/openingDayAssignment";
import type {
	Mutation,
	MutationRefusal,
	MutationResult,
} from "@/lib/doc/types";
import { offeredChoiceRefusal } from "@/lib/doc/userFacingErrors";
import {
	type BlueprintDoc,
	type CaseOperationWrite,
	type Column,
	MODULE_REFERENCE_SLOTS,
	orderedColumns,
	type Uuid,
	uuidSchema,
} from "@/lib/domain";
import {
	applyCaseWriteMarkFlips,
	type CaseWriteMarkFlip,
	caseWriteMarkFlips,
	openingDayInputs,
	openingDayWriteNeedsMark,
} from "@/lib/domain/caseWriteMark";
import type { ExpressionContext } from "@/lib/domain/expression/context";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import type { Expression, MatchMode } from "@/lib/domain/expression/types";
import { sameCaseWriteKey } from "@/lib/domain/forms";
import type { Platform, PlatformFeatureId } from "@/lib/domain/platforms";
import { CASE_OPENED_DAY_PROPERTY } from "@/lib/domain/standardCaseProperties";

/** Where a refused edit names a platform the app runs on: the checker's
 * `CheckError.platform`, which a picker turns into its picker line. */
export interface EditPlatformRefusal {
	readonly feature: PlatformFeatureId;
	readonly platform: Platform;
}

export type PredicateEditVerdict =
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly reason: string;
			/** Present when a declared platform refuses the candidate
			 * (`arm-unavailable`, reason `platform-unavailable`), whichever of
			 * its errors says so: the gate keeps no stored use a declared
			 * platform lacks, so any such error is the candidate's own. */
			readonly platform?: EditPlatformRefusal;
	  };

function predicateEditIssueReason(issue: CsqlRepresentabilityIssue): string {
	if (issue.reason === "case-property-on-value-side") {
		return "This condition already uses case information. Choose a value, search answer, app information, user information, or a calculation instead.";
	}
	if (issue.reason === "comparison-needs-case-property") {
		return "Choose case information for one side of this condition.";
	}
	return issue.message;
}

function dateAddEditIssueReason(issue: OnDeviceDateAddIssue): string {
	return issue.reason === "datetime-base"
		? "Date and time calculations aren't available here because the time would be lost. Use a whole date or choose another calculation."
		: "Month and year calculations aren't available here. Use seconds, minutes, hours, days, or weeks.";
}

function caseSearchDateAddIssue(
	predicate: Expression,
	context: ExpressionContext,
): OnDeviceDateAddIssue | undefined {
	let issue: OnDeviceDateAddIssue | undefined;
	walkCsqlOnDeviceNodes(predicate, context, {
		visitExpression(expression, lexicalContext) {
			if (issue === undefined) {
				issue = findOnDeviceDateAddIssue(expression, lexicalContext);
			}
		},
	});
	return issue;
}

/** One actual-slot verdict for every expression editor. */
export function expressionEditVerdict(
	candidate: Expression,
	context: ExpressionContext,
): PredicateEditVerdict {
	const checked = checkExpression(candidate, context);
	if (checked.errors.length > 0) {
		const first = checked.errors[0];
		const platform = checked.errors.find(
			(error) => error.platform !== undefined,
		)?.platform;
		return {
			ok: false,
			reason: formLogicFinding(first, context, candidate).message,
			...(platform !== undefined && {
				platform: {
					feature: platform.feature,
					platform: platform.platform,
				},
			}),
		};
	}
	const targets = context.profile.targets;
	const remote = targets.has("CS");
	const device = targets.has("XF") || targets.has("SU");
	if (remote && context.profile.expectation.kind === "condition") {
		const issue = checkCsqlRepresentability(candidate, context)[0];
		if (issue !== undefined)
			return { ok: false, reason: predicateEditIssueReason(issue) };
	}
	const projection =
		(remote || context.runsOnSearchResults) &&
		(context.slot.slot === "case_list_column_expression" ||
			context.slot.slot === "case_list_mapping_condition" ||
			context.slot.slot === "case_list_sort_expression")
			? classifyRelatedCaseSearchExpression(candidate, context)
			: undefined;
	if (projection?.kind === "unsupported") {
		return {
			ok: false,
			reason: projection.reached
				? "Search can't supply whichever case a link reaches, of any type. You can read the parent through a link this app declares, or build the calculation from this case."
				: "Search can show one parent property by itself, but it can't use other related-case information in this calculated item. Choose the parent property by itself, or build the calculation from this case.",
		};
	}
	const dateIssue = device
		? findOnDeviceDateAddIssue(candidate, context)
		: remote
			? caseSearchDateAddIssue(candidate, context)
			: undefined;
	return dateIssue === undefined
		? { ok: true }
		: { ok: false, reason: dateAddEditIssueReason(dateIssue) };
}

/**
 * Whether CommCare's own evaluator implements `mode`, for a slot that runs
 * on the device rather than as a remote case-search query.
 *
 * The builder asks the same question the on-device emitter and the two
 * portability rules ask, through this boundary rather than by restating a
 * CommCare fact in React code — the mode table lives once, at
 * `lib/commcare/csql/matchModes.ts`. A picker needs it because the
 * refusal is otherwise invisible until commit: the three case-search modes
 * type-check perfectly, so nothing short of the wire dialect knows they
 * cannot run.
 */
export function matchModeAvailableOnDevice(mode: MatchMode): boolean {
	return matchModeRunsOnDevice(mode);
}

/** Absolute validator projection for the case-list workspace. Running the
 * actual module rules keeps that status aligned
 * with every type, wire, and on-device constraint without recreating their
 * private walkers in React code. */
/**
 * Every registry slot that lives on a search input, so a lookup or
 * expression finding on any of them marks Search broken. Read from the
 * registry rather than spelled by hand: the registry grows (options,
 * required conditions, validation rules, hidden values) and a hand-written
 * set silently misses the new ones, leaving the workspace clean while the
 * export boundary refuses.
 */
const SEARCH_INPUT_REGISTRY_SLOTS: ReadonlySet<string> = new Set(
	MODULE_REFERENCE_SLOTS.filter((entry) =>
		entry.path.startsWith("caseListConfig.searchInputs["),
	).map((entry) => entry.slot),
);

export interface CaseWorkspaceBoundaryVerdicts {
	readonly filterBroken: boolean;
	readonly searchInputsBroken: boolean;
	readonly searchButtonConditionBroken: boolean;
	readonly excludedOwnerIdsBroken: boolean;
	readonly brokenColumnUuids: readonly Uuid[];
}

const CLEAN_CASE_WORKSPACE_BOUNDARY: CaseWorkspaceBoundaryVerdicts = {
	filterBroken: false,
	searchInputsBroken: false,
	searchButtonConditionBroken: false,
	excludedOwnerIdsBroken: false,
	brokenColumnUuids: [],
};

const CASE_WORKSPACE_VERDICT_CACHE = new WeakMap<
	BlueprintDoc,
	Map<LookupValidationContext, Map<Uuid, CaseWorkspaceBoundaryVerdicts>>
>();

/** Run the same module-rule inventory as the commit/export boundary and retain
 * only findings owned by a case-workspace AST slot.
 *
 * The client workspace supplies its current rows-free Project definition
 * snapshot, matching the definition context used by its expression editors.
 *
 * Memoized per (doc reference, lookup-context identity, module uuid) — the
 * `validationContextFor` discipline. The inventory includes expensive rules
 * (CSQL representability) and the workspace hook re-runs its selector on every
 * doc-store notification; every committed batch produces a fresh doc
 * reference, while a changed lookup snapshot has a fresh context identity. */
export function caseWorkspaceBoundaryVerdicts(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	lookupContext: LookupValidationContext,
): CaseWorkspaceBoundaryVerdicts {
	const mod = doc.modules[moduleUuid];
	if (mod === undefined) return CLEAN_CASE_WORKSPACE_BOUNDARY;

	const cachedPerContext = CASE_WORKSPACE_VERDICT_CACHE.get(doc);
	const cachedPerModule = cachedPerContext?.get(lookupContext);
	const cached = cachedPerModule?.get(moduleUuid);
	if (cached !== undefined) return cached;

	let filterBroken = false;
	let searchInputsBroken = false;
	let searchButtonConditionBroken = false;
	let excludedOwnerIdsBroken = false;
	const brokenColumnUuids = new Set<Uuid>();

	const lookupTables = lookupTypeIndex(lookupContext);
	const findings = MODULE_RULES.flatMap((rule) =>
		rule(mod, moduleUuid, doc, lookupTables),
	);
	findings.push(
		...validateLookupReferences(
			doc,
			lookupContext,
			PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS,
		).filter((finding) => finding.location.moduleUuid === moduleUuid),
	);

	for (const finding of findings) {
		const slot =
			typeof finding.details?.slot === "string"
				? finding.details.slot
				: undefined;
		const registrySlot = finding.details?.registrySlot;
		if (
			slot === "caseListConfig.filter" ||
			registrySlot === "case_list_filter" ||
			slot === "caseListConfig.searchCondition" ||
			registrySlot === "case_search_filter"
		) {
			filterBroken = true;
			continue;
		}
		if (
			slot?.startsWith("caseListConfig.searchInputs[") === true ||
			(registrySlot !== undefined &&
				SEARCH_INPUT_REGISTRY_SLOTS.has(registrySlot))
		) {
			searchInputsBroken = true;
			continue;
		}
		if (
			slot === "caseSearchConfig.searchButtonDisplayCondition" ||
			registrySlot === "search_button_display_condition"
		) {
			searchButtonConditionBroken = true;
			continue;
		}
		if (
			slot === "caseSearchConfig.excludedOwnerIds" ||
			registrySlot === "excluded_owner_ids"
		) {
			excludedOwnerIdsBroken = true;
			continue;
		}
		if (
			slot?.startsWith("caseListConfig.columns[") !== true &&
			registrySlot !== "case_list_column_expression"
		) {
			continue;
		}
		const columnUuid =
			finding.details?.columnUuid ?? finding.details?.carrierUuid;
		const parsedColumnUuid = uuidSchema.safeParse(columnUuid);
		if (parsedColumnUuid.success) brokenColumnUuids.add(parsedColumnUuid.data);
	}

	const verdicts: CaseWorkspaceBoundaryVerdicts = {
		filterBroken,
		searchInputsBroken,
		searchButtonConditionBroken,
		excludedOwnerIdsBroken,
		brokenColumnUuids: [...brokenColumnUuids],
	};
	const perContext =
		cachedPerContext ??
		new Map<
			LookupValidationContext,
			Map<Uuid, CaseWorkspaceBoundaryVerdicts>
		>();
	if (cachedPerContext === undefined) {
		CASE_WORKSPACE_VERDICT_CACHE.set(doc, perContext);
	}
	const perModule =
		cachedPerModule ?? new Map<Uuid, CaseWorkspaceBoundaryVerdicts>();
	if (cachedPerModule === undefined) {
		perContext.set(lookupContext, perModule);
	}
	perModule.set(moduleUuid, verdicts);
	return verdicts;
}

/**
 * Why Default order's Add menu withholds a choice, or `undefined` when the
 * list may take it.
 *
 * `column` is the choice's column carrying the rule it would take: a stored
 * column, replaced in place, or a new one, appended to `columns`,
 * `listColumnOrder` and `detailColumnOrder`, where
 * `lib/doc/caseListColumnMutations.ts::columnSnapshotBatchMutations` puts it.
 * Default order commits a new rule after every rule the list holds and
 * numbers each rule by its place, so the list is built the same way before
 * the gate's own order rules (`CASE_LIST_ORDER_RULES`) run over it. Those
 * rules read one module's list against the app's case types, which the
 * choice leaves as they are, so they run over the current document with the
 * candidate module, cheaply enough for every choice of a menu.
 *
 * The line is the finding's builder line (`offeredChoiceRefusal`), which is
 * also what a refused commit of the same choice says.
 */
export function caseListOrderChoiceRefusal(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	column: Column,
): string | undefined {
	const mod = doc.modules[moduleUuid];
	const config = mod?.caseListConfig;
	if (mod === undefined || config === undefined || column.sort === undefined) {
		return undefined;
	}
	const stored = config.columns.some(
		(candidate) => candidate.uuid === column.uuid,
	);
	const rulesBefore = orderedColumns(config, "list")
		.filter(
			(candidate) =>
				candidate.sort !== undefined && candidate.uuid !== column.uuid,
		)
		.map((candidate, index) => ({ candidate, index }))
		.sort(
			(a, b) =>
				(a.candidate.sort?.priority ?? 0) - (b.candidate.sort?.priority ?? 0) ||
				a.index - b.index,
		);
	const priorityByUuid = new Map<Uuid, number>(
		rulesBefore.map(({ candidate }, priority) => [candidate.uuid, priority]),
	);
	priorityByUuid.set(column.uuid, rulesBefore.length);
	const placed = stored
		? config.columns.map((candidate) =>
				candidate.uuid === column.uuid ? column : candidate,
			)
		: [...config.columns, column];
	const columns = placed.map((candidate): Column => {
		const priority = priorityByUuid.get(candidate.uuid);
		if (candidate.sort === undefined || priority === undefined) {
			return candidate;
		}
		return { ...candidate, sort: { ...candidate.sort, priority } } as Column;
	});
	const candidateModule = {
		...mod,
		caseListConfig: {
			...config,
			columns,
			listColumnOrder: stored
				? config.listColumnOrder
				: [...config.listColumnOrder, column.uuid],
			detailColumnOrder: stored
				? config.detailColumnOrder
				: [...config.detailColumnOrder, column.uuid],
		},
	};
	const findings = CASE_LIST_ORDER_RULES.flatMap((rule) =>
		rule(candidateModule, moduleUuid, doc),
	);
	return findings.length === 0 ? undefined : offeredChoiceRefusal(findings);
}

/**
 * The verdict shape every commit surface consumes. `nextDoc` is always
 * present: an accepting caller commits/persists it; a rejecting caller
 * discards it and renders the candidate's findings (each carries the
 * validator's person-to-person `message`). The accepting arm also
 * carries the reducers' per-mutation `results` (rename/move metadata)
 * from the candidate run, so a caller that commits `nextDoc` directly
 * never needs a second reducer pass to recover them.
 */
export type MutationCommitVerdict =
	| {
			ok: true;
			nextDoc: BlueprintDoc;
			results: MutationResult[];
			mutations: AdmittedMutationBatch;
			prepared: PreparedMutationCandidate;
	  }
	| { ok: false; nextDoc: BlueprintDoc; findings: ValidationError[] };

/** A verdict that refuses its candidate. */
export type RefusedCommitVerdict = Extract<
	MutationCommitVerdict,
	{ readonly ok: false }
>;

/**
 * Candidate prepared exactly once for one commit attempt. Evaluation consumes
 * the candidate doc and reducer results; it has no mutation batch to re-apply
 * and therefore cannot invoke the reducer.
 */
export interface PreparedMutationCandidate {
	readonly mutations: AdmittedMutationBatch;
	readonly nextDoc: BlueprintDoc;
	readonly results: MutationResult[];
	/** Forms with a held write the reducer could not type without the Project. */
	readonly pendingCaseWrites?: {
		readonly before: BlueprintDoc;
		readonly forms: ReadonlySet<Uuid>;
		readonly implicitClears?: ReadonlyMap<Uuid, readonly CaseWriteMarkFlip[]>;
	};
	/** The suffix added when the gate finished the Project-dependent writes. */
	readonly caseWritePatches?: AdmittedMutationBatch;
	readonly openingDayIssue?: ValidationError;
	readonly detailTabMoveIssue?: Uuid;
	readonly sharedLookupIssue?: ValidationError;
	readonly identityAdmissionIssue?: MutationIdentityAdmissionIssue;
	readonly sequenceAdmissionIssue?: MutationSequenceAdmissionIssue;
	readonly targetAdmissionIssue?: true;
	readonly renamePlanIssue?: CasePropertyRenamePlanIssue;
	/** The first mutation the reducer refused (`MutationRefusal`): the stored
	 *  shape cannot hold its result, so the batch commits none of it. */
	readonly refusedMutation?: {
		readonly mutationIndex: number;
		readonly refusal: MutationRefusal;
	};
	readonly casePropertyRenamePlan?: CasePropertyRenamePlan;
}

/**
 * The mutation kinds that write one of the app's own scalars and nothing
 * else: no entity, identity, sequence or target. Identity, sequence and
 * target admission each pass them over, so a batch of these alone admits.
 * `__tests__/appScalarAdmission.property.test.ts` holds the three
 * admissions to that over the oracle corpora.
 */
export const APP_SCALAR_MUTATION_KINDS: ReadonlySet<Mutation["kind"]> = new Set(
	["setAppName", "setAppLogo", "setAppSettings", "setConnectRoles"],
);

export function isAppScalarMutation(mutation: Mutation): boolean {
	return (
		APP_SCALAR_MUTATION_KINDS.has(mutation.kind) &&
		(mutation.kind !== "setAppSettings" ||
			(mutation.settings.installationProfile === undefined &&
				mutation.settings.projectSearch === undefined))
	);
}

/**
 * Apply one mutation batch once and retain every value the later verdict and
 * accepting writer need. An authoritative retry prepares again only after it
 * opens a new transaction attempt and reloads that attempt's fresh base doc.
 */
export function prepareMutationCandidate(
	prevDoc: BlueprintDoc,
	mutations: AdmittedMutationBatch,
): PreparedMutationCandidate {
	const steps = prepareMutationCandidateSteps(prevDoc, mutations);
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value;
	}
}

/**
 * `prepareMutationCandidate` a part at a time: it stops after each of the
 * three whole-document admissions, before the batch is applied, until it is
 * resumed, so a caller on a request can let the event loop turn while a
 * construction batch at the bring-in byte cap is prepared. The candidate is
 * `prepareMutationCandidate`'s, which drives this.
 */
export function* prepareMutationCandidateSteps(
	prevDoc: BlueprintDoc,
	mutations: AdmittedMutationBatch,
): Generator<void, PreparedMutationCandidate, void> {
	/* Scalar field patches neither claim identities nor alter sequence
	 * membership. Avoid materializing both whole-document admission indexes for
	 * the Builder's most frequent edit path. Inline option replacement remains
	 * structural because it replaces option identities. */
	const scalarFieldUpdate =
		mutations.length === 1 &&
		mutations[0]?.kind === "updateField" &&
		!("optionsSource" in mutations[0].patch);
	/* An app-level scalar (the app's name, logo, settings or Connect type)
	 * names no entity, claims no identity and moves no sequence, and each
	 * admission passes it over (`APP_SCALAR_MUTATION_KINDS`), so a batch of
	 * them alone skips the three whole-document admission indexes too. */
	const appScalarsOnly =
		mutations.length > 0 && mutations.every(isAppScalarMutation);
	const identityIssue =
		scalarFieldUpdate || appScalarsOnly
			? undefined
			: mutationIdentityAdmissionIssue(prevDoc, mutations);
	if (identityIssue !== undefined) {
		return {
			mutations,
			nextDoc: prevDoc,
			results: [],
			identityAdmissionIssue: identityIssue,
		};
	}
	yield;
	const sequenceIssue =
		scalarFieldUpdate || appScalarsOnly
			? undefined
			: mutationSequenceAdmissionIssue(prevDoc, mutations);
	if (sequenceIssue !== undefined) {
		return {
			mutations,
			nextDoc: prevDoc,
			results: [],
			sequenceAdmissionIssue: sequenceIssue,
		};
	}
	yield;
	if (!appScalarsOnly && mutationTargetsInvalid(prevDoc, mutations)) {
		return {
			mutations,
			nextDoc: prevDoc,
			results: [],
			targetAdmissionIssue: true,
		};
	}
	const renameMutation =
		mutations.length === 1 && mutations[0]?.kind === "renameCaseProperties"
			? mutations[0]
			: undefined;
	const renamePlan =
		renameMutation === undefined
			? undefined
			: planCasePropertyRenames(prevDoc, renameMutation);
	if (renamePlan !== undefined && !renamePlan.ok)
		return {
			mutations,
			nextDoc: prevDoc,
			results: [],
			renamePlanIssue: renamePlan.issue,
		};
	if (mutations.length === 0) {
		return {
			mutations,
			nextDoc: prevDoc,
			results: [],
		};
	}
	yield;

	let results: MutationResult[] = [];
	let pending: Set<Uuid> | undefined;
	let implicitClears: Map<Uuid, CaseWriteMarkFlip[]> | undefined;
	const nextDoc = produce(prevDoc, (draft) => {
		results = applyMutations(draft, mutations, (form, implicit) => {
			pending ??= new Set();
			pending.add(form);
			if (implicit) {
				implicitClears ??= new Map();
				const list = implicitClears.get(form) ?? [];
				list.push(implicit);
				implicitClears.set(form, list);
			}
		});
	});
	const refusedAt = results.findIndex((result) => result !== undefined);
	const refusal = results[refusedAt];
	if (refusal !== undefined)
		return {
			mutations,
			nextDoc: prevDoc,
			results: [],
			refusedMutation: { mutationIndex: refusedAt, refusal },
		};
	for (const mutation of mutations) {
		if (mutation.kind !== "updateForm") continue;
		const patch = mutation.caseOperationPatch;
		if (patch?.operation === "update-write" && patch.openingAssignmentDigest) {
			const assignment = openingAssignment(
				nextDoc,
				mutation.uuid,
				patch.uuid,
				patch.key,
			);
			if (
				!assignment ||
				openingAssignmentDigest(assignment) !== patch.openingAssignmentDigest
			)
				return {
					mutations,
					nextDoc: prevDoc,
					results: [],
					targetAdmissionIssue: true,
				};
		}
		// An operation added whole can introduce a form's first mark without
		// a write patch. Check it here without changing old rows' replay.
		const added = mutation.caseOperationChange;
		if (
			added?.operation === "add" &&
			added.value.writes?.some((write) =>
				markedLookupOpeningDay(nextDoc, write),
			)
		) {
			pending ??= new Set();
			pending.add(mutation.uuid);
		}
	}
	const moveIssue = implicitTabMembershipChange(prevDoc, nextDoc, mutations);
	if (moveIssue)
		return {
			mutations,
			nextDoc: prevDoc,
			results: [],
			detailTabMoveIssue: moveIssue,
		};
	const sharedLookupIssue = implicitSharedLookupChange(prevDoc, nextDoc);
	if (sharedLookupIssue)
		return {
			mutations,
			nextDoc: prevDoc,
			results: [],
			sharedLookupIssue,
		};
	// A previously unmarked Hidden Value could read Text because the
	// document alone did not know its column type. Load and replay it,
	// but judge any new assignment against the Project's definitions.
	for (const form of Object.values(nextDoc.forms)) {
		if (
			prevDoc.forms[form.uuid] === form &&
			prevDoc.fields === nextDoc.fields &&
			prevDoc.fieldOrder === nextDoc.fieldOrder
		)
			continue;
		for (const operation of form.caseOperations ?? []) {
			for (const write of operation.writes ?? []) {
				if (
					write.property !== CASE_OPENED_DAY_PROPERTY ||
					write.reservedName ||
					!openingDayInputs(nextDoc, write.value).indirect
				)
					continue;
				pending ??= new Set();
				pending.add(form.uuid);
			}
		}
	}
	return {
		mutations,
		nextDoc,
		results,
		...(pending !== undefined && {
			pendingCaseWrites: { before: prevDoc, forms: pending, implicitClears },
		}),
		...(renamePlan !== undefined && {
			casePropertyRenamePlan: renamePlan.plan,
		}),
	};
}

function markedLookupOpeningDay(
	doc: BlueprintDoc,
	write: CaseOperationWrite,
): boolean {
	if (!write.reservedName || write.property !== CASE_OPENED_DAY_PROPERTY)
		return false;
	return openingDayInputs(doc, write.value).readsTable;
}

/**
 * Finish only writes that needed Project types. A peer, a history step and
 * the permanent fold all replay without those types. Give them the same
 * decision in an ordinary patch, in the batch that made the mark redundant.
 * Leave unrelated old marks alone: a publish records placements only and
 * a rename stands alone. Neither edits the opening day to read a column.
 */
export function settleLookupCaseWrites(
	prepared: PreparedMutationCandidate,
	lookupContext: LookupValidationContext,
): PreparedMutationCandidate {
	const pending = prepared.pendingCaseWrites;
	if (
		pending === undefined ||
		lookupContext.kind === "unavailable" ||
		prepared.casePropertyRenamePlan !== undefined ||
		prepared.mutations.every(({ kind }) => kind === "holdPlacements")
	)
		return prepared;
	const types = lookupTypeIndex(lookupContext);
	const patches: Mutation[] = [];
	const doc = prepared.nextDoc;
	const restored = new Map<Uuid, CaseWriteMarkFlip[]>();
	for (const form of pending.forms) {
		for (const operation of doc.forms[form]?.caseOperations ?? []) {
			for (const write of operation.writes ?? []) {
				if (
					write.reservedName ||
					write.property !== CASE_OPENED_DAY_PROPERTY ||
					!openingDayInputs(doc, write.value).indirect
				)
					continue;
				const needed = openingDayWriteNeedsMark(
					doc,
					form,
					operation,
					write,
					types,
				);
				if (needed !== false) {
					const implicit = pending.implicitClears
						?.get(form)
						?.find(
							(one) =>
								one.operation === operation.uuid &&
								sameCaseWriteKey(one.key, write),
						);
					if (implicit) {
						// Only a previously marked answer can have an implicit
						// clear. Keep its exception under the Project's types.
						const list = restored.get(form) ?? [];
						list.push({ ...implicit, held: needed ? "lookup" : true });
						restored.set(form, list);
						continue;
					}
					// The structural check reports a missing table or column.
					if (needed === undefined) continue;
					const oldOperation = pending.before.forms[form]?.caseOperations?.find(
						(op) => op.uuid === operation.uuid,
					);
					const prior = oldOperation?.writes?.find((candidate) =>
						sameCaseWriteKey(candidate, write),
					);
					if (
						oldOperation &&
						prior &&
						!prior.reservedName &&
						deepEqual(
							openingAssignment(pending.before, form, operation.uuid, write),
							openingAssignment(doc, form, operation.uuid, write),
						) &&
						openingDayWriteNeedsMark(
							pending.before,
							form,
							oldOperation,
							prior,
							types,
						)
					)
						continue;
					return {
						...prepared,
						openingDayIssue: validationError(
							"CASE_OPERATION_EXPRESSION_TYPE",
							"form",
							"Date opened needs a date. You can choose a date column for the Hidden Value.",
							{ formUuid: form },
							{
								operationUuid: operation.uuid,
								property: write.property,
								reason: "opening-day-column",
							},
						),
					};
				}
			}
		}
	}
	const nextDoc = produce(doc, (draft) => {
		for (const form of pending.forms) {
			const flips = caseWriteMarkFlips(doc, form, () => false, types);
			if (flips.length === 0 && !restored.has(form)) continue;
			const prior = caseWriteMarkFlips(
				pending.before,
				form,
				() => false,
				types,
			);
			const changed = flips.filter(({ operation, key, held }) => {
				// Undo restores the value like any other edit. The Project
				// definitions decide whether it still needs the old mark.
				return (
					!deepEqual(
						openingAssignment(pending.before, form, operation, key),
						openingAssignment(doc, form, operation, key),
					) ||
					!prior.some(
						(old) =>
							old.operation === operation &&
							old.held === held &&
							sameCaseWriteKey(old.key, key),
					)
				);
			});
			changed.push(...(restored.get(form) ?? []));
			if (changed.length === 0) continue;
			applyCaseWriteMarkFlips(draft.forms[form]?.caseOperations, changed);
			for (const { operation, key, held } of changed)
				patches.push({
					kind: "updateForm",
					uuid: form,
					patch: {},
					caseOperationPatch: {
						operation: "update-write",
						uuid: operation,
						key,
						patch: { reservedName: held || null },
					},
				});
		}
	});
	if (patches.length === 0) return prepared;
	const { pendingCaseWrites: _pending, ...settled } = prepared;
	const caseWritePatches = admitMutationBatch(patches);
	return {
		...settled,
		nextDoc,
		caseWritePatches,
		mutations: concatAdmittedMutationBatches(
			prepared.mutations,
			caseWritePatches,
		),
		results: [...prepared.results, ...patches.map(() => undefined)],
	};
}

/**
 * Whether preparation stopped at an admission issue — an identity collision,
 * a stale sequence anchor, an invalid target, or an unplannable rename. Such a
 * candidate's verdict is that admission finding alone: the evaluator returns
 * it before consulting the validator or the lookup context, so a caller that
 * would otherwise pay for a Project definition read can skip it.
 */
export function preparedCandidateHasAdmissionIssue(
	prepared: PreparedMutationCandidate,
): boolean {
	return (
		prepared.detailTabMoveIssue !== undefined ||
		prepared.sharedLookupIssue !== undefined ||
		prepared.identityAdmissionIssue !== undefined ||
		prepared.sequenceAdmissionIssue !== undefined ||
		prepared.targetAdmissionIssue === true ||
		prepared.renamePlanIssue !== undefined ||
		prepared.refusedMutation !== undefined
	);
}

/**
 * Evaluate a prepared candidate without applying its mutations again. With no
 * explicit scope this is the absolute gate; a supplied scope is a dependency
 * footprint already proven by the Builder classifier.
 */
export function evaluatePreparedMutationCandidate(
	prepared: PreparedMutationCandidate,
	lookupContext: LookupValidationContext,
	options?: { readonly validationScope?: ValidationScope },
): MutationCommitVerdict {
	const admission = admissionIssueVerdict(prepared);
	if (admission !== undefined) return admission;
	const settled = settleLookupCaseWrites(prepared, lookupContext);
	const verdict =
		options?.validationScope === undefined ||
		settled.caseWritePatches !== undefined
			? evaluateCommit({
					nextDoc: settled.nextDoc,
					lookupContext,
				})
			: evaluateScopedCommit({
					nextDoc: prepared.nextDoc,
					lookupContext,
					scope: options.validationScope,
				});
	return candidateVerdict(settled, verdict);
}

/** The verdict of a candidate whose preparation stopped at an admission issue
 *  (`preparedCandidateHasAdmissionIssue`): that issue's finding alone. */
function admissionIssueVerdict(
	prepared: PreparedMutationCandidate,
): RefusedCommitVerdict | undefined {
	if (prepared.sharedLookupIssue)
		return {
			ok: false,
			nextDoc: prepared.nextDoc,
			findings: [prepared.sharedLookupIssue],
		};
	if (prepared.detailTabMoveIssue)
		return {
			ok: false,
			nextDoc: prepared.nextDoc,
			findings: [
				validationError(
					"CASE_DETAIL_TAB_MOVE_NEEDS_GROUP",
					"module",
					"This move would change which tab shows a field. Open Edit tabs to choose where it belongs.",
					{ moduleUuid: prepared.detailTabMoveIssue },
				),
			],
		};
	if (prepared.identityAdmissionIssue !== undefined) {
		const issue = prepared.identityAdmissionIssue;
		return {
			ok: false,
			nextDoc: prepared.nextDoc,
			findings: [
				validationError(
					"MUTATION_IDENTITY_COLLISION",
					"app",
					`This change tried to create a ${issue.incomingKind} with identity "${issue.uuid}", but that identity already belongs to a ${issue.existingKind}. Every authored app object must have its own stable identity.`,
					{},
					{
						mutationIndex: String(issue.mutationIndex),
						mutationKind: issue.mutationKind,
						entityUuid: issue.uuid,
						existingKind: issue.existingKind,
						incomingKind: issue.incomingKind,
					},
				),
			],
		};
	}
	if (prepared.sequenceAdmissionIssue !== undefined) {
		const issue = prepared.sequenceAdmissionIssue;
		return {
			ok: false,
			nextDoc: prepared.nextDoc,
			findings: [
				validationError(
					"MUTATION_SEQUENCE_ANCHOR_INVALID",
					"app",
					`This change tried to place an item after "${issue.anchor}", but that neighbor is not in ${issue.collection}. Reload the latest app and choose a current neighbor.`,
					{},
					{
						mutationIndex: String(issue.mutationIndex),
						mutationKind: issue.mutationKind,
						collection: issue.collection,
						anchor: issue.anchor,
					},
				),
			],
		};
	}
	if (prepared.targetAdmissionIssue === true) {
		return {
			ok: false,
			nextDoc: prepared.nextDoc,
			findings: [
				validationError(
					"MUTATION_TARGET_INVALID",
					"app",
					"This change refers to a target whose identity, kind, scope, action, or collection membership is not valid in the current app.",
					{},
				),
			],
		};
	}
	if (prepared.refusedMutation !== undefined) {
		const { mutationIndex, refusal } = prepared.refusedMutation;
		return {
			ok: false,
			nextDoc: prepared.nextDoc,
			findings: [
				refusal.refused === "case-operation-incomplete"
					? validationError(
							"MUTATION_CASE_OPERATION_INCOMPLETE",
							"form",
							"That edit would leave a case change without something its action needs, so nothing was saved. Open the case change, check its action and target, and make the edit again.",
							{ formUuid: refusal.formUuid },
							{
								mutationIndex: String(mutationIndex),
								operationUuid: refusal.operationUuid,
							},
						)
					: validationError(
							"MUTATION_FIELD_PATCH_INVALID",
							"field",
							"That edit gives a question a value its kind can't hold, so nothing was saved. Open the question, check the value you changed, and make the edit again.",
							{ fieldUuid: refusal.fieldUuid },
							{ mutationIndex: String(mutationIndex) },
						),
			],
		};
	}
	if (prepared.renamePlanIssue !== undefined) {
		const issue = prepared.renamePlanIssue;
		return {
			ok: false,
			nextDoc: prepared.nextDoc,
			findings: [
				validationError(
					"MUTATION_CASE_PROPERTY_RENAME_INVALID",
					"app",
					"This change does not define one lossless case-property rename for the batch.",
					{},
					{
						mutationIndex: String(issue.mutationIndex),
						renameIndex: String(issue.renameIndex),
						caseType: issue.caseType,
						from: issue.from,
						to: issue.to,
						reason: issue.reason,
					},
				),
			],
		};
	}

	return undefined;
}

/** A candidate's verdict from the gate's verdict over its document. */
function candidateVerdict(
	prepared: PreparedMutationCandidate,
	verdict: CommitVerdict,
): MutationCommitVerdict {
	if (prepared.openingDayIssue)
		return {
			ok: false,
			nextDoc: prepared.nextDoc,
			findings: [prepared.openingDayIssue],
		};
	return verdict.ok
		? {
				ok: true,
				nextDoc: prepared.nextDoc,
				results: prepared.results,
				mutations: prepared.mutations,
				prepared,
			}
		: {
				ok: false,
				nextDoc: prepared.nextDoc,
				findings: verdict.findings,
			};
}

/**
 * Gate one mutation batch against the doc it would apply to. Empty batches
 * still validate the unchanged candidate, so no lifecycle path can preserve
 * an invalid document by doing nothing.
 */
export function mutationCommitVerdict(
	prevDoc: BlueprintDoc,
	mutations: unknown,
	lookupContext: LookupValidationContext,
): MutationCommitVerdict {
	const steps = mutationCommitVerdictSteps(prevDoc, mutations, lookupContext);
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value.verdict;
	}
}

/** `mutationCommitVerdictSteps`' answer: the verdict and, where it admits the
 *  candidate, the candidate's export readiness. */
export type SteppedCommitVerdict =
	| {
			readonly verdict: Extract<MutationCommitVerdict, { readonly ok: true }>;
			readonly readiness: (
				mediaAssets: Parameters<typeof evaluateBoundary>[1],
			) => ValidationError[];
	  }
	| { readonly verdict: RefusedCommitVerdict };

/**
 * `mutationCommitVerdict` a part at a time: it stops after admission, after
 * the candidate is applied and between the parts of its validation
 * (`runner.ts::structuralValidationSteps`), until it is resumed, so a caller on a
 * request can let the event loop turn between the parts of a large batch's
 * verdict (an app brought in from CommCare HQ is born through one). The
 * parts and the verdict are `mutationCommitVerdict`'s, which drives this.
 *
 * Where the verdict admits the candidate, `readiness` is
 * `exportReadinessFindings` of its document, read from the validator run the
 * verdict made rather than a second one.
 */
export function* mutationCommitVerdictSteps(
	prevDoc: BlueprintDoc,
	mutations: unknown,
	lookupContext: LookupValidationContext,
): Generator<void, SteppedCommitVerdict, void> {
	let admitted: AdmittedMutationBatch;
	try {
		admitted = admitMutationBatch(mutations);
	} catch (error) {
		if (!(error instanceof MutationWireCanonicalityError)) throw error;
		return { verdict: mutationWireCanonicalityRejection(prevDoc, error) };
	}
	yield;
	const prepared = yield* prepareMutationCandidateSteps(prevDoc, admitted);
	yield;
	return yield* evaluatePreparedMutationCandidateSteps(prepared, lookupContext);
}

/**
 * `mutationCommitVerdictSteps` from a candidate already prepared: the
 * admission issue preparation stopped at, else the absolute gate over the
 * candidate's document, a part at a time, with the candidate's export
 * readiness where the gate admits it.
 */
export function* evaluatePreparedMutationCandidateSteps(
	prepared: PreparedMutationCandidate,
	lookupContext: LookupValidationContext,
): Generator<void, SteppedCommitVerdict, void> {
	const admission = admissionIssueVerdict(prepared);
	if (admission !== undefined) return { verdict: admission };
	const settled = settleLookupCaseWrites(prepared, lookupContext);
	const { verdict, boundary } = yield* evaluateCommitAndBoundarySteps({
		nextDoc: settled.nextDoc,
		lookupContext,
	});
	const candidate = candidateVerdict(settled, verdict);
	return candidate.ok
		? { verdict: candidate, readiness: boundary }
		: { verdict: candidate };
}

/**
 * Builder gate with an exact off-thread proof fast path.
 *
 * A control may evaluate its exact full candidate before the author commits
 * it. Reuse that success only while the live document and lookup context are
 * the identical snapshots registered with the proof. Wire, identity,
 * sequence, target, and rename admission still run on the main thread; any
 * different batch, changed snapshot, or stale proof uses the ordinary
 * absolute gate.
 */
export function mutationCommitVerdictWithPrevalidation(
	prevDoc: BlueprintDoc,
	mutations: unknown,
	lookupContext: LookupValidationContext,
): MutationCommitVerdict {
	let admitted: AdmittedMutationBatch;
	try {
		admitted = admitMutationBatch(mutations);
	} catch (error) {
		if (!(error instanceof MutationWireCanonicalityError)) throw error;
		return mutationWireCanonicalityRejection(prevDoc, error);
	}
	return preparedCommitVerdictWithPrevalidation(
		prevDoc,
		prepareMutationCandidate(prevDoc, admitted),
		lookupContext,
	);
}

/**
 * Whether some menu the two documents share is emitted as another kind in
 * `nextDoc`, ordinary or advanced. A menu's kind decides where each of its
 * forms keeps its case changes and the session values every link into it
 * reads, so a batch that changes one takes the whole-document gate whatever
 * its footprint (`incrementalValidationScope.ts`).
 */
function menuKindsChanged(
	prevDoc: BlueprintDoc,
	nextDoc: BlueprintDoc,
): boolean {
	if (prevDoc === nextDoc) return false;
	return nextDoc.moduleOrder.some(
		(moduleUuid) =>
			Object.hasOwn(prevDoc.modules, moduleUuid) &&
			emittedModuleKind(prevDoc, moduleUuid) !==
				emittedModuleKind(nextDoc, moduleUuid),
	);
}

/**
 * `mutationCommitVerdictWithPrevalidation` over a candidate the caller has
 * already prepared from `prevDoc` (the identity-move planner prepares one),
 * so the batch is never applied twice.
 */
export function preparedCommitVerdictWithPrevalidation(
	prevDoc: BlueprintDoc,
	prepared: PreparedMutationCandidate,
	lookupContext: LookupValidationContext,
): MutationCommitVerdict {
	const admitted = prepared.mutations;
	const prevalidated = hasMutationPrevalidation(
		prevDoc,
		lookupContext,
		admitted,
	);
	if (preparedCandidateHasAdmissionIssue(prepared)) {
		// This returns the exact admission finding before reaching evaluateCommit.
		return evaluatePreparedMutationCandidate(prepared, lookupContext);
	}
	if (prevalidated) {
		const settled = settleLookupCaseWrites(prepared, lookupContext);
		if (settled.openingDayIssue)
			return {
				ok: false,
				nextDoc: settled.nextDoc,
				findings: [settled.openingDayIssue],
			};
		return {
			ok: true,
			nextDoc: settled.nextDoc,
			results: settled.results,
			mutations: settled.mutations,
			prepared: settled,
		};
	}
	const footprint = incrementalValidationScope(
		prevDoc,
		admitted,
		prepared.nextDoc,
	);
	const validationScope =
		footprint !== undefined && menuKindsChanged(prevDoc, prepared.nextDoc)
			? undefined
			: footprint;
	return evaluatePreparedMutationCandidate(prepared, lookupContext, {
		...(validationScope !== undefined && { validationScope }),
	});
}

export function mutationWireCanonicalityRejection(
	prevDoc: BlueprintDoc,
	error: MutationWireCanonicalityError,
): RefusedCommitVerdict {
	return {
		ok: false,
		nextDoc: prevDoc,
		findings: [
			validationError(
				"MUTATION_WIRE_CANONICALITY_INVALID",
				"app",
				"This edit could not be saved because its mutation data was not canonical.",
				{},
				{
					mutationIndex:
						error.details.mutationIndex === null
							? "root"
							: String(error.details.mutationIndex),
					pointer: error.details.pointer,
					reason: error.details.reason,
				},
			),
		],
	};
}

/**
 * The EXPORT-readiness findings for a whole doc — the zero-tolerance bar the
 * compile / upload / export boundary applies.
 *
 * `mutationCommitVerdict` is also absolute: it rejects unless the complete
 * candidate has zero shape, soundness, or completeness findings, including for
 * an empty batch. This separate boundary function exists because export
 * readiness additionally evaluates manifest-gated environment rules. With the
 * supplied manifest, media references are evaluated against the exact external
 * rows (including synthesized built-in icons) the caller proved. The real
 * export path threads the Project's complete external-resource snapshots
 * through `lib/export/boundaryValidation.ts`.
 */
export function exportReadinessFindings(
	doc: BlueprintDoc,
	lookupContext: LookupValidationContext,
	mediaAssets: Parameters<typeof evaluateBoundary>[1] = new Map(),
): ValidationError[] {
	return evaluateBoundary(doc, mediaAssets, lookupContext);
}

/**
 * Compose a rejection's findings into one person-to-person message — the
 * `{ error }` envelope the SA/MCP tool layer returns, and the prose the
 * builder's rejection notice shows. Each finding's `message` is already
 * a self-contained sentence naming what's wrong and where it lives; this
 * adds only the frame: nothing was changed, fix the edit and retry.
 */
export function describeCommitFindings(
	findings: readonly ValidationError[],
): string {
	const lines = findings.map((err) => `- ${err.message}`).join("\n");
	const plural = findings.length === 1 ? "a problem" : "problems";
	return `This change wasn't applied because the resulting app has ${plural}:\n${lines}\nNothing was changed. Fix ${
		findings.length === 1 ? "this problem" : "these problems"
	}, then try again.`;
}

/** The inspector filters display choices against the same per-question rule
 * the commit gate runs. The document boundary owns the platform projection. */
export { fieldDisplayProblem as proposedDisplayProblem } from "@/lib/commcare/xform/readDisplaySettings";

/**
 * The child case types a Details tab of a `caseType` menu can read, as the gate admits them: those
 * a form of a menu of that case type adds as a child case (`hqOfferedChildTypes.ts`), the ones
 * CommCare HQ's Case Detail page keeps. The Builder's tab editor offers exactly these, sorted.
 */
export function detailTabChildTypeChoices(
	doc: BlueprintDoc,
	caseType: string | undefined,
): string {
	return [...hqOfferedChildCaseTypes(doc, caseType)].sort().join("\n");
}
