/**
 * The case management stages: each form's type, case operations,
 * conditions and preloads read from its `actions`, basic or advanced, and
 * from its Save to Case blocks (`readCaseManagement`); written once its
 * questions are minted, with each advanced menu's parent selection and the
 * app's case catalog (`writeCaseOperations`); and accepted over the bound
 * document by the production emitter (`settleCaseManagement`): every
 * condition stated back by `stateCondition`, the form's actions planned
 * again by `planFormCaseWire` and compared with the stored ones, every
 * Save to Case block written again and compared, every placement held
 * where it was read, and each scalar check folded out of a constraint
 * written back.
 */

import {
	analyzeCaseOperationTargetOrder,
	caseOperationRepeatScopes,
} from "@/lib/doc/caseOperationOrder";
import type { BlueprintDoc, CaseOperation, Uuid } from "@/lib/domain";
import { entryOperationCaseType } from "@/lib/domain/advancedEntryDatums";
import { caseScalarTextGuardIsChecked } from "@/lib/domain/caseScalarTextGuard";
import {
	applyCaseWriteMarkFlips,
	type CaseWriteMarkFlip,
	caseWriteMarkPlan,
} from "@/lib/domain/caseWriteMark";
import { and } from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import { ownCaseOperationHasEffects } from "@/lib/domain/forms";
import { moduleUuidOfForm } from "@/lib/domain/postSubmit";
import { NO_ENTRIES, ownRecordValue } from "@/lib/domain/records";
import {
	addressesWorkerRecord,
	USERCASE_CASE_TYPE,
} from "@/lib/domain/workerRecordTarget";
import { planFormCaseWire } from "../../casePlacementPlan";
import {
	entryFactsDifference,
	factReadsSurfaceKey,
	type HqEntryFacts,
	type HqMenuFacts,
	hqEntryFacts,
	menuFactsDifference,
} from "../../hq/entryFacts";
import {
	activeActions,
	isMultiSelectMenu,
	menuMayLoadRegistryCase,
} from "../../hq/publishedCaseBlocks";
import {
	basicWorkerWriteOrder,
	isManagedSelectedCasePlacement,
	managedOwnPropertyOverlaps,
	ownCaseChangesBesideOwn,
	type PlacementSubject,
	placedCaseScalarText,
	planPlacements,
	readsTrimmedSibling,
} from "../../placement";
import { inventoryIndex } from "../../surface/inventory";
import {
	type CaseWriteDuplicateReason,
	changesHeldAcrossUnlikeDeclarations,
	type LinkInvalidReason,
	type SessionUnavailableReason,
	type TargetInvalidReason,
	type TargetTypeMismatchReason,
	validateCaseOperations,
} from "../../validator/rules/caseOperations";
import { multiSelectFormSemantics } from "../../validator/rules/multiSelect";
import { chargeWork, rethrowWorkStop } from "../../workMeter";
import {
	type GeneratedNodePurpose,
	planGeneratedNodes,
} from "../../xform/generatedNodes";
import { withCandidate } from "../candidate";
import type { Claim } from "../claims";
import type { DraftApp, DraftForm, DraftModule, ReadContext } from "../context";
import { type PLACED_GATE_REFUSALS, readerDefect } from "../defects";
import { EXPRESSION_CLAIMS } from "../expressions/findings";
import { lookupTypes } from "../expressions/readExpression";
import { isJsonObject, sameJson } from "../jsonCursor";
import {
	keepsRefusedCaseType,
	menuKeepsRefusedCaseType,
} from "../menus/modules";
import { appPlace } from "../place";
import { readExpansionSteps, readProjectionInputs } from "../projectionInputs";
import { provisionalDocument } from "../provisional";
import { sameXPathText } from "../syntaxCompare";
import type { DraftField, ReadXForm } from "../xform";
import { clockBindingTrial } from "../xform/afterBinding";
import { absolutePath } from "../xform/generated";
import {
	advancedCaseNameReads,
	caseManagementReadingOrder,
	claimParentIndicesAgainstSelections,
	guardAdvancedKind,
	listFormRulesPlace,
	readAdvancedActions,
	readAdvancedMenu,
	readSharedEntries,
	settleAdvancedForm,
	settleAdvancedMenu,
	settleSharedEntry,
	writeAdvancedChains,
	writeAdvancedOperations,
} from "./advancedActions";
import {
	basicCaseReading,
	ownerQuestionPath,
	projectLoadedClockDays,
	readBasicActions,
	settleDatetimeJoins,
	settleStraightDays,
	writeBasicOperations,
} from "./basicActions";
import {
	everyWriterGivesADay,
	readCaseCatalog,
	settleLinkOwners,
	settleWriterDeclarations,
	settleWriterTypes,
} from "./catalog";
import {
	conditionFinding,
	effectiveBooleanConditions,
	readActionCondition,
	statedBack,
} from "./conditions";
import {
	hasPendingOpeningAssignment,
	retainOpeningDestinations,
	settleOpeningAssignments,
} from "./openingAssignments";
import {
	afterSyncUnwalked,
	inWireScopeOrder,
	ORDER_CLAIMS,
	orderBasicWorkerWrites,
	positionedChangesBesideCaseManagement,
	readingOrderDifferences,
} from "./operationOrder";
import {
	readPreloads,
	settlePreloadDefaults,
	settlePreloads,
} from "./preloads";
import {
	readKeyedCaseOrigins,
	readSaveToCaseBlocks,
	readSharedKeyedCaseScopes,
	SAVE_TO_CASE_CLAIMS,
	saveToCaseBlockPlace,
	saveToCaseReading,
	settleSaveToCase,
	writeSaveToCaseOperations,
} from "./saveToCase";

/**
 * Every form's type, case operations and preloads, read from
 * its `actions` with every key claimed, and from its Save to Case blocks;
 * every advanced menu's own keys. The operations' questions are minted after
 * this (`mintFields`), so they reach the draft in `writeCaseOperations`.
 */
export function readCaseManagement(ctx: ReadContext, app: DraftApp): void {
	for (const module of caseManagementReadingOrder(ctx, app.modules)) {
		readAdvancedMenu(ctx, module);
		for (const form of module.forms) {
			if (form.xform === null) continue;
			retainOpeningDestinations(ctx, form);
			if (form.docType === "Form") {
				readBasicActions(ctx, module, form);
				readPreloads(ctx, module, form);
				projectLoadedClockDays(form, (field) =>
					hasPendingOpeningAssignment(form, field),
				);
			} else readAdvancedActions(ctx, module, form);
			readSaveToCaseBlocks(ctx, module, form);
		}
	}
}

/** Once the forms' questions are minted: each form's case
 *  operations and conditions, written into its draft; each advanced menu's
 *  parent selection from its forms' loads; and the app's case catalog. */
export function writeCaseOperations(ctx: ReadContext, app: DraftApp): void {
	const keyOrigins = readKeyedCaseOrigins(ctx);
	const sharedKeys = readSharedKeyedCaseScopes(ctx, keyOrigins);
	for (const module of app.modules)
		for (const form of module.forms) {
			writeBasicOperations(
				ctx,
				form,
				(saveToCaseReading(form)?.proposals ?? []).some(
					(one) => one.action === "own",
				),
			);
			writeAdvancedOperations(ctx, form);
			writeSaveToCaseOperations(ctx, form, sharedKeys, keyOrigins);
			holdWireScopeOrder(ctx, form);
		}
	writeAdvancedChains(ctx);
	readSharedEntries(ctx);
	readCaseCatalog(ctx, app);
}

/** `form`'s operations in the order the gate admits (`operationOrder.ts::
 *  inWireScopeOrder`), over its multiplicity scopes as `lib/doc/
 *  caseOperationOrder.ts::caseOperationMultiplicityScopes` walks them: the
 *  root first, then each repeat after every field inside it. */
function holdWireScopeOrder(ctx: ReadContext, form: DraftForm): void {
	const operations = form.form.caseOperations;
	const xform = form.xform;
	if (operations === undefined || xform === null || xform === undefined) return;
	// Positioned blocks already follow the source's physical traversal.
	// A parent's positioned create can run before a nested repeat.
	if (
		saveToCaseReading(form)?.proposals.some(
			({ block }) => block.authoredScopeLength !== undefined,
		)
	)
		return;
	const scopes: (Uuid | undefined)[] = [undefined];
	const walk = (parent: DraftField | null) => {
		for (const field of xform.childrenOf(parent)) {
			walk(field);
			if (field.kind === "repeat" && field.uuid !== undefined)
				scopes.push(field.uuid);
		}
	};
	walk(null);
	const ordered = inWireScopeOrder(
		operations,
		new Map(scopes.map((scope, index) => [scope, index])),
	);
	if (ordered !== operations)
		ctx.writeDraft(() => {
			form.form.caseOperations = [...ordered];
		});
}

