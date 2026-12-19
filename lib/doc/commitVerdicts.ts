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
 * Pure — the candidate `nextDoc` is the batch applied by the same
 * `appliedBatch` every committed batch runs through.
 * Accepting callers commit the candidate itself (the builder's `commitDoc`,
 * the MCP transactional write), so the doc the gate validated IS the doc that
 * lands, at one reducer run per dispatch. Every reducer is deterministic —
 * mutations carry the identities they install rather than minting them on the
 * way past — so re-running would reach the same document; committing the
 * candidate is about doing the work once, not about avoiding a divergence.
 */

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
export { editorSearchPlacements } from "@/lib/commcare/validator/rules/case-list/caseFormContext";
export { searchFilterKeepsTarget } from "@/lib/commcare/validator/rules/case-list/nativeSearchFilters";

import { hqOfferedChildCaseTypes } from "@/lib/commcare/hqOfferedChildTypes";
import { emittedModuleKind } from "@/lib/commcare/moduleKind";
import { distanceColumnResult } from "@/lib/commcare/validator/rules/case-list/sortPropertyOwnership";
import { implicitSharedLookupChange } from "@/lib/commcare/validator/rules/caseOperations";
import {
	caseListOrderChoiceFinding,
	MODULE_RULES,
} from "@/lib/commcare/validator/rules/module";
import {
	type DetailTabMoveIssue,
	implicitTabMembershipChange,
} from "@/lib/doc/caseDetailTabMutations";
import {
	type CasePropertyRenamePlan,
	type CasePropertyRenamePlanIssue,
	casePropertyRenameMessage,
	planCasePropertyRenames,
} from "@/lib/doc/casePropertyRenames";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import {
	type OpeningDayIssue,
	type PendingCaseWrites,
	pendingLookupWrites,
	settleLookupCaseWrites,
} from "@/lib/doc/lookupCaseWrites";

export { settleLookupCaseWrites } from "@/lib/doc/lookupCaseWrites";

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
	identityAdmissionIndex,
	type MutationIdentityAdmissionIssue,
} from "@/lib/doc/mutationIdentityAdmission";
import { hasMutationPrevalidation } from "@/lib/doc/mutationPrevalidation";
import {
	type MutationSequenceAdmissionIssue,
	sequenceAdmissionIndex,
} from "@/lib/doc/mutationSequenceAdmission";
import { appliedBatch, changesOnlyQuestionText } from "@/lib/doc/mutations";
import {
	type PendingTargets,
	TargetAdmission,
} from "@/lib/doc/mutationTargetAdmission";
import type {
	Mutation,
	MutationRefusal,
	MutationResult,
} from "@/lib/doc/types";
import { missingRegisterForm } from "@/lib/doc/unusedRegisterFiles";
import { offeredChoiceRefusal } from "@/lib/doc/userFacingErrors";
import {
	authoredCasePropertyNameSchema,
	type BlueprintDoc,
	blueprintDocSchema,
	type Column,
	distanceComparisonAdmits,
	MODULE_REFERENCE_SLOTS,
	translatedDistanceProperty,
	type Uuid,
	uuidSchema,
} from "@/lib/domain";
import { documentAnswerBy } from "@/lib/domain/answers";
import type { ExpressionContext } from "@/lib/domain/expression/context";
import {
	ALL_RESOLVED_TYPES,
	checkExpression,
	type NodeType,
	scalarDataType,
} from "@/lib/domain/expression/typeChecker";
import type { Expression, MatchMode } from "@/lib/domain/expression/types";
import {
	type Platform,
	type PlatformFeatureId,
	platformPickerLine,
	unavailablePlatform,
} from "@/lib/domain/platforms";
import {
	type SearchResultPlacement,
	searchResultCalculationCanRun,
	searchResultCalculationNeedsWebApps,
	searchResultNeedsWebApps,
} from "@/lib/domain/searchResultDetail";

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