// ── Acceptance by re-emission ───────────────────────────────────────────

type JsonObject = Readonly<Record<string, unknown>>;

function object(value: unknown): JsonObject {
	return isJsonObject(value) ? value : NO_ENTRIES;
}

/** A question path of a form's actions mapped to the question it reads: the
 *  path itself, or a generated sibling's owner. */
type OwnerPath = (path: unknown) => string | null;

/** The purposes of a sibling a basic action names in place of its question. */
const ACTION_SIBLINGS: ReadonlySet<GeneratedNodePurpose> = new Set([
	"trimmed",
	"url",
	"datetime",
]);

/**
 * The question each question path of a form's actions reads, the same map
 * for the stored actions and for Nova's print of them: first through the
 * source's own node graph (`basicActions.ts::ownerQuestionPath`), then each
 * sibling Nova's print names in place of its question (a case name's or
 * external id's `nova_trimmed_`, a capture's `nova_url_`, a date and time's
 * `nova_datetime_`) through Nova's own plan of the form's generated nodes
 * (`xform/generatedNodes.ts::planGeneratedNodes`) to the question that owns
 * it. The source's graph holds no such sibling where CommCare HQ's Case
 * Management names the question itself, or holds Nova's earlier one beside
 * it as the person's own Hidden Value, so the print names another; and it
 * holds a sibling the reading settles only once its join is bound under the
 * sibling's own name. The plan never gives a sibling an authored question's
 * name (the allocator suffixes past one), so the second step moves no path
 * that reads a question of the person's own.
 */
function actionOwners(doc: BlueprintDoc, form: DraftForm): OwnerPath {
	const xform = form.xform;
	const siblings = new Map<string, string>();
	if (xform !== null && xform !== undefined) {
		const pathOf = new Map<string, readonly string[]>();
		for (const field of readFields(xform))
			if (field.uuid !== undefined) pathOf.set(field.uuid, field.node.path);
		for (const node of planGeneratedNodes(doc, form.uuid).nodes) {
			if (!ACTION_SIBLINGS.has(node.purpose)) continue;
			const owner = pathOf.get(node.owner);
			if (owner === undefined) continue;
			siblings.set(
				[...owner.slice(0, -1), node.name].join("/"),
				owner.join("/"),
			);
		}
	}
	return (path) => {
		const read = ownerQuestionPath(form, path);
		return read === null ? null : (siblings.get(read) ?? read);
	};
}

function condition(owner: OwnerPath, stored: unknown): unknown {
	const value = object(stored);
	const type = value.type ?? "never";
	if (type !== "if") return type;
	const operator = value.operator ?? "=";
	// HQ's build reads no answer beside `boolean_true` (`xform.py::XForm.action_relevance`), and
	// its own templates store one there (`answer: "1"`).
	return {
		question: owner(value.question),
		answer: operator === "boolean_true" ? null : (value.answer ?? null),
		operator,
	};
}

/** An update map as `[key, question, mode]`, the key's order left out. */
function updates(
	owner: OwnerPath,
	stored: unknown,
	applied: boolean,
): readonly unknown[] {
	return Object.entries(object(stored))
		.map(([key, update]) => {
			const one = object(update);
			const mode = one.update_mode === "edit" && applied ? "edit" : "always";
			return [key, owner(one.question_path), mode] as const;
		})
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** What decides which of a basic form's actions HQ's build reads: the form's
 *  `requires`, and whether its menu selects several cases or may load a data
 *  registry's case (`xform.py::XForm._create_casexml`). */
interface BuildReads {
	readonly requires: unknown;
	readonly multi: boolean;
	readonly registry: boolean;
}

/**
 * A basic form's actions as the comparison reads them: only the actions HQ's
 * build reads, so every key the first pass claimed INERT or read past is left
 * out (an action `activeActions` leaves inactive for the form's `requires`,
 * such as an open action on a form that requires a case; a survey's close,
 * for which HQ builds no case block; the update, close and child cases of a
 * form whose menu selects several cases or loads a data registry's case,
 * where `default_case_management` is false, unless the form opens its case);
 * `update_case.condition` left out, `open_case.external_id` read as the
 * external id write Nova writes, each `name_update`'s mode and each
 * `reference_id` left out, an unapplied `edit` read as `always`, and every
 * question path mapped to its question.
 */
function comparable(
	owner: OwnerPath,
	actions: unknown,
	reads: BuildReads,
	applied: boolean,
): Readonly<Record<string, unknown>> {
	const stored = object(actions);
	const live = activeActions(stored, reads.requires);
	const open = object(stored.open_case);
	const update = object(stored.update_case);
	const opens = live.has("open_case");
	const defaultCaseManagement = (!reads.multi && !reads.registry) || opens;
	// HQ's build writes no case block on a form that requires no case and opens none.
	const block = reads.requires !== "none" || opens;
	const updateMap = {
		...(live.has("update_case") && defaultCaseManagement && block
			? object(update.update)
			: {}),
		...(opens && typeof open.external_id === "string" && open.external_id !== ""
			? { external_id: { question_path: open.external_id } }
			: {}),
	};
	const usercase = object(stored.usercase_update);
	const closes = live.has("close_case") && defaultCaseManagement && block;
	const subcases =
		live.has("subcases") &&
		defaultCaseManagement &&
		Array.isArray(stored.subcases)
			? stored.subcases
			: [];
	return {
		open_case: opens
			? {
					condition: condition(owner, open.condition),
					name: owner(object(open.name_update).question_path),
				}
			: null,
		update_case: updates(owner, updateMap, applied),
		close_case: closes
			? condition(owner, object(stored.close_case).condition)
			: "never",
		subcases: subcases.map((one) => {
			const subcase = object(one);
			return {
				case_type: subcase.case_type ?? null,
				name: owner(object(subcase.name_update).question_path),
				case_properties: updates(owner, subcase.case_properties, applied),
				repeat_context: owner(subcase.repeat_context),
				condition: condition(owner, subcase.condition),
				close_condition: condition(owner, subcase.close_condition),
			};
		}),
		usercase_update: live.has("usercase_update")
			? updates(owner, usercase.update, applied)
			: [],
	};
}

/** The surface key of the first part of two comparable actions that differs. */
function firstDifference(
	a: Readonly<Record<string, unknown>>,
	b: Readonly<Record<string, unknown>>,
): string | undefined {
	for (const key of Object.keys(a))
		if (!sameJson(a[key], ownRecordValue(b, key)))
			return `schema:FormActions.${key}`;
	return undefined;
}

/** Raises a form's `unrecognized` reading once, at the form. */
function unrecognized(ctx: ReadContext, form: DraftForm, name: string): void {
	ctx.accounting.circumstance("unrecognized", form.place, { name });
}

/** The conditions of one basic form, each stated back by `stateCondition`. */
function settleConditions(
	ctx: ReadContext,
	doc: BlueprintDoc,
	form: DraftForm,
): boolean {
	const reading = basicCaseReading(form);
	if (reading === undefined) return true;
	let ok = true;
	for (const { condition } of reading.conditions) {
		const read = readActionCondition(
			condition.stored,
			{ own: condition.own, repeat: condition.repeat?.uuid },
			form,
		);
		// A question that names no question of the form is pass 1's finding.
		if (read.kind === "finding") {
			ok = false;
			continue;
		}
		if (read.kind !== "if") continue;
		const stated = statedBack(doc, form.uuid, read.expression, {
			own: condition.own,
			repeat: condition.repeat?.uuid,
		});
		if (stated.reasons.length > 0) {
			const claim = conditionFinding(stated.reasons, condition.own);
			if (claim !== undefined)
				ctx.accounting.findingAt(claim, condition.place, condition.pointer);
			else unrecognized(ctx, form, "schema:FormActionCondition.question");
			ok = false;
			continue;
		}
		const stored = object(condition.stored);
		// The stored condition stated back: the same operator, and the same
		// answer wherever the operator compares one.
		const back = stated.stated;
		const sameAnswer =
			back?.operator === "boolean_true" ||
			(back?.answer ?? null) === (stored.answer ?? null);
		if (
			back === undefined ||
			doc.fields[back.question] === undefined ||
			back.operator !== (stored.operator ?? "=") ||
			!sameAnswer
		) {
			unrecognized(ctx, form, "schema:FormActionCondition.question");
			ok = false;
		}
	}
	return ok;
}

/** The surface key of the action a basic form's operation, or its own close,
 *  was read from. */
function operationKey(
	doc: BlueprintDoc,
	form: DraftForm,
	subject: PlacementSubject,
): string {
	if (subject.kind === "own-close") return "schema:FormActions.close_case";
	const operation = doc.forms[form.uuid]?.caseOperations?.find(
		(one) => one.uuid === subject.operationUuid,
	);
	const placement = operation?.placement;
	if (placement?.kind === "save-to-case") return "mug:SaveToCase";
	if (placement?.kind !== "basic") return "schema:Form.actions";
	if (placement.slot === "usercase")
		return "schema:FormActions.usercase_update";
	if (placement.slot === "own")
		return doc.forms[form.uuid]?.type === "registration"
			? "schema:FormActions.open_case"
			: "schema:FormActions.update_case";
	return "schema:FormActions.subcases";
}

/** Each placement the reader read, planned where it was read: undefined where
 *  every one is, else the surface key the form's `unrecognized` names. A held
 *  placement that no longer expresses its operation names the operation's key. */
function placementsHeld(
	doc: BlueprintDoc,
	form: DraftForm,
): string | undefined {
	const plan = planPlacements(doc, form.uuid);
	const stranded = plan.inexpressible[0];
	if (stranded !== undefined) return operationKey(doc, form, stranded.subject);
	const unheld = "schema:Form.actions";
	const operations = doc.forms[form.uuid]?.caseOperations ?? [];
	const own = operations.find((one) => one.action === "own");
	for (const operation of operations) {
		const planned = plan.placements.get(operation.uuid);
		if (operation.placement !== undefined) {
			if (planned?.held !== true) return unheld;
			continue;
		}
		if (operation.action !== "close" || operation.target.kind !== "op")
			continue;
		const create = operations.find(
			(one) =>
				operation.target.kind === "op" && one.uuid === operation.target.opUuid,
		);
		if (
			planned?.sharesWith !== create?.uuid ||
			create?.placement === undefined ||
			!sameJson(planned?.placement, create.placement)
		)
			return unheld;
	}
	const form_ = doc.forms[form.uuid];
	const closesOwn =
		form_?.type === "close" ||
		(form_?.type === "registration" && form_.closeCondition !== undefined);
	if (
		closesOwn &&
		own !== undefined &&
		form_?.ownClosePlacement === undefined
	) {
		const planned = plan.placements.get("own-close");
		if (
			planned?.sharesWith !== own.uuid ||
			!sameJson(planned.placement, own.placement)
		)
			return unheld;
	}
	return undefined;
}

/** Every field of a form's reading in document order. */
function readFields(xform: ReadXForm): DraftField[] {
	const order: DraftField[] = [];
	const walk = (parent: DraftField | null) => {
		for (const field of xform.childrenOf(parent)) {
			order.push(field);
			walk(field);
		}
	};
	walk(null);
	return order;
}

/** Bind the whole saved constraint. A Save to Case name can still be
 * unresolved in the provisional operations, so automatic ownership is
 * determined only after those expressions and placements have settled. */
export function registerScalarConstraints(ctx: ReadContext): void {
	for (const menu of ctx.draft.modules)
		for (const form of menu.forms) {
			if (form.xform === null) continue;
			for (const field of readFields(form.xform)) {
				const held = field.scalarConstraint;
				const uuid = field.uuid;
				if (!held || uuid === undefined) continue;
				ctx.pending.register(
					{
						ref: { entity: "field", uuid, slot: "validate" },
						text: held.original,
						mode: { target: "xform", constraint: true },
						place: field.place,
						key: "xform:model/bind@constraint",
					},
					{ element: held.element, attribute: "constraint" },
				);
			}
		}
}

/** A sibling generated for the external ID says nothing about the case name.
 * Use the actual question path of each saved case-name action. */
function caseNameSources(doc: BlueprintDoc, form: DraftForm) {
	const willReadSibling = readsTrimmedSibling(doc, form.uuid);
	const proposals = [
		...(basicCaseReading(form)?.operations ?? [])
			.filter(({ inactive }) => !inactive)
			.map(({ uuid, name, writes }) => ({
				uuid,
				values: [
					name,
					...writes
						.filter(({ property }) => property === "case_name")
						.map(({ value }) => value),
				],
			})),
		...advancedCaseNameReads(form),
	];
	const sources = new Map<Uuid, boolean>();
	for (const { uuid, values } of proposals) {
		if (!willReadSibling(uuid)) continue;
		for (const value of values) {
			const field = value?.field.uuid;
			if (field !== undefined)
				sources.set(
					field,
					sources.get(field) !== false && value?.trimmed === true,
				);
		}
	}
	return sources;
}

/** Fold the exact automatic suffix back into the case write once its final
 * bound operation is known. Otherwise the saved validation belongs to the
 * question, including after an HQ edit moves the write somewhere else. */
export function settleScalarConstraints(ctx: ReadContext): void {
	const doc = ctx.doc;
	if (!doc) return;
	const changes = new Map<Uuid, Expression | undefined>();
	const savedNameChecks = new Set<Uuid>();
	const savedRequired = new Set<Uuid>();
	for (const menu of ctx.draft.modules)
		for (const form of menu.forms) {
			if (form.xform === null || doc.forms[form.uuid] === undefined) continue;
			const fields = readFields(form.xform);
			const trimmed = new Set(
				form.xform.generated.flatMap(({ purpose, owner }) =>
					purpose === "trimmed" ? [owner] : [],
				),
			);
			if (fields.length === 0) continue;
			const nameSources = caseNameSources(doc, form);
			const retargeted = new Set<string>();
			const { guards, createNames } = placedCaseScalarText(
				doc,
				form.uuid,
				false,
			);
			for (const field of fields) {
				const uuid = field.uuid;
				const held = field.scalarConstraint;
				if (uuid === undefined || !caseScalarTextGuardIsChecked(field.kind))
					continue;
				const guard = guards.get(uuid);
				const built = doc.fields[uuid];
				if (guard === "reject") {
					const usesTrimmedName = nameSources.get(uuid);
					const required = form.xform.binds.get(field.node)?.logic.required;
					if (
						usesTrimmedName === true &&
						createNames.has(uuid) &&
						(required === undefined || !sameXPathText(required, "true()"))
					)
						savedRequired.add(uuid);
					if (usesTrimmedName === true && field.scalarCheck !== "reject") {
						savedNameChecks.add(uuid);
						continue;
					}
					const path = absolutePath(field.node, field.node.rootName);
					if (usesTrimmedName === false && trimmed.has(path))
						retargeted.add(path);
				}
				if (
					!guard ||
					!held ||
					guard !== field.scalarCheck ||
					built === undefined ||
					!("validate" in built) ||
					!built.validate
				)
					continue;
				if (held.authored === undefined) changes.set(uuid, undefined);
				else if (built.validate.kind === "and") {
					const generated = guard === "reject" ? 2 : 1;
					const [first, second, ...rest] = built.validate.clauses.slice(
						0,
						-generated,
					);
					if (first !== undefined)
						changes.set(
							uuid,
							second === undefined ? first : and(first, second, ...rest),
						);
				}
			}
			if (retargeted.size > 0) form.retargetedCaseNames = [...retargeted];
		}
	if (
		changes.size === 0 &&
		savedNameChecks.size === 0 &&
		savedRequired.size === 0
	)
		return;
	ctx.doc = withCandidate(doc, (draft) => {
		for (const uuid of savedRequired) {
			const field = draft.fields[uuid];
			if (field && caseScalarTextGuardIsChecked(field.kind)) {
				Object.assign(field, { caseNameUsesSavedRequired: true });
			}
		}
		for (const uuid of savedNameChecks) {
			const field = draft.fields[uuid];
			if (field && caseScalarTextGuardIsChecked(field.kind)) {
				Object.assign(field, { caseNameUsesSavedValidation: true });
			}
		}
		for (const [uuid, validate] of changes) {
			const field = draft.fields[uuid];
			if (!field || !("validate" in field)) continue;
			if (validate === undefined) delete field.validate;
			else field.validate = validate;
		}
	});
}

/** One basic form's actions planned again and compared with the stored ones. */
function settleBasicForm(
	ctx: ReadContext,
	doc: BlueprintDoc,
	form: DraftForm,
): void {
	if (!settleConditions(ctx, doc, form)) return;
	// A finding at the form already stands for every key pass 1 refused there,
	// which the draft leaves out and the stored actions hold: comparing the two
	// would name that cause a second time.
	if (ctx.accounting.hasFindingAt(form.place)) return;
	// A menu whose case type stands refused keeps it, so its forms are read as
	// written; Nova's writer plans no basic form of such a menu, and the
	// menu's finding already stands for what its forms hold.
	const owning = ctx.draft.modules.find((one) => one.forms.includes(form));
	if (owning !== undefined && menuKeepsRefusedCaseType(ctx, owning.place))
		return;
	const inputs = readProjectionInputs(ctx);
	let planned: ReturnType<typeof planFormCaseWire>;
	try {
		planned = planFormCaseWire(doc, form.uuid, {
			identity: inputs.identity,
			attachmentTarget: inputs.attachmentTarget,
		});
	} catch (error) {
		rethrowWorkStop(error);
		ctx.accounting.defect(
			form.place,
			`schema:${form.docType}.actions`,
			readerDefect.emissionThrew(form.place, "planFormCaseWire"),
		);
		return;
	}
	if (planned.kind !== "basic") {
		unrecognized(ctx, form, "schema:Form.actions");
		return;
	}
	const applied = ctx.input.saveOnlyEditedApplied === true;
	const menu = ctx.draft.modules.find((one) => one.forms.includes(form));
	const menuJson = {
		case_details: menu?.json.peek("case_details"),
		search_config: menu?.json.peek("search_config"),
	};
	const reads: BuildReads = {
		requires: form.json.peek("requires") ?? "none",
		multi: isMultiSelectMenu(menuJson),
		registry: menuMayLoadRegistryCase(menuJson),
	};
	const owners = actionOwners(doc, form);
	const difference = firstDifference(
		comparable(owners, form.json.peek("actions"), reads, applied),
		comparable(owners, planned.actions, reads, true),
	);
	if (difference !== undefined) {
		unrecognized(ctx, form, difference);
		return;
	}
	const unheld = placementsHeld(doc, form);
	if (unheld !== undefined) unrecognized(ctx, form, unheld);
}

/** `finding.details[key]`, where a gate finding states one. */
function detail(
	finding: { readonly details?: unknown },
	key: "reason" | "operationUuid",
): unknown {
	const details = finding.details;
	return typeof details === "object" && details !== null
		? (details as Record<string, unknown>)[key]
		: undefined;
}

/**
 * The gate's own verdict over a form's case changes
 * (`validator/rules/caseOperations.ts::validateCaseOperations`, and
 * `validator/rules/multiSelect.ts::multiSelectFormSemantics` for a form of a
 * menu that chooses several cases, asked once of the bound document in the
 * order the reading holds), each refusal a reader
 * stage cannot see on one change alone given as one finding under the entry
 * of the source shape that gives it. No rule is stated a second time here:
 * each refusal is the gate's, told apart by the reason the gate gives it
 * (`details.reason`, typed by the rule's exported reason union), and this
 * function chooses only its entry.
 *
 * How the form's changes stand beside one another, one finding at the form:
 *
 * - `CASE_OPERATION_EXECUTION_ORDER` (`lib/doc/caseOperationOrder.ts::
 *   caseOperationWireOrderViolations`), if the reading's scope ordering
 *   (`operationOrder.ts::inWireScopeOrder`) cannot give the case blocks their
 *   physical traversal order: no probed source reaches it
 *   (`__tests__/operationOrder.test.ts`), so it names no entry, and where no
 *   other finding stands anywhere in the form it is the reader's defect
 *   `gate-refusal-unplaced`;
 * - `CASE_OPERATION_TARGET_TYPE_MISMATCH` reason `type-change`
 *   (`caseOperationTargetTypeOrderViolations`, a violation that is
 *   `retyped`): a block that gives a case another type where a later link,
 *   or a later block that selects its case by type, may read that case as
 *   its earlier type, a `case_type` row in a repeat that may meet the type an
 *   earlier row gave, or a later change that writes a property the types
 *   hold as different kinds other than text and a number. A device and
 *   CommCare HQ's server apply both in one order, and Nova's types hold
 *   neither. A later change that names its case directly is held with every
 *   type the case may hold there (`typeChangesMet`, under
 *   `ORDER_CLAIMS.typeChangeMet`);
 * - `CASE_WRITE_DUPLICATE_PROPERTY` reason `own-case` and
 *   `CASE_OPERATION_CLOSES_OWN_CASE` (`ownCaseIndependenceFindings`): on a
 *   registration, a change that writes what the own change writes, or
 *   closes the case, before the form creates the case. Of a block ahead of
 *   Case Management's Basic registration that runs, at the block, which a
 *   device refuses (`CaseXmlParser.loadCase`). A reading holds no other such
 *   change: a block names a create of its form by the create's own case id
 *   only where the create's block comes earlier (`saveToCase.ts::readTarget`),
 *   so it follows the create, and a block that names Case Management's Basic
 *   or Advanced create by its session value and never runs, or names an
 *   Advanced create at all, is no block Nova prints, since Nova keeps a
 *   create another change reaches out of Case Management
 *   (`case-changed-before-create`), so it reads as a block outside Nova's
 *   shape (`__tests__/ownCaseBeside.test.ts`). The rest is Nova's own
 *   authoring rule, which the gate applies to an order authored in Nova. On a
 *   follow-up or close form every change of the loaded case is held as
 *   written beside the own change (`placement.ts::ownCaseChangesBesideOwn`):
 *   HQ's build appends Case Management's block after every authored node
 *   (`app_manager/xform.py::XForm._create_casexml`, `case_parent.append`), a
 *   device applies blocks in the form's order (Core's `CaseXmlParser`), and
 *   HQ's server keeps that order for one case's updates and moves only a
 *   close after them (`casexml/apps/case/xform.py::get_case_updates`,
 *   `order_updates`), so both keep the later block's value where it is
 *   present.
 *
 * Of one change read from a block, one finding at the block, unless a reader
 * stage's finding already stands there (a device's refusal first, since it
 * names what stops every submission):
 *
 * - a device refuses on every submission: `CASE_OPERATION_SESSION_UNAVAILABLE`
 *   reason `target`, a case id of the case a menu chooses on a form that
 *   chooses none (a survey, a registration); `CASE_OPERATION_TARGET_INVALID`
 *   reason `blank-target`, a case id that is a blank literal; and
 *   `CASE_OPERATION_LINK_INVALID` reason `self-link`, a link of the block's
 *   case to itself. The case id is blank on every submission in the first
 *   two, which HQ's server refuses (`form_processor/casedb_base.py::get`,
 *   `IllegalCaseId`), and Core refuses an update or close of no case
 *   (`CaseXmlParser.loadCase`) and a case's link to itself
 *   (`CaseXmlParser.indexCase`), on Android and in Web Apps
 *   (`FormplayerCaseXmlParser`);
 * - `CASE_OPERATION_SESSION_UNAVAILABLE` reasons `link-target` and
 *   `case-read`: a link to the case a menu chooses, or a value, condition or
 *   case id expression that reads that case, on a form that chooses none. The
 *   form's entry holds no such case, so the link is blank, which Core and HQ's
 *   server take as no link (`CaseXmlParser.indexCase`,
 *   `update_strategy.py::_apply_index_action`), and the read reads nothing;
 * - `CASE_OPERATION_TARGET_TYPE_MISMATCH` reason `declared-type`: a block that
 *   names the case it changes, or a link that names the case it points to, by
 *   a type other than the one the case holds there, with no type change
 *   behind it. Neither runtime reads a block's `vellum:case_type`, and both
 *   keep a link's `case_type` as written (Core's `CaseIndex`, HQ's
 *   `CommCareCaseIndex.referenced_type`);
 * - `CASE_OPERATION_TARGET_INVALID` reason `id-of-target`: a case id
 *   expression that reads the id of a case the form creates, which Nova holds
 *   only as that create's own target;
 * - `CASE_OPERATION_AMBIGUOUS_REFERENCE` and
 *   `CASE_OPERATION_REPEAT_CORRELATION`: a change that reads the case a
 *   create of a repeat makes from outside that repeat's rows (a change at the
 *   root, or in another repeat), or a value of a repeat's answer from outside
 *   it. Each row of the repeat holds its own case and answer, and Nova holds
 *   such a read only in the same row, so the expression is outside Nova's
 *   typed vocabulary, the entry the expression stage gives a value it cannot
 *   hold; a create keyed by such an answer is the authored create id's;
 * - `MULTI_SELECT_SESSION_OPERATION_LINK` and
 *   `MULTI_SELECT_APP_OPERATION_CASE_READ`: on a form of a menu that chooses
 *   several cases, a change that runs once for the form and links to, or
 *   reads, "the" chosen case, which the form holds as a set
 *   (`validator/rules/multiSelect.ts::multiSelectFormSemantics`).
 *
 * The gate's other refusals of a change on its own are a reader stage's,
 * where it reads the change (a slot's expression, a key, a link's name, a
 * create's key), and the case management tests hold every reading to the
 * whole gate (`__tests__/heldReading.ts`).
 */
/** A Save to Case expression outside Nova's typed vocabularies, its case id,
 *  owner, conditions and values alike. */
const OUTSIDE_VOCABULARY =
	EXPRESSION_CLAIMS[
		"savetocase-expressions-outside-nova-s-typed-vocabularies-case-id"
	];

/** The Save to Case updates of the worker's record that another update of
 *  that record accompanies: in the form itself, or in an entry that shares
 *  the form and loads the worker's record in place of one of its cases. A
 *  load with nothing to save sends no block and accompanies nothing. */
function workerUpdatesBesideAnother(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
): {
	/** Beside Case Management's worker update, another block, or a load of an
	 *  entry that shares the form. */
	readonly held: ReadonlySet<Uuid>;
	/** Beside an Advanced action of the form itself on the worker's record. */
	readonly besideAdvanced: ReadonlySet<Uuid>;
} {
	const form = doc.forms[formUuid];
	const moduleUuid = moduleUuidOfForm(doc, formUuid);
	const menuCaseType =
		moduleUuid === undefined ? undefined : doc.modules[moduleUuid]?.caseType;
	if (form === undefined) return { held: new Set(), besideAdvanced: new Set() };
	const sends = (op: CaseOperation) =>
		op.action === "own"
			? ownCaseOperationHasEffects(op)
			: op.placement?.kind !== "advanced" ||
				(op.writes?.length ?? 0) > 0 ||
				op.rename !== undefined ||
				op.owner !== undefined;
	const readings = [
		operations.filter((op) => addressesWorkerRecord(form, op, menuCaseType)),
		...Object.values(doc.forms)
			.filter((entry) => entry.shadowOf?.form === formUuid)
			.map((entry) =>
				operations.filter(
					(op) =>
						entryOperationCaseType(doc, entry.uuid, op) === USERCASE_CASE_TYPE,
				),
			),
	];
	const held = new Set<Uuid>();
	const besideAdvanced = new Set<Uuid>();
	for (const [index, worker] of readings.entries()) {
		const sent = worker.filter(sends);
		if (sent.length < 2) continue;
		const advanced =
			index === 0 &&
			sent.some((op) => op.placement?.kind === "advanced") &&
			!walkedBesideAdvancedWorkerLoad(doc, formUuid, sent);
		for (const op of sent)
			if (op.placement?.kind === "save-to-case")
				(advanced ? besideAdvanced : held).add(op.uuid);
	}
	for (const uuid of besideAdvanced) held.delete(uuid);
	return { held, besideAdvanced };
}

/** Whether `sent`, the changes of a form that send an update of the
 *  worker's record, is the shape CommCare HQ's editor makes and both case
 *  processors walk: one Advanced load of the record and one Save to Case
 *  update of it in a repeat no other repeat holds, each with no block
 *  condition and no change but property writes, every write saved on every
 *  run (no condition of its own, no "only if changed", no present-answer
 *  check, no write through a link or from a linked record) and keeping its
 *  value's own class. HQ's build appends the Advanced action after the
 *  authored blocks (`app_manager/xform.py::XForm._create_casexml`), and
 *  writes the load's property whenever its question exists, blank or not
 *  (`xform.py::CaseBlock.add_case_updates`, `count(path) > 0`); Core's runtime
 *  applies the blocks in that order and HQ's server case processing keeps it
 *  for one case's updates, so both keep the Advanced load's value, a blank
 *  final answer included
 *  (`proof/editors/test_save_to_case_worker_condition.py::
 *  test_repeated_save_to_case_and_advanced_worker_load_update_one_profile`,
 *  `managed`, with 0 and 2 rows). How the repeat counts its rows changes no
 *  block. A block at the form's root, under a condition of its own, in a
 *  repeat inside another, or beside a second block; a write under a
 *  condition, saved only if changed or only when its answer is present; one
 *  that renames the record, sets its owner, links or closes it; and an
 *  Advanced change that does more than write properties, have no such
 *  exhibit. */
function walkedBesideAdvancedWorkerLoad(
	doc: BlueprintDoc,
	formUuid: Uuid,
	sent: readonly CaseOperation[],
): boolean {
	const plainWrite = (write: NonNullable<CaseOperation["writes"]>[number]) =>
		write.condition === undefined &&
		write.onlyIfChanged === undefined &&
		write.requiresPresentAnswer === undefined &&
		write.via === undefined &&
		write.fromLinkedRecord === undefined &&
		write.nativeScalar === undefined &&
		write.untypedAnswer === undefined;
	const onlyWrites = (op: CaseOperation) =>
		op.action === "update" &&
		op.target.kind === "worker-record" &&
		op.rename === undefined &&
		op.owner === undefined &&
		op.ownerCondition === undefined &&
		op.closeAfter === undefined &&
		op.closeCondition === undefined &&
		op.retype === undefined &&
		op.retypeExpression === undefined &&
		op.links === undefined &&
		op.condition === undefined &&
		(op.writes ?? []).every(plainWrite);
	const advanced = sent.filter((op) => op.placement?.kind === "advanced");
	const blocks = sent.filter((op) => op.placement?.kind === "save-to-case");
	const [block] = blocks;
	const scope =
		block?.forEach === undefined
			? undefined
			: caseOperationRepeatScopes(doc, formUuid).find(
					({ repeat }) => repeat === block.forEach?.repeat,
				);
	return (
		advanced.length === 1 &&
		blocks.length === 1 &&
		sent.length === 2 &&
		[...advanced, ...blocks].every(onlyWrites) &&
		scope !== undefined &&
		scope.parentRepeat === undefined
	);
}

/**
 * `doc` with the reading's mark (`CaseOperationWrite.reservedName`) on each
 * write exactly where it needs one
 * (`domain/caseWriteMark.ts::caseWriteMarkFlips`, the rule the reducer
 * settles every batch by): the block reads every write of the recorded
 * opening day marked (`saveToCase.ts::operationOf`), so its value is read as
 * the block saves it, and this drops the mark where it changes no verdict
 * (judged with the reading's own data table types, as the commit gate is),
 * so a write Nova's emission prints reads back as it was. Only a change
 * written as a Save to Case block gains one. `doc` itself where every mark
 * already stands as it should.
 */
function settleHeldOpeningDays(
	ctx: ReadContext,
	doc: BlueprintDoc,
): BlueprintDoc {
	let proposal: BlueprintDoc | undefined;
	const propose = (
		changes: ReadonlyMap<Uuid, readonly CaseWriteMarkFlip[]>,
	) => {
		proposal = withCandidate(doc, (draft) => {
			for (const [uuid, flips] of changes)
				applyCaseWriteMarkFlips(draft.forms[uuid].caseOperations, flips);
		});
		return proposal;
	};
	const changes = caseWriteMarkPlan(
		doc,
		Object.values(doc.forms).map((form) => form.uuid),
		(operation) => operation.placement?.kind === "save-to-case",
		{
			tables: lookupTypes({ lookup: ctx.input.lookup.definitions }),
			visit: () => chargeWork("visit", 1),
			propose,
		},
	);
	if (!changes) {
		ctx.accounting.defect(
			appPlace(),
			"schema:Form.actions",
			readerDefect.unsettledCaseWriters(appPlace()),
		);
		return doc;
	}
	return proposal ?? (changes.size ? propose(changes) : doc);
}

function settleCaseChanges(
	ctx: ReadContext,
	doc: BlueprintDoc,
	form: DraftForm,
): void {
	let operations: readonly CaseOperation[] =
		doc.forms[form.uuid]?.caseOperations ?? [];
	if (operations.length === 0) return;
	const workerOrder = basicWorkerWriteOrder(doc, form.uuid);
	if (workerOrder !== undefined) {
		const revised = orderBasicWorkerWrites(operations, workerOrder);
		if (revised !== operations) {
			doc = withCandidate(doc, (draft) => {
				draft.forms[form.uuid].caseOperations = [...revised];
			});
			ctx.doc = doc;
			operations = revised;
		}
	}
	if (workerOrder !== undefined) {
		const authored = new Set(workerOrder.authored);
		for (const proposal of saveToCaseReading(form)?.proposals ?? []) {
			if (authored.has(proposal.uuid))
				form.xform?.cursor.within(
					{ element: proposal.block.element },
					SAVE_TO_CASE_CLAIMS.basicWorkerWriteOverlap,
					["mug:SaveToCase"],
				);
		}
	}
	const moduleUuid = moduleUuidOfForm(doc, form.uuid);
	if (moduleUuid === undefined) return;
	const module = doc.modules[moduleUuid];
	const formDoc = doc.forms[form.uuid];
	const verdict = [
		...validateCaseOperations(doc, form.uuid, moduleUuid),
		...(module === undefined || formDoc === undefined
			? []
			: multiSelectFormSemantics(doc, formDoc, module, {
					moduleUuid,
					moduleName: module.name,
					formUuid: form.uuid,
					formName: formDoc.name,
				})),
	];
	const overlap = managedOwnPropertyOverlaps(doc, form.uuid);
	if (overlap !== undefined)
		for (const proposal of saveToCaseReading(form)?.proposals ?? []) {
			const written = overlap.authored.get(proposal.uuid);
			if (written !== undefined)
				form.xform?.cursor.within(
					{ element: proposal.block.element },
					overlap.formKind === "basic" &&
						formDoc?.type === "followup" &&
						!written.has("case_name") &&
						!written.has("owner_id")
						? SAVE_TO_CASE_CLAIMS.basicOwnTextOverlap
						: SAVE_TO_CASE_CLAIMS.managedOwnPropertyOverlap,
					["mug:SaveToCase"],
				);
		}
	// A block of the loaded case beside the own change: held where the own
	// change is Case Management's appended block and the two share a
	// property, which both platforms walk; not yet where the own change is a
	// Save to Case block itself or the block sets the case's name or owner or
	// closes it.
	const besideOwn = ownCaseChangesBesideOwn(doc, form.uuid);
	const ownUuid = operations.find((one) => one.action === "own")?.uuid;
	const ownManaged =
		ownUuid !== undefined &&
		isManagedSelectedCasePlacement(
			planPlacements(doc, form.uuid).placements.get(ownUuid)?.placement,
		);
	const besideOwnUnwalked = new Set(
		[...besideOwn]
			.filter(
				([, shared]) =>
					!ownManaged ||
					shared.some((facet) =>
						["case_name", "owner_id", "close"].includes(facet),
					),
			)
			.map(([uuid]) => uuid),
	);
	for (const proposal of saveToCaseReading(form)?.proposals ?? [])
		if (besideOwn.has(proposal.uuid) && !besideOwnUnwalked.has(proposal.uuid))
			form.xform?.cursor.within(
				{ element: proposal.block.element },
				SAVE_TO_CASE_CLAIMS.ownCaseBeside,
				["mug:SaveToCase"],
			);
	// A change that may meet a type an earlier change gives its case, and
	// the earlier change's block: both held as written.
	const typesMet = analyzeCaseOperationTargetOrder(
		doc,
		form.uuid,
		operations,
		planPlacements(doc, form.uuid).placements,
	).typeChangesMet;
	const meeting = new Set<Uuid>(
		[...typesMet].flatMap(([uuid, met]) => [uuid, ...met.changes]),
	);
	for (const proposal of saveToCaseReading(form)?.proposals ?? [])
		if (meeting.has(proposal.uuid))
			form.xform?.cursor.within(
				{ element: proposal.block.element },
				ORDER_CLAIMS.typeChangeMet,
				["mug:SaveToCase"],
			);
	// A Save to Case update of the worker's record beside another update of
	// it, in this form or in an entry that shares it: held as written.
	const besideWorker = workerUpdatesBesideAnother(doc, form.uuid, operations);
	for (const proposal of saveToCaseReading(form)?.proposals ?? [])
		if (besideWorker.held.has(proposal.uuid))
			form.xform?.cursor.within(
				{ element: proposal.block.element },
				SAVE_TO_CASE_CLAIMS.workerBeside,
				["mug:SaveToCase"],
			);
	const authoredWorker = new Set(workerOrder?.authored);
	const orderDifferences = readingOrderDifferences(doc, form.uuid);
	const beside = positionedChangesBesideCaseManagement(
		doc,
		form.uuid,
		orderDifferences,
	);
	for (const proposal of saveToCaseReading(form)?.proposals ?? [])
		if (
			beside.has(proposal.uuid) &&
			overlap?.authored.get(proposal.uuid) === undefined &&
			!authoredWorker.has(proposal.uuid)
		)
			form.xform?.cursor.within(
				{ element: proposal.block.element },
				ORDER_CLAIMS.mixedPosition,
				["mug:SaveToCase"],
			);
	const operationOf = (finding: { readonly details?: unknown }) => {
		const uuid = detail(finding, "operationUuid");
		return operations.find((one) => one.uuid === uuid);
	};
	// Each finding at the form, with the changes the gate names it of.
	const formFindings = new Map<Claim<"refuse">, (Uuid | undefined)[]>();
	let named: Uuid | undefined;
	const atForm = {
		add(claim: Claim<"refuse">): void {
			formFindings.set(claim, [...(formFindings.get(claim) ?? []), named]);
		},
	};
	const atBlock = new Map<Uuid, Claim<"refuse">>();
	// A device's refusal of the block stands over any other finding of it.
	const refuseBlock = (uuid: Uuid, claim: Claim<"refuse">) => {
		if (claim === SAVE_TO_CASE_CLAIMS.deviceRefuses || !atBlock.has(uuid))
			atBlock.set(uuid, claim);
	};
	// A block ahead of a registration's new case that writes what the own
	// change writes or closes the case. Where the own change is Case
	// Management's Basic registration, HQ's build appends its create after
	// every authored block (`app_manager/xform.py::XForm._create_casexml`)
	// under a fresh `uuid()`, so a block that runs reaches a case the device
	// does not hold, and Core stops the submission
	// (`CaseXmlParser.loadCase`). A reading holds no other change ahead of
	// the create (see above), so no other is named here.
	const own = operations.find((one) => one.action === "own");
	const ownPlacement =
		own === undefined
			? undefined
			: (own.placement ??
				planPlacements(doc, form.uuid).placements.get(own.uuid)?.placement);
	// Every other such refusal names a block another finding already stands
	// at (a block outside Nova's shape); one that names none is the reader's
	// own defect, kept until every finding is placed.
	const unplaced: { uuid: Uuid | undefined; code: string }[] = [];
	const ownCaseBeforeCreate = (
		block: CaseOperation | undefined,
		code: (typeof PLACED_GATE_REFUSALS)[number],
	) => {
		if (
			block !== undefined &&
			ownPlacement?.kind === "basic" &&
			ownPlacement.slot === "own" &&
			block.condition?.kind !== "match-none"
		)
			refuseBlock(block.uuid, SAVE_TO_CASE_CLAIMS.beforeManagedCreate);
		else unplaced.push({ uuid: named, code });
	};
	for (const uuid of besideOwnUnwalked)
		refuseBlock(uuid, SAVE_TO_CASE_CLAIMS.ownCaseBesideUnwalked);
	for (const uuid of besideWorker.besideAdvanced)
		refuseBlock(uuid, SAVE_TO_CASE_CLAIMS.workerBesideAdvanced);
	// Two blocks a device and HQ's server apply to one case in opposite
	// orders, neither a create, so the case may keep one value on the device
	// until the worker syncs and another at HQ: not yet held, since no walk
	// shows both results.
	for (const difference of orderDifferences)
		if (afterSyncUnwalked(doc, form.uuid, difference))
			for (const uuid of [difference.earlier, difference.later]) {
				named = uuid;
				atForm.add(ORDER_CLAIMS.afterSync);
			}
	for (const finding of verdict) {
		const operation = operationOf(finding);
		named = operation?.uuid;
		const block =
			operation?.placement?.kind === "save-to-case" ? operation : undefined;
		const reason = detail(finding, "reason");
		switch (finding.code) {
			case "CASE_CHANGE_POSITION_INVALID":
				if (operation !== undefined)
					refuseBlock(operation.uuid, OUTSIDE_VOCABULARY);
				break;
			case "CASE_OPERATION_TYPE_CHOICE_INVALID":
				if (block !== undefined)
					refuseBlock(block.uuid, SAVE_TO_CASE_CLAIMS.caseTypeXPath);
				break;
			// The reading sorts a form with no case effect layout into the
			// gate's scope order (`holdWireScopeOrder`), a layout holds every
			// change, and `saveToCase.ts::withTargetOrder` keeps a move across
			// scopes only where the moved order prints the source more closely;
			// no probed source reaches an order the gate refuses
			// (`__tests__/operationOrder.test.ts`). One that does, with no
			// other finding standing in the form, is the reader's own defect.
			case "CASE_OPERATION_EXECUTION_ORDER":
				unplaced.push({ uuid: named, code: finding.code });
				break;
			case "CASE_OPERATION_TARGET_TYPE_MISMATCH":
				if (reason === ("declared-type" satisfies TargetTypeMismatchReason))
					if (block !== undefined)
						refuseBlock(block.uuid, SAVE_TO_CASE_CLAIMS.declaredType);
					else atForm.add(SAVE_TO_CASE_CLAIMS.declaredType);
				else atForm.add(ORDER_CLAIMS.typeChange);
				break;
			case "CASE_WRITE_DUPLICATE_PROPERTY":
				if (reason === ("own-case" satisfies CaseWriteDuplicateReason))
					ownCaseBeforeCreate(block, "CASE_WRITE_DUPLICATE_PROPERTY");
				break;
			case "CASE_OPERATION_CLOSES_OWN_CASE":
				ownCaseBeforeCreate(block, "CASE_OPERATION_CLOSES_OWN_CASE");
				break;
			case "CASE_OPERATION_TARGET_INVALID":
				if (block === undefined) break;
				else if (reason === ("blank-target" satisfies TargetInvalidReason))
					refuseBlock(block.uuid, SAVE_TO_CASE_CLAIMS.deviceRefuses);
				else if (
					reason === ("before-managed-create" satisfies TargetInvalidReason)
				)
					refuseBlock(block.uuid, SAVE_TO_CASE_CLAIMS.beforeManagedCreate);
				else if (reason === ("id-of-target" satisfies TargetInvalidReason))
					refuseBlock(block.uuid, OUTSIDE_VOCABULARY);
				break;
			case "CASE_OPERATION_SESSION_UNAVAILABLE":
				if (block === undefined) break;
				refuseBlock(
					block.uuid,
					reason === ("target" satisfies SessionUnavailableReason)
						? SAVE_TO_CASE_CLAIMS.deviceRefuses
						: SAVE_TO_CASE_CLAIMS.readsMenuCase,
				);
				break;
			case "CASE_OPERATION_LINK_INVALID":
				if (
					block !== undefined &&
					reason === ("self-link" satisfies LinkInvalidReason)
				)
					refuseBlock(block.uuid, SAVE_TO_CASE_CLAIMS.deviceRefuses);
				break;
			case "CASE_OPERATION_AMBIGUOUS_REFERENCE":
			case "CASE_OPERATION_REPEAT_CORRELATION":
			case "MULTI_SELECT_SESSION_OPERATION_LINK":
			case "MULTI_SELECT_APP_OPERATION_CASE_READ":
				if (block !== undefined) refuseBlock(block.uuid, OUTSIDE_VOCABULARY);
				break;
			case "CAPTURE_CASE_WRITE_STANDARD_PROPERTY":
				if (block !== undefined) refuseBlock(block.uuid, OUTSIDE_VOCABULARY);
				break;
			case "CASE_OPERATION_RETYPE_UNSAFE":
				if (block?.action === "update") atForm.add(ORDER_CLAIMS.typeChange);
				break;
		}
	}
	const placeOf = (uuid: Uuid) =>
		saveToCaseBlockPlace(form, uuid) ?? form.place;
	// A finding at the form that names only changes a finding at their own
	// block refuses is that block's: the reading holds none of them, and the
	// block's finding names what to change.
	const refusedAtBlock = (uuid: Uuid | undefined) =>
		uuid !== undefined &&
		(atBlock.has(uuid) ||
			(saveToCaseBlockPlace(form, uuid) !== undefined &&
				ctx.accounting.hasFindingAt(placeOf(uuid))));
	for (const [claim, of] of formFindings)
		if (!of.every(refusedAtBlock)) ctx.accounting.finding(claim, form.place);
	for (const [uuid, claim] of atBlock) {
		const place = placeOf(uuid);
		if (!ctx.accounting.hasFindingAt(place)) {
			ctx.accounting.finding(claim, place);
		}
	}
	// An order the gate refuses is the form's, not one block's: a finding
	// standing anywhere in the form already keeps it from being held, and the
	// order of a reading with a refused change may follow from that change.
	const formPlace = form.place;
	const findingInForm = () =>
		formPlace.kind === "form" &&
		ctx.accounting
			.findings()
			.some(
				({ place }) =>
					(place.kind === "form" || place.kind === "question") &&
					place.menu === formPlace.menu &&
					place.form === formPlace.form,
			);
	for (const { uuid, code } of unplaced) {
		const place = uuid === undefined ? form.place : placeOf(uuid);
		if (
			!refusedAtBlock(uuid) &&
			!ctx.accounting.hasFindingAt(place) &&
			!(code === "CASE_OPERATION_EXECUTION_ORDER" && findingInForm())
		)
			ctx.accounting.defect(
				place,
				"mug:SaveToCase",
				readerDefect.gateRefusalUnplaced(place, code),
			);
	}
}

/**
 * After the binding: each preload's default written over the authored default it
 * replaces, every basic form's reading accepted over the bound document, its
 * scalar checks held to the emitter's, and its preloads judged.
 */
export function settleCaseManagement(ctx: ReadContext, app: DraftApp): void {
	const steps = settleCaseManagementSteps(ctx, app);
	while (!steps.next().done);
}

/** The forms `settleCaseManagementSteps` settles between two stops. */
const FORMS_SETTLED_PER_STEP = 100;

/** `settleCaseManagement`, stopping after its document's preparation, after
 *  every `FORMS_SETTLED_PER_STEP` forms and before the writers' types until it
 *  is resumed; the entry facts that differ are judged once every form is
 *  settled. */
export function* settleCaseManagementSteps(
	ctx: ReadContext,
	app: DraftApp,
): Generator<void, void, void> {
	yield* settleCaseManagementForms(ctx, app);
	settleEntryFactDifferences(ctx);
}

function* settleCaseManagementForms(
	ctx: ReadContext,
	app: DraftApp,
): Generator<void, void, void> {
	settlePreloadDefaults(
		ctx,
		app.modules.flatMap((module) => module.forms),
	);
	for (const module of app.modules)
		for (const form of module.forms) {
			settleDatetimeJoins(ctx, form);
			settleStraightDays(form, (caseType, property) =>
				everyWriterGivesADay(ctx, caseType, property),
			);
		}
	if (ctx.doc !== undefined) {
		const withClocks = clockBindingTrial(ctx, ctx.doc);
		const settled = settleWriterDeclarations(ctx, ctx.doc, withClocks);
		// Choose the binding against the settled properties before comparing
		// the action's question path or the block's calculation with the source.
		// A provisional mark could print a formatted instant as a bare
		// answer in the block we compare with the source.
		ctx.doc = settleHeldOpeningDays(
			ctx,
			withClocks(effectiveBooleanConditions(settled)),
		);
	}
	yield;
	const doc = ctx.doc;
	if (doc === undefined) {
		// No document to emit: each form's blocks stand as pass 1 read them,
		// and its `save` map is judged against them.
		for (const module of app.modules)
			for (const form of module.forms) settleSaveToCase(ctx, form);
		return;
	}
	let settled = 0;
	for (const module of app.modules) {
		settleAdvancedMenu(ctx, doc, module);
		for (const form of module.forms) {
			if (settled > 0 && settled % FORMS_SETTLED_PER_STEP === 0) yield;
			settled += 1;
			if (doc.forms[form.uuid] === undefined) {
				settleSaveToCase(ctx, form);
				continue;
			}
			if (form.docType === "Form" && basicCaseReading(form) !== undefined)
				settleBasicForm(ctx, doc, form);
			if (form.docType === "ShadowForm") {
				settleSharedEntry(ctx, ctx.doc ?? doc, module.uuid, form);
				continue;
			}
			if (form.docType === "AdvancedForm")
				settleAdvancedForm(ctx, ctx.doc ?? doc, form);
			// The selected case is known now. A clock supplied by a
			// preload alone must be typed before comparing its update.
			settleOpeningAssignments(ctx, form);
			settleSaveToCase(ctx, form);
			settlePreloads(ctx, form);
		}
	}
	// A case read in one menu can depend on a link written by any later
	// form. Check the changes against the final owners of all these links.
	ctx.doc = settleLinkOwners(ctx, ctx.doc ?? doc);
	for (const module of app.modules) {
		for (const form of module.forms) {
			if (form.docType === "ShadowForm" || !doc.forms[form.uuid]) continue;
			if (settled > 0 && settled % FORMS_SETTLED_PER_STEP === 0) yield;
			settled += 1;
			settleCaseChanges(ctx, ctx.doc ?? doc, form);
		}
	}
	yield;
	settleWriterTypes(ctx, app, ctx.doc ?? doc);
	// The writers' types settle the catalog a value's type reads, so each
	// opening day is judged again on the settled document.
	ctx.doc = settleHeldOpeningDays(ctx, ctx.doc ?? doc);
	claimParentIndicesAgainstSelections(ctx, ctx.doc ?? doc);
	claimUnlikeDeclarations(ctx, app, ctx.doc ?? doc);
	for (const module of app.modules)
		guardAdvancedKind(ctx, ctx.doc ?? doc, module);
}

/**
 * A change held by every type its case may hold, where those types do not
 * declare alike a property it writes, in a shape no walk shows: not yet held,
 * at the block, or at the form for Case Management's own change
 * (`validator/rules/caseOperations.ts::changesHeldAcrossUnlikeDeclarations`).
 * Judged once the writers' types have settled the catalog
 * (`catalog.ts::settleWriterTypes`), since a reading learns a property's kind
 * from the answers written to it.
 */
function claimUnlikeDeclarations(
	ctx: ReadContext,
	app: DraftApp,
	doc: BlueprintDoc,
): void {
	for (const module of app.modules)
		for (const form of module.forms) {
			if (doc.forms[form.uuid] === undefined) continue;
			const moduleUuid = moduleUuidOfForm(doc, form.uuid);
			if (moduleUuid === undefined) continue;
			for (const uuid of changesHeldAcrossUnlikeDeclarations(
				doc,
				form.uuid,
				moduleUuid,
				ctx.input.held?.caseTypes.declaredTypeOf,
			)) {
				const place = saveToCaseBlockPlace(form, uuid) ?? form.place;
				if (!ctx.accounting.hasFindingAt(place))
					ctx.accounting.finding(ORDER_CLAIMS.unlikeDeclarations, place);
			}
		}
}

// ── The entry facts ─────────────────────────────────────────────────────

/** A fact that differs at a menu or a form, judged once every stage before
 *  the settle of case management has raised its refusals. */
interface EntryFactDifference {
	readonly place: DraftForm["place"];
	readonly menu: number;
	readonly key: keyof HqEntryFacts | keyof HqMenuFacts;
}

const DIFFERENCES = new WeakMap<ReadContext, EntryFactDifference[]>();

function differencesOf(ctx: ReadContext): EntryFactDifference[] {
	let list = DIFFERENCES.get(ctx);
	if (list === undefined) {
		list = [];
		DIFFERENCES.set(ctx, list);
	}
	return list;
}

/**
 * Each fact that differs is `unrecognized` at its place, but where a finding
 * already stands there, whose absent slot is why it differs, or where a
 * finding anywhere in the same menu refuses a value the fact is read from (its
 * entry names a stored field of `hq/entryFacts.ts::factReadsSurfaceKey`): what
 * it refuses is left out of the document Nova emits, so the fact is claimed
 * under that refusal. A refusal of a condition or a value is raised only once
 * its expression is bound, so the facts are judged after the binding.
 */
function settleEntryFactDifferences(ctx: ReadContext): void {
	const index = inventoryIndex();
	const explained = ({ menu, key }: EntryFactDifference) =>
		ctx.accounting.findings().some((finding) => {
			if (!("menu" in finding.place) || finding.place.menu !== menu)
				return false;
			const keys =
				finding.code === "unrecognized"
					? [finding.detail.name ?? ""]
					: (index.entry(finding.code)?.surfaceKeys ?? []);
			return keys.some((surfaceKey) => factReadsSurfaceKey(key, surfaceKey));
		});
	for (const difference of differencesOf(ctx))
		if (
			!ctx.accounting.hasFindingAt(difference.place) &&
			!explained(difference)
		)
			ctx.accounting.circumstance("unrecognized", difference.place, {
				name: `entry-fact:${difference.key}`,
			});
	DIFFERENCES.delete(ctx);
}

/**
 * Compares the facts CommCare HQ's entry builder reads, menu by menu and
 * form by form, between the source and Nova's emission of the document the
 * drafts give before any expression is bound (`provisionalDocument`): run
 * once every slot a fact reads is written and nothing is bound. Each form
 * that differs is listed in `ctx.facts.entryFactsRefused`, and each difference
 * no finding of the loads names is judged after the binding
 * (`settleEntryFactDifferences`).
 */
export function compareEntryFacts(ctx: ReadContext, app: DraftApp): void {
	const steps = compareEntryFactsSteps(ctx, app);
	while (!steps.next().done);
}

/** `compareEntryFacts`, stopping between the source's facts, Nova's emission
 *  and the emission's facts until it is resumed. */
export function* compareEntryFactsSteps(
	ctx: ReadContext,
	app: DraftApp,
): Generator<void, void, void> {
	const doc = provisionalDocument(ctx);
	const source = hqEntryFacts(ctx.input.source.raw);
	yield;
	let emitted: ReturnType<typeof hqEntryFacts>;
	try {
		const expansion = yield* readExpansionSteps(ctx, doc);
		yield;
		emitted = hqEntryFacts(expansion);
	} catch (error) {
		rethrowWorkStop(error);
		if (keepsRefusedCaseType(ctx)) return;
		ctx.accounting.defect(
			appPlace(),
			"schema:Application.modules",
			readerDefect.emissionThrew(appPlace(), "expandDoc"),
		);
		return;
	}
	const raise = (
		place: DraftForm["place"],
		module: DraftModule,
		key: keyof HqEntryFacts | keyof HqMenuFacts,
	) => differencesOf(ctx).push({ place, menu: module.index, key });
	for (const module of app.modules) {
		const a = source.menus.get(module.uniqueId);
		const b = emitted.menus.get(module.uniqueId);
		// A menu one of whose forms the reading refused whole holds fewer forms in the draft than
		// in the source, so its facts differ for that refusal, whose finding stands at the form.
		const formRefusedWhole =
			module.forms.length <
			(ctx.input.source.modules[module.index]?.forms.length ?? 0);
		if (a !== undefined && b !== undefined && !formRefusedWhole) {
			const key = menuFactsDifference(a, b);
			if (key !== undefined) raise(module.place, module, key);
		}
		for (const form of module.forms) {
			const readId =
				ctx.input.source.modules[form.menu]?.forms[form.index]?.readUniqueId;
			if (readId === undefined) continue;
			const stored = source.forms.get(readId);
			const ours = emitted.forms.get(readId);
			if (stored === undefined || ours === undefined) continue;
			// Child cases the reading dropped as no change of a case stand under that drop: HQ's
			// entry gives them only datums nothing the form holds reads.
			const facts = ctx.facts.childCasesUnread.includes(form.xmlns)
				? { ...stored, newChildCases: ours.newChildCases }
				: stored;
			const key = entryFactsDifference(facts, ours);
			if (key === undefined) continue;
			if (key === "loads") {
				if (
					!ctx.accounting.hasFindingAt(form.place) &&
					listFormRulesPlace(ctx, module) === undefined
				)
					differencesOf(ctx).push({
						place: form.place,
						menu: module.index,
						key,
					});
			} else if (key === "moduleKind") raise(module.place, module, key);
			else raise(form.place, module, key);
			ctx.facts.entryFactsRefused.push(form.uuid);
		}
	}
}