export type CandidateEditVerdict = (
	candidate: Expression,
	context: ExpressionContext,
	type: NodeType | undefined,
) => PredicateEditVerdict;

const distanceColumnReason =
	"This list orders cases by distance. You can return a location, coordinates or a blank.";

/** A shown translation supplies its labels as the order key. Only a
 * direct property can supply the original location alongside those labels.
 * A hidden field, including a Search Only tile cell, has no display
 * format, so it still orders by the formula. */
export function translatedDistanceBlocked(
	column: Column,
	needsRawField = false,
): boolean {
	return (
		!needsRawField &&
		column.kind === "calculated" &&
		column.texts !== undefined &&
		column.sort?.comparator === "distance" &&
		column.visibleInList !== false &&
		translatedDistanceProperty(column) === undefined
	);
}

const distanceColumnConstraint = {
	accepts: new Set(ALL_RESOLVED_TYPES.filter(distanceComparisonAdmits)),
	reason: distanceColumnReason,
};

/** A distance rule consumes the result before the column displays it as
 * text. Narrow the pickers' seeds and let the order rule check the actual
 * outputs, without rebuilding the list's order plan. */
function distanceColumnOptions(column: Column, needsRawField: boolean) {
	const candidateEditVerdict: CandidateEditVerdict = (
		candidate,
		context,
		type,
	) => {
		if (
			column.kind === "calculated" &&
			column.texts !== undefined &&
			translatedDistanceBlocked(
				{ ...column, expression: candidate },
				needsRawField,
			)
		)
			return {
				ok: false,
				reason:
					"This column shows translated text and orders cases by distance. You can use a location property directly or change the sort order.",
			};
		return distanceComparisonAdmits(scalarDataType(type?.data)) &&
			distanceColumnResult(candidate, context).failure === undefined
			? { ok: true }
			: { ok: false, reason: distanceColumnReason };
	};
	return { constraint: distanceColumnConstraint, candidateEditVerdict };
}

export interface ColumnSearchPlacement extends SearchResultPlacement {
	readonly activeInlineSearch: boolean;
	readonly opensWithoutInlineSearch: boolean;
	readonly columnPlacementIssue?: (
		column: Extract<Column, { kind: "calculated" }>,
	) => string | undefined;
	readonly resultTextAvailable?: (
		column: Extract<Column, { kind: "calculated" }>,
	) => boolean;
}

/** An individual branch may read an answer. Judge the complete Results
 * calculation after the edit, including changes to the test that picks it. */
export function columnExpressionOptions(
	column: Column,
	placement?: ColumnSearchPlacement,
	needsRawField = false,
): Partial<ReturnType<typeof distanceColumnOptions>> {
	const distance =
		column.sort?.comparator === "distance"
			? distanceColumnOptions(column, needsRawField)
			: undefined;
	if (
		column.kind !== "calculated" ||
		(!column.searchResultCalculation &&
			!placement?.activeInlineSearch &&
			!placement?.columnPlacementIssue &&
			!placement?.opensWithoutInlineSearch)
	)
		return distance ?? {};
	return {
		...distance,
		candidateEditVerdict: (candidate, context, type) => {
			if (distance) {
				const verdict = distance.candidateEditVerdict(candidate, context, type);
				if (!verdict.ok) return verdict;
			}
			// A separate Results formula leaves the saved alternative dormant.
			if (
				column.searchResultCalculation &&
				!(
					context.slot.slot === "case_list_column_expression" &&
					context.slot.member.branch === "search-result"
				)
			)
				return { ok: true };
			const result = column.searchResultCalculation && {
				...column.searchResultCalculation,
				expression: candidate,
			};
			const issue = placement?.columnPlacementIssue?.(
				result
					? { ...column, searchResultCalculation: result }
					: { ...column, expression: candidate },
			);
			if (issue) return { ok: false, reason: issue };
			if (
				result &&
				placement &&
				!searchResultCalculationCanRun(placement, {
					...column,
					searchResultCalculation: result,
				})
			)
				return {
					ok: false,
					reason:
						"This calculation needs Search to open first. You can use a property of the selected case instead.",
				};
			if (!result && !placement?.activeInlineSearch) return { ok: true };
			const feature = "search-result-detail-text";
			const platform = unavailablePlatform(feature, context.platforms);
			if (platform === undefined) return { ok: true };
			const needsWebApps =
				result && placement
					? searchResultCalculationNeedsWebApps(placement, result)
					: searchResultNeedsWebApps(candidate);
			if (!needsWebApps) return { ok: true };
			const refusal = { feature, platform } as const;
			return {
				ok: false,
				reason: platformPickerLine(refusal),
				platform: refusal,
			};
		},
	};
}

/** Offer a new distance comparison only for a location. A mixed column
 * prints as text, so ask the same rule which values it can actually return.
 * A shown translated formula would compare its labels instead. */
export function calculatedDistanceOffered(
	column: Extract<Column, { kind: "calculated" }>,
	context: ExpressionContext | undefined,
	needsRawField = false,
): boolean {
	if (context === undefined) return false;
	if (
		translatedDistanceBlocked(
			{
				...column,
				sort: { direction: "asc", priority: 0, comparator: "distance" },
			},
			needsRawField,
		)
	)
		return false;
	const result = distanceColumnResult(column.expression, context);
	return result.hasLocation && result.failure === undefined;
}

/** One actual-slot verdict for every expression editor. */
export function expressionEditVerdict(
	candidate: Expression,
	context: ExpressionContext,
	candidateEditVerdict?: CandidateEditVerdict,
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
	if (dateIssue !== undefined)
		return { ok: false, reason: dateAddEditIssueReason(dateIssue) };
	return (
		candidateEditVerdict?.(candidate, context, checked.type) ?? { ok: true }
	);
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

// Each workspace uses one immutable context per Project snapshot. Group
// once so a page of menus doesn't filter the app's findings once per menu.
const workspaceLookupFindings = documentAnswerBy(
	"case workspace lookup findings by menu",
	(context: LookupValidationContext) => context,
	(doc, context: LookupValidationContext) => {
		const groups = new Map<Uuid, ValidationError[]>();
		for (const finding of validateLookupReferences(
			doc,
			context,
			PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS,
		)) {
			const menu = finding.location.moduleUuid;
			if (menu === undefined) continue;
			const group = groups.get(menu);
			if (group) group.push(finding);
			else groups.set(menu, [finding]);
		}
		return groups;
	},
);

/**
 * The case workspace verdicts of one module, an answer of the document per
 * lookup snapshot and module. A context is one immutable snapshot.
 */
const caseWorkspaceVerdictAnswer = documentAnswerBy(
	"case workspace boundary verdicts",
	(lookupContext: LookupValidationContext, moduleUuid: Uuid) => [
		lookupContext,
		moduleUuid,
	],
	(
		doc,
		lookupContext: LookupValidationContext,
		moduleUuid: Uuid,
	): CaseWorkspaceBoundaryVerdicts =>
		deriveCaseWorkspaceBoundaryVerdicts(doc, moduleUuid, lookupContext),
);

/** Run the same module-rule inventory as the commit/export boundary and retain
 * only findings owned by a case-workspace AST slot.
 *
 * The client workspace supplies its current rows-free Project definition
 * snapshot, matching the definition context used by its expression editors.
 *
 * An answer of the document per lookup snapshot and module
 * (`lib/domain/answers.ts`). The inventory includes expensive rules (CSQL
 * representability) and the workspace hook re-runs its selector on every
 * doc-store notification; every committed batch produces a new document,
 * while a changed lookup snapshot has a fresh context identity. */
export function caseWorkspaceBoundaryVerdicts(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	lookupContext: LookupValidationContext,
): CaseWorkspaceBoundaryVerdicts {
	if (doc.modules[moduleUuid] === undefined)
		return CLEAN_CASE_WORKSPACE_BOUNDARY;
	return caseWorkspaceVerdictAnswer(doc, lookupContext, moduleUuid);
}

function deriveCaseWorkspaceBoundaryVerdicts(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	lookupContext: LookupValidationContext,
): CaseWorkspaceBoundaryVerdicts {
	const mod = doc.modules[moduleUuid];
	if (mod === undefined) return CLEAN_CASE_WORKSPACE_BOUNDARY;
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
		...(workspaceLookupFindings(doc, lookupContext).get(moduleUuid) ?? []),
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

	return {
		filterBroken,
		searchInputsBroken,
		searchButtonConditionBroken,
		excludedOwnerIdsBroken,
		brokenColumnUuids: [...brokenColumnUuids],
	};
}

/** The builder line of the first order rule withholding this Add choice. */
export function caseListOrderChoiceRefusal(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	column: Column,
): string | undefined {
	const finding = caseListOrderChoiceFinding(doc, moduleUuid, column);
	return finding && offeredChoiceRefusal([finding]);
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
	readonly pendingCaseWrites?: PendingCaseWrites;
	/** The suffix added when the gate corrected an opening-day mark. */
	readonly caseWritePatches?: AdmittedMutationBatch;
	readonly openingDayIssue?: OpeningDayIssue;
	readonly sharedLookupIssue?: ValidationError;
	readonly detailTabMoveIssue?: DetailTabMoveIssue;
	readonly identityAdmissionIssue?: MutationIdentityAdmissionIssue;
	readonly sequenceAdmissionIssue?: MutationSequenceAdmissionIssue;
	readonly targetAdmissionIssue?: true;
	readonly renamePlanIssue?:
		| CasePropertyRenamePlanIssue
		| {
				readonly mutationIndex: 0;
				readonly reason: "incompatible-property-name";
		  };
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

interface AdmissionIndexes {
	identity?: ReturnType<typeof identityAdmissionIndex>;
	sequence?: ReturnType<typeof sequenceAdmissionIndex>;
}

/** A workspace retains the reduction and live indexes at one admitted
 * prefix. Each extension takes exclusive ownership before doing any work.
 * A retry or a second branch from an older prefix starts from the base,
 * including when persistence failed after successful admission. */
export class PendingEdits {
	private constructor(
		private readonly mutations: AdmittedMutationBatch,
		private readonly base: BlueprintDoc,
		private prefix: PendingTargets | undefined,
		private indexes: AdmissionIndexes = {},
	) {}

	static restore(base: BlueprintDoc, mutations: AdmittedMutationBatch) {
		const targets = new TargetAdmission(base, mutations);
		const prefix =
			mutations.length && targets.invalid() ? undefined : targets.pending();
		// A durable batch can predate a stricter target check. Replay it
		// exactly, without trusting it as an admitted prefix. Extending
		// such a batch must run today's checks from the original base.
		// A reducer exception still reaches the integrity boundary.
		return {
			pending: new PendingEdits(mutations, base, prefix),
			doc: prefix
				? prefix.reduction.close().doc
				: appliedBatch(base, mutations).doc,
		};
	}

	prepare(addition: AdmittedMutationBatch) {
		const mutations = concatAdmittedMutationBatches(this.mutations, addition);
		const base = this.base;
		const { prefix, indexes } = this;
		// The unclosed reduction is immutable. A failed attempt can reuse it
		// while rebuilding the mutable admission indexes from scratch.
		this.prefix = prefix && { reduction: prefix.reduction };
		this.indexes = {};
		let pending: PendingEdits | undefined;
		const steps = prepareSteps(
			base,
			mutations,
			new TargetAdmission(base, mutations, prefix),
			(next) => {
				pending = new PendingEdits(mutations, base, next, indexes);
			},
			indexes,
		);
		for (;;) {
			const step = steps.next();
			if (step.done) return { prepared: step.value, pending };
		}
	}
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
	return yield* prepareSteps(
		prevDoc,
		mutations,
		new TargetAdmission(prevDoc, mutations),
	);
}

function* prepareSteps(
	prevDoc: BlueprintDoc,
	mutations: AdmittedMutationBatch,
	targets: TargetAdmission,
	save?: (prefix: PendingTargets) => void,
	indexes: AdmissionIndexes = {},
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
	if (!scalarFieldUpdate && !appScalarsOnly)
		indexes.identity ??= identityAdmissionIndex(prevDoc);
	const identityIssue = indexes.identity?.(mutations);
	if (identityIssue !== undefined) {
		return {
			mutations,
			nextDoc: prevDoc,
			results: [],
			identityAdmissionIssue: identityIssue,
		};
	}
	yield;
	if (!scalarFieldUpdate && !appScalarsOnly)
		indexes.sequence ??= sequenceAdmissionIndex(prevDoc);
	const sequenceIssue = indexes.sequence?.(mutations);
	if (sequenceIssue !== undefined) {
		return {
			mutations,
			nextDoc: prevDoc,
			results: [],
			sequenceAdmissionIssue: sequenceIssue,
		};
	}
	yield;
	if (!appScalarsOnly && targets.invalid()) {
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

	const prefix = save && targets.pending();
	const applied = save ? prefix?.reduction.close() : targets.apply();
	if (!applied || missingRegisterForm(applied.doc, mutations))
		return {
			mutations,
			nextDoc: prevDoc,
			results: [],
			targetAdmissionIssue: true,
		};
	const { doc: nextDoc, results } = applied;
	// An inverse can restore a name that only expressions can read. A peer
	// may have added a write, native column or preload since the rename.
	// Recheck the rewritten carriers before validators or emitters use them.
	if (renameMutation) {
		const restored = new Map<string, number | null>();
		for (const [index, { to }] of renameMutation.renames.entries()) {
			if (!authoredCasePropertyNameSchema.safeParse(to).success)
				restored.set(to, restored.has(to) ? null : index);
		}
		if (restored.size) {
			const snapshot = toPersistableDoc(nextDoc);
			const result = blueprintDocSchema.safeParse(snapshot);
			if (!result.success) {
				// Look up the rejected value once per finding. A container error
				// or a name shared across types cannot identify a single rename.
				let renameIndex: number | undefined;
				for (const problem of result.error.issues) {
					let value: unknown = snapshot;
					for (const key of problem.path) {
						if (
							!value ||
							typeof value !== "object" ||
							!Object.hasOwn(value, key)
						)
							break;
						value = Reflect.get(value, key);
					}
					if (typeof value !== "string") continue;
					const index = restored.get(value);
					if (index == null) continue;
					renameIndex = index;
					break;
				}
				return {
					mutations,
					nextDoc: prevDoc,
					results: [],
					renamePlanIssue: {
						mutationIndex: 0,
						reason: "incompatible-property-name",
						...(renameIndex !== undefined && {
							...renameMutation.renames[renameIndex],
							renameIndex,
						}),
					},
				};
			}
		}
		// A new name can make an existing Search field or saved wording
		// read another case type. Only the rewritten document tells us
		// whether the same menu would still allow the inverse.
		const inverse = planCasePropertyRenames(nextDoc, {
			kind: "renameCaseProperties",
			referenceScope: "all",
			renames: renameMutation.renames.map(({ caseType, from, to }) => ({
				caseType,
				from: to,
				to: from,
			})),
		});
		if (!inverse.ok)
			return {
				mutations,
				nextDoc: prevDoc,
				results: [],
				renamePlanIssue: {
					...inverse.issue,
					...renameMutation.renames[inverse.issue.renameIndex],
				},
			};
	}
	const refusedAt = results.findIndex((result) => result !== undefined);
	const refusal = results[refusedAt];
	if (refusal !== undefined)
		return {
			mutations,
			nextDoc: prevDoc,
			results: [],
			refusedMutation: { mutationIndex: refusedAt, refusal },
		};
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
	if (prefix) save?.(prefix);
	// Copy changes cannot supply an opening date. An implicit mark drop
	// still needs the Project's verdict, even in a presentation-only batch.
	const onlyCopy = appScalarsOnly || mutations.every(changesOnlyQuestionText);
	const pending =
		onlyCopy && !applied.implicitMarkDrops?.size
			? undefined
			: pendingLookupWrites(prevDoc, applied);
	return {
		mutations,
		nextDoc,
		results,
		...(pending !== undefined && {
			pendingCaseWrites: pending,
		}),
		...(renamePlan !== undefined && {
			casePropertyRenamePlan: renamePlan.plan,
		}),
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
	if (prepared.detailTabMoveIssue) {
		const { moduleUuid, hiddenLink, choice } = prepared.detailTabMoveIssue;
		return {
			ok: false,
			nextDoc: prepared.nextDoc,
			findings: [
				validationError(
					"CASE_DETAIL_TAB_MOVE_NEEDS_GROUP",
					"module",
					choice === "tile"
						? "Hiding this field would make it read the selected case instead of the record in its tab. You can reopen Details and hide it again."
						: choice === "field"
							? "This change would make a saved field read a different case. You can keep a field above it on its tab or show it in Details first."
							: choice === "saved"
								? "Moving this field to the selected case would remove saved choice labels from Details. You can restore it to Details first."
								: choice === "choice"
									? "This change would switch which case supplies the choice labels in Details. You can keep a field above the choice on its tab or show the choice there first."
									: hiddenLink === undefined
										? "This move would change which tab shows a field. Open Edit tabs to choose where it belongs."
										: `This change would make a hidden link${hiddenLink ? ` “${hiddenLink}”` : ""} start from a different case. Restore it to Details before changing the fields or records on its tab.`,
					{ moduleUuid },
					hiddenLink === undefined && !choice
						? undefined
						: {
								...(hiddenLink !== undefined && { hiddenLink }),
								...(choice && { choice }),
							},
				),
			],
		};
	}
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
					: refusal.refused === "field-patch-overwrites-edit"
						? validationError(
								"MUTATION_FIELD_PATCH_OVERWRITES_EDIT",
								"field",
								"This edit would undo an earlier change to the question. You can save that change first, then edit the question again.",
								{ fieldUuid: refusal.fieldUuid },
								{ mutationIndex: String(mutationIndex), slot: refusal.slot },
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
					"renameIndex" in issue
						? casePropertyRenameMessage(issue)
						: "A setting can’t use one of these property names. You can check which properties your settings use or choose other names.",
					{},
					{
						mutationIndex: String(issue.mutationIndex),
						...("renameIndex" in issue && {
							renameIndex: String(issue.renameIndex),
							caseType: issue.caseType,
							from: issue.from,
							to: issue.to,
						}),
						reason: issue.reason,
					},
				),
			],
		};
	}

	return undefined;
}

/** A candidate's verdict from the gate's verdict over its document. */
function openingDayError(issue: OpeningDayIssue) {
	return validationError(
		"CASE_OPERATION_EXPRESSION_TYPE",
		"form",
		issue.message,
		{ formUuid: issue.form },
		{
			reason: issue.reason,
			property: "date_opened",
			...(issue.operation && { operationUuid: issue.operation }),
		},
	);
}

function candidateVerdict(
	prepared: PreparedMutationCandidate,
	verdict: CommitVerdict,
): MutationCommitVerdict {
	if (prepared.openingDayIssue)
		return {
			ok: false,
			nextDoc: prepared.nextDoc,
			findings: [openingDayError(prepared.openingDayIssue)],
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
				findings: [openingDayError(settled.openingDayIssue)],
			};
		if (settled.caseWritePatches)
			return evaluatePreparedMutationCandidate(settled, lookupContext);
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
