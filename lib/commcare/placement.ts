/**
 * Where CommCare HQ keeps each case change of a form: a slot of the form's
 * Case Management settings (a basic slot), a load or an open action of an
 * advanced form's case actions, or a Save to Case block in the form's
 * source. The placement decides wire facts, so it lives here, and every
 * emitter reads it through `casePlacementPlan.ts::planFormCaseWire`.
 *
 * A form's kind is its menu's (`moduleKind.ts::emittedModuleKind`): a form
 * of a basic menu tries a basic slot, a form of an advanced menu an
 * advanced action (`advancedPlacement.ts`), and each falls back to Save to
 * Case. A form's subjects are its case operations and, where it cannot
 * share the own arm's place, its own close. Each subject keeps a held
 * placement (`CaseOperation.placement`, `Form.ownClosePlacement`) while that
 * placement still expresses it, and otherwise takes the first eligible
 * place, in the form's operation order. Which of the own arm and the creates
 * take a basic slot is the domain's one answer
 * (`lib/domain/basicCaseSlots.ts::basicCaseSlots`), which the entry's
 * session values read too; this module adds the worker's record, the
 * closes, the advanced actions and every Save to Case path. Save to Case is
 * always eligible, so every operation has a place.
 *
 * A create an after-submit link carries into another form
 * (`lib/domain/advancedEntryDatums.ts::carriedCreates`) needs a session datum, which
 * a Save to Case block never gives it, so a held block no longer expresses
 * it (`carried-create`).
 *
 * Pure, and memoized per document object (documents are replaced, never
 * changed in place) and per options, as `planGeneratedNodes` is.
 */

import {
	type AdvancedPlacement,
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	type CaseOperation,
	type CasePlacement,
	caseHasSubmittedAttribution,
	type FormCaseScalarText,
	type FormCaseSelection,
	formCaseScalarText,
	isCaseOperationIdentifier,
	isStandardCaseListProperty,
	opensWithWorkerValue,
	operationSavesOnlyChanged,
	type PlacementIneligibility,
	type SaveToCasePlacement,
	sameCasePlacement,
	type Uuid,
} from "@/lib/domain";
import {
	type AdvancedLoadRef,
	advancedLoadChain,
	advancedLoadOf,
	carriedCreates,
	explicitFormCaseSelections,
	heldImplicitSelectionTag,
	loadClause,
	openActionClause,
	opensCase,
	ownFormSelectionIndex,
} from "@/lib/domain/advancedEntryDatums";
import {
	answerOverBy,
	documentAnswer,
	documentAnswerBy,
} from "@/lib/domain/answers";
import {
	appendedNameTaken,
	type BasicCaseSlots,
	basicCaseSlots,
	type CaseSlotFacts,
	type ConditionScope,
	caseSlotFacts,
	type FormCaseScope,
	formCaseScope,
	isWorkerRecordUpdate,
	needsCaseBlock,
	ownSlotReasons,
	type PlannedBasicSubcase,
	type StatedCondition,
	SUBJECT_CANNOT_HOLD,
	saveToCasePlacementHasScope,
	sharingCloses,
	stateCondition,
	subcaseReasons,
	USERCASE_BLOCK_NAME,
	usercaseSlotReasons,
} from "@/lib/domain/basicCaseSlots";
import type { Expression } from "@/lib/domain/expression/types";
import { suffixUntilFree } from "@/lib/domain/idSlug";
import { submittedAction } from "@/lib/domain/submittedAnswerName";
import { USERCASE_CASE_TYPE } from "@/lib/domain/usercase";
import { openActionViewBefore } from "./advancedPlacement";
import type { PlannedLoad } from "./advancedSelections";
import { allocateAdvancedTags } from "./advancedTags";
import { emittedModuleKind } from "./moduleKind";
import {
	authoredCaseChangePaths,
	collectFieldLocations,
	saveToCaseBlockShape,
} from "./xform/caseOps";
import { descendFormPathIntoField, FormPath } from "./xform/formPath";
import { planGeneratedNodes } from "./xform/generatedNodes";

export type {
	PlannedBasicSubcase,
	StatedCondition,
} from "@/lib/domain/basicCaseSlots";

/** One thing of a form that takes a place: an operation, or the own close. */
export type PlacementSubject =
	| { readonly kind: "operation"; readonly operationUuid: Uuid }
	| { readonly kind: "own-close" };

/** A subject's key in `FormPlacements.placements`. */
export type PlacementSubjectKey = Uuid | "own-close";

export function placementSubjectKey(
	subject: PlacementSubject,
): PlacementSubjectKey {
	return subject.kind === "own-close" ? "own-close" : subject.operationUuid;
}

export interface PlannedPlacement {
	readonly placement: CasePlacement;
	/** The subject's stored placement, kept because it still expresses it. */
	readonly held: boolean;
	/** A subject sharing another operation's place: a close as a basic
	 *  subcase's or an open action's `close_condition`, the own close written
	 *  in the own arm's place, or a later change of a case an advanced load
	 *  already carries a change of, which names the first. */
	readonly sharesWith?: Uuid;
}

/**
 * A subject whose stored placement no longer expresses it. The plan places
 * it as if unheld, so every emitter still gets a total answer; the gate
 * refuses the document (`HELD_PLACEMENT_INEXPRESSIBLE`), and the move
 * planner states where it goes.
 */
export interface InexpressibleHold {
	readonly subject: PlacementSubject;
	readonly held: CasePlacement;
	/** Every failed condition, the first in table order first. */
	readonly reasons: readonly [
		PlacementIneligibility,
		...PlacementIneligibility[],
	];
}

/** One open action of an advanced form, in `open_cases` order. */
export interface PlannedOpenAction {
	readonly tag: string;
	/** The create, or the registration's own arm. */
	readonly operationUuid: Uuid;
	readonly caseType: string;
	/** The `forEach` repeat it runs in; absent at the form root. */
	readonly repeat?: Uuid;
	/** Written at its repeat row's own `case`: the repeat holds fewer than
	 *  two open actions with indices (`xform.py::get_action_path`). */
	readonly row: boolean;
}

/** An advanced form's actions, each by the tag its placements hold. */
export interface AdvancedFormActionsPlan {
	readonly loads: readonly PlannedLoad[];
	readonly opens: readonly PlannedOpenAction[];
}

export interface FormPlacements {
	/** The form's kind, its menu's unless the options fix it. */
	readonly formKind: "basic" | "advanced";
	readonly placements: ReadonlyMap<PlacementSubjectKey, PlannedPlacement>;
	/** An advanced form's loads and open actions. */
	readonly advanced?: AdvancedFormActionsPlan;
	/** Every held subject the plan could not keep where it is held, in the
	 *  form's subject order: its operations, then its own close. */
	readonly inexpressible: readonly InexpressibleHold[];
}

export interface PlanPlacementsOptions {
	/** Fixes the form kind, so `moduleKind.ts::emittedModuleKind` can ask
	 *  what a basic form would give without asking itself. Absent: the
	 *  kind its menu is emitted as. */
	readonly moduleKind?: "basic" | "advanced";
	/** Operations kept out of every basic slot and every advanced action. */
	readonly excludeBasic?: ReadonlySet<Uuid>;
}

/** The row path of `repeatUuid` in its form: the scope a block placed in
 *  the repeat stands in. */
export function repeatRowPath(
	doc: BlueprintDoc,
	formUuid: Uuid,
	repeatUuid: Uuid,
): FormPath | undefined {
	const location = collectFieldLocations(doc, formUuid).get(repeatUuid);
	const field = doc.fields[repeatUuid];
	if (location === undefined || field?.kind !== "repeat") return undefined;
	return descendFormPathIntoField(field, location.path);
}

/**
 * What Case Management states for `condition` at the subject `scope`, or
 * `undefined` for an unconditional one. Throws where the condition is not
 * stateable; the plan reads it only for a placement it chose by it.
 */
export function statedCondition(
	doc: BlueprintDoc,
	formUuid: Uuid,
	condition: Expression | undefined,
	scope: ConditionScope,
): StatedCondition | undefined {
	const result = stateCondition(caseSlotFacts(doc, formUuid), condition, scope);
	if (result.reasons.length > 0)
		throw new Error(
			`Nova placed a condition of form ${formUuid} in Case Management, which cannot state it (${result.reasons.join(", ")}). The placement and the plan of the form's case changes must agree.`,
		);
	return result.stated;
}

function saveToCaseReasons(
	f: FormCaseScope,
	subject: PlacementSubject,
	placement: SaveToCasePlacement,
): PlacementIneligibility[] {
	const operation =
		subject.kind === "operation"
			? f.operations.find((op) => op.uuid === subject.operationUuid)
			: undefined;
	const reasons: PlacementIneligibility[] = [];
	const authored =
		operation === undefined
			? undefined
			: authoredCasePlacement(f, operation.uuid);
	if (authored !== undefined) {
		if (!sameCasePlacement(authored, placement))
			reasons.push({ reason: "block-shape" });
		return reasons;
	}
	const writes = operation?.writes ?? [];
	if (operation !== undefined && operationSavesOnlyChanged(operation))
		reasons.push({ reason: "only-if-changed" });
	if (writes.some((write) => write.via !== undefined))
		reasons.push({ reason: "via" });
	if (!saveToCasePlacementHasScope(f, placement, operation?.forEach?.repeat))
		reasons.push({ reason: "scope" });
	if (
		placement.path.length !==
		saveToCaseBlockShape(f.doc, f.formUuid, subject).length
	)
		reasons.push({ reason: "block-shape" });
	return reasons;
}

// ── The procedure ───────────────────────────────────────────────────────

interface CorePlan {
	readonly formKind: "basic" | "advanced";
	readonly placements: ReadonlyMap<PlacementSubjectKey, PlannedPlacement>;
	readonly subcases: readonly PlannedBasicSubcase[];
	readonly ownBasic: boolean;
	readonly sharers: ReadonlyMap<Uuid, CaseOperation>;
	readonly advanced?: AdvancedFormActionsPlan;
	/** An advanced form's action tags, each with the operation whose hold
	 *  gave it, where one did. */
	readonly advancedTags?: ReadonlyMap<string, Uuid | undefined>;
}

interface CoreOptions {
	readonly exclude: ReadonlySet<Uuid>;
	/** Plans this operation in a basic subcase slot where it is eligible,
	 *  whatever the exclusions say. */
	readonly forceBasic?: Uuid;
	/** The creates an after-submit link carries into another form. */
	readonly carried: ReadonlySet<Uuid>;
}

/** A form placed entirely in ordinary own and child actions needs only its
 * slot choices. A mixed plan uses these same choices in operation order and
 * resolves generated paths and held blocks against the current document. */
const basicActions = answerOverBy(
	"basic action placements",
	(facts: CaseSlotFacts) => facts,
	(slots: BasicCaseSlots, facts: CaseSlotFacts): CorePlan => {
		const placements = new Map<PlacementSubjectKey, PlannedPlacement>();
		const { subcases, sharers, ownBasic } = slots;
		const own = slots.own;
		if (own?.kind === "basic") {
			for (const op of facts.operations)
				if (op.action === "own") {
					placements.set(op.uuid, {
						placement:
							own.held &&
							op.placement?.kind === "basic" &&
							op.placement.slot === "own"
								? op.placement
								: { kind: "basic", slot: "own" },
						held: own.held,
					});
				}
		}
		const byUuid = new Map(
			subcases.map((subcase) => [subcase.operationUuid, subcase]),
		);
		for (const op of facts.operations) {
			if (op.action !== "create") continue;
			const choice = slots.creates.get(op.uuid);
			const subcase = byUuid.get(op.uuid);
			if (choice?.kind !== "basic" || !subcase || subcase.inSource) continue;
			placements.set(op.uuid, {
				placement: subcase.row
					? { kind: "basic", slot: "subcase-row" }
					: { kind: "basic", slot: "subcase", index: subcase.index },
				held: choice.held,
			});
		}
		return { formKind: "basic", placements, subcases, ownBasic, sharers };
	},
);

function planCore(f: FormCaseScope, options: CoreOptions): CorePlan {
	const placements = new Map<PlacementSubjectKey, PlannedPlacement>();
	const nodes = planGeneratedNodes(f.doc, f.formUuid);
	const slots = basicCaseSlots(f.doc, f.formUuid, {
		exclude: options.exclude,
		carried: options.carried,
		...(options.forceBasic !== undefined && {
			forceBasic: options.forceBasic,
		}),
	});
	const actions = basicActions(slots, caseSlotFacts(f.doc, f.formUuid));
	if (!f.closesOwn && actions.placements.size === f.operations.length)
		return actions;
	const excluded = (uuid: Uuid) =>
		options.forceBasic !== uuid && options.exclude.has(uuid);
	const derivedPath = (subject: PlacementSubject): SaveToCasePlacement =>
		derivedSaveToCase(f, subject, nodes);
	const keepSaveToCase = (
		subject: PlacementSubject,
		held: CasePlacement | undefined,
	): PlannedPlacement | undefined =>
		held?.kind === "save-to-case" &&
		saveToCaseReasons(f, subject, held).length === 0
			? { placement: held, held: true }
			: undefined;
	const asSubject = (op: CaseOperation): PlacementSubject => ({
		kind: "operation",
		operationUuid: op.uuid,
	});
	/** The own arm's or a create's Save to Case place: its held block, or
	 *  the one the allocator gives it. */
	const positioned = (op: CaseOperation): PlannedPlacement | undefined => {
		const placement = authoredCasePlacement(f, op.uuid);
		return placement === undefined
			? undefined
			: {
					placement,
					held:
						op.placement !== undefined &&
						sameCasePlacement(op.placement, placement),
				};
	};
	const saveToCaseOf = (op: CaseOperation, held: boolean): PlannedPlacement =>
		positioned(op) ??
		(held && op.placement?.kind === "save-to-case"
			? { placement: op.placement, held: true }
			: { placement: derivedPath(asSubject(op)), held: false });

	// The own arm and the worker's record take their slots first: each slot
	// has one subject, and the subcases read whether the own arm is basic.
	let usercaseTaken = false;
	for (const op of f.operations) {
		if (op.action === "own") {
			placements.set(
				op.uuid,
				actions.placements.get(op.uuid) ??
					saveToCaseOf(op, slots.own?.held === true),
			);
		} else if (isWorkerRecordUpdate(op)) {
			const eligible =
				!usercaseTaken && usercaseSlotReasons(f, op).length === 0;
			const kept =
				op.placement?.kind === "basic" && op.placement.slot === "usercase"
					? eligible
						? { placement: op.placement, held: true }
						: undefined
					: keepSaveToCase(asSubject(op), op.placement);
			// An unheld update takes the slot only where no author's name
			// stands at the `commcare_usercase` HQ's build appends; a held
			// one keeps it, and the gate refuses the name.
			const planned =
				kept ??
				(!excluded(op.uuid) &&
				eligible &&
				!appendedNameTaken(f, USERCASE_BLOCK_NAME, undefined)
					? {
							placement: { kind: "basic", slot: "usercase" } as const,
							held: false,
						}
					: { placement: derivedPath(asSubject(op)), held: false });
			placements.set(op.uuid, planned);
			if (planned.placement.kind === "basic") usercaseTaken = true;
		}
	}

	// Creates: the domain's choice, each basic subcase at its slot.
	const { subcases, sharers, ownBasic } = slots;
	const subcaseByUuid = new Map(subcases.map((s) => [s.operationUuid, s]));
	for (const op of f.operations) {
		if (op.action !== "create") continue;
		const choice = slots.creates.get(op.uuid);
		const subcase = subcaseByUuid.get(op.uuid);
		const action = actions.placements.get(op.uuid);
		if (action !== undefined) placements.set(op.uuid, action);
		else if (choice?.kind === "basic" && subcase?.inSource) {
			const scope =
				op.forEach === undefined
					? FormPath.root(f.form.dataRootName)
					: (repeatRowPath(f.doc, f.formUuid, op.forEach.repeat) ??
						FormPath.root(f.form.dataRootName));
			// The block runs once per selected case, in the selected-case
			// row's operations group, named in the operations namespace of
			// its authored scope.
			const path: SaveToCasePlacement["path"] = [
				nodes.selectedCases(scope),
				"item",
				nodes.operations(scope.child(nodes.selectedCases(scope)).child("item")),
				nodes.subcase(subcase.index, scope),
			];
			placements.set(op.uuid, {
				placement: {
					kind: "save-to-case",
					...(op.forEach !== undefined && { repeat: op.forEach.repeat }),
					path,
				},
				held: false,
			});
		} else {
			placements.set(op.uuid, saveToCaseOf(op, choice?.held === true));
		}
	}

	// Every other operation: a close sharing a basic subcase, else its own
	// Save to Case block.
	const sharedBy = new Map<Uuid, Uuid>();
	for (const [createUuid, close] of sharers)
		sharedBy.set(close.uuid, createUuid);
	for (const op of f.operations) {
		if (placements.has(op.uuid)) continue;
		const authored = positioned(op);
		if (authored !== undefined) {
			placements.set(op.uuid, authored);
			continue;
		}
		const createUuid = sharedBy.get(op.uuid);
		const shared =
			createUuid === undefined ? undefined : placements.get(createUuid);
		const subcase =
			createUuid === undefined ? undefined : subcaseByUuid.get(createUuid);
		if (
			createUuid !== undefined &&
			shared !== undefined &&
			shared.placement.kind === "basic" &&
			subcase !== undefined &&
			!subcase.inSource
		) {
			placements.set(op.uuid, {
				placement: shared.placement,
				held:
					op.placement !== undefined &&
					sameCasePlacement(op.placement, shared.placement),
				sharesWith: createUuid,
			});
			continue;
		}
		placements.set(
			op.uuid,
			keepSaveToCase(asSubject(op), op.placement) ?? {
				placement: derivedPath(asSubject(op)),
				held: false,
			},
		);
	}

	// The own close: its own held block first; else the own arm's
	// place where that place can carry it; else a close-only block.
	if (f.closesOwn && f.own !== undefined) {
		const ownCloseSubject: PlacementSubject = { kind: "own-close" };
		const held = f.form.ownClosePlacement;
		const ownPlanned = placements.get(f.own.uuid);
		const keptHeld =
			held === undefined
				? undefined
				: ownCloseReasons(f, held).length === 0
					? {
							placement: held,
							held: true,
						}
					: undefined;
		const shares =
			ownPlanned !== undefined &&
			(ownPlanned.placement.kind === "basic"
				? stateCondition(f, f.form.closeCondition, {
						own: true,
						repeat: undefined,
					}).reasons.length === 0
				: !f.severalCases);
		placements.set(
			"own-close",
			keptHeld ??
				(shares && ownPlanned !== undefined && f.own !== undefined
					? {
							placement: ownPlanned.placement,
							held: false,
							sharesWith: f.own.uuid,
						}
					: { placement: derivedPath(ownCloseSubject), held: false }),
		);
	}
	return { formKind: "basic", placements, subcases, ownBasic, sharers };
}

function ownCloseReasons(
	f: FormCaseScope,
	placement: CasePlacement,
): PlacementIneligibility[] {
	if (!f.closesOwn) return [{ reason: "no-close" }];
	if (placement.kind !== "save-to-case") return [SUBJECT_CANNOT_HOLD];
	return saveToCaseReasons(f, { kind: "own-close" }, placement);
}

/** An unheld case change needs a wrapper that stays ordinary on either platform.
 * Existing published places keep their original names and are checked against
 * the declaration. The operation's own ID still identifies it in every editor. */
function receiverSafeOperationName(facts: CaseSlotFacts, id: string): string {
	// Placement also runs against candidates still awaiting identifier validation.
	if (!isCaseOperationIdentifier(id)) return "invalid_case_operation";
	if (!submittedAction(id)) return id;
	const taken = new Set(facts.operations.map((op) => op.id));
	for (const op of facts.operations)
		if (op.placement?.kind === "save-to-case")
			for (const name of op.placement.path) taken.add(name);
	return suffixUntilFree(`save_${id}`, taken);
}

/**
 * The Save to Case place today's allocator gives a subject: the wrappers of
 * `saveToCaseBlockShape`, each named by `planGeneratedNodes` (which has
 * reserved every held path's segment first), and the block named by the
 * operation's id.
 */
function authoredCasePlacement(
	f: FormCaseScope,
	operationUuid: Uuid,
): SaveToCasePlacement | undefined {
	const located = authoredCaseChangePaths(f.doc, f.formUuid).get(operationUuid);
	if (located === undefined) return undefined;
	const scope =
		located.repeat === undefined
			? undefined
			: repeatRowPath(f.doc, f.formUuid, located.repeat);
	const names = located.path
		.segments()
		.slice(scope?.segments().length ?? 1)
		.map((segment) => segment.name);
	const [first, ...rest] = names;
	if (first === undefined) return undefined;
	const held = f.operations.find((op) => op.uuid === operationUuid)?.placement;
	// The layout owns where the block sits. Every other value describes how
	// the saved block behaves, and survives moving it within the form.
	const { repeat: _heldRepeat, ...metadata } =
		held?.kind === "save-to-case" ? held : { repeat: undefined };
	return {
		...metadata,
		kind: "save-to-case",
		...(located.repeat !== undefined && { repeat: located.repeat }),
		path: [first, ...rest],
	};
}

function derivedSaveToCase(
	f: FormCaseScope,
	subject: PlacementSubject,
	nodes: ReturnType<typeof planGeneratedNodes>,
): SaveToCasePlacement {
	const operation =
		subject.kind === "operation"
			? f.operations.find((op) => op.uuid === subject.operationUuid)
			: undefined;
	const authored =
		operation === undefined
			? undefined
			: authoredCasePlacement(f, operation.uuid);
	if (authored !== undefined) return authored;
	const repeat = operation?.forEach?.repeat;
	let scope =
		repeat === undefined
			? FormPath.root(f.form.dataRootName)
			: (repeatRowPath(f.doc, f.formUuid, repeat) ??
				FormPath.root(f.form.dataRootName));
	const authoredScope = scope;
	const segments: string[] = [];
	for (const segment of saveToCaseBlockShape(f.doc, f.formUuid, subject)) {
		let name: string;
		switch (segment) {
			case "selected-cases":
				name = nodes.selectedCases(authoredScope);
				break;
			case "selected-case":
				name = "item";
				break;
			case "operations":
				name = nodes.operations(scope);
				break;
			case "keyed":
				if (subject.kind !== "operation")
					throw new Error(
						`Nova gave the own close of form ${f.formUuid} a keyed row. Only a create keyed by an answer stands in one.`,
					);
				name = nodes.keyed(subject.operationUuid);
				break;
			case "condition":
				name =
					subject.kind === "own-close"
						? nodes.conditionClose()
						: operation?.action === "own"
							? nodes.conditionUpdateSelectedCases()
							: nodes.condition(subject.operationUuid);
				break;
			case "block":
				name =
					subject.kind === "own-close"
						? f.severalCases
							? nodes.closeSelectedCases()
							: nodes.close()
						: operation?.action === "own" && f.severalCases
							? nodes.updateSelectedCases()
							: receiverSafeOperationName(f, operation?.id ?? "");
				break;
		}
		segments.push(name);
		scope = scope.child(name);
	}
	const [first, ...rest] = segments;
	if (first === undefined)
		throw new Error(
			`Nova found no Save to Case path for a case change of form ${f.formUuid}. Every block stands in an operations group, so its path has at least two segments.`,
		);
	return {
		kind: "save-to-case",
		...(repeat !== undefined && subject.kind === "operation" && { repeat }),
		path: [first, ...rest],
	};
}

// ── The advanced procedure ──────────────────────────────────────────────

/** Where an advanced form's change stands: a load or an open action, by
 *  position. */
type AdvancedSlot =
	| { readonly kind: "load"; readonly index: number }
	| { readonly kind: "open"; readonly index: number };

interface ActionState {
	/** The tag a kept hold gives the action. */
	held?: string;
	/** The first change placed on the action. */
	first?: Uuid;
}

/**
 * Every element name of the form's data root a case block HQ appends must
 * not take (`case_<tag>`): its root questions' ids, its root Connect block
 * ids and the first segment of every held Save to Case path at the root.
 * Nova's generated names all start `nova_`, so none is a `case_` name.
 */
function advancedRootNames(f: CaseSlotFacts): ReadonlySet<string> {
	const names = new Set<string>();
	for (const uuid of f.submittedChildren.get(f.formUuid) ?? []) {
		const field = f.slice.fields[uuid];
		if (field !== undefined) names.add(field.id);
	}
	for (const op of f.operations)
		if (
			op.placement?.kind === "save-to-case" &&
			op.placement.repeat === undefined &&
			op.placement.parent === undefined
		)
			names.add(op.placement.path[0]);
	const ownClose = f.form.ownClosePlacement;
	if (ownClose !== undefined && ownClose.parent === undefined)
		names.add(ownClose.path[0]);
	return names;
}

/** Every name the rows of `repeat` hold: its questions' ids and the first
 *  segment of each Save to Case block held there. */
function advancedRowNames(f: CaseSlotFacts, repeat: Uuid): ReadonlySet<string> {
	const names = new Set<string>();
	for (const uuid of f.submittedChildren.get(repeat) ?? []) {
		const field = f.slice.fields[uuid];
		if (field !== undefined) names.add(field.id);
	}
	for (const op of f.operations)
		if (
			op.placement?.kind === "save-to-case" &&
			op.placement.repeat === repeat &&
			op.placement.parent === undefined
		)
			names.add(op.placement.path[0]);
	return names;
}

/**
 * The procedure in a form of an advanced menu. In operation order, each
 * change keeps a held Save to Case block that still expresses it; else, if
 * it is not excluded, takes the load its target names or an open action,
 * where `advancedPlacement.ts` admits it; else takes Save to Case. A close of
 * a create placed on an open action shares that action. Then the actions are
 * tagged (`allocateAdvancedTags`): the chain's loads, the worker's, then the
 * open actions, a kept hold's tag first.
 */
function planAdvancedCore(f: FormCaseScope, options: CoreOptions): CorePlan {
	const nodes = planGeneratedNodes(f.doc, f.formUuid);
	const chain = advancedLoadChain(f.doc, f.formUuid);
	const excluded = options.exclude;
	const sharers = sharingCloses(f);
	const sharedBy = new Map<Uuid, Uuid>();
	for (const [createUuid, close] of sharers)
		sharedBy.set(close.uuid, createUuid);

	const explicit = explicitFormCaseSelections(f.doc, f.formUuid);
	const loads: Array<
		ActionState & {
			readonly caseType: string;
			readonly worker: boolean;
			readonly listModule: Uuid | null;
			readonly identifier?: string;
			readonly selection?: FormCaseSelection;
		}
	> =
		explicit?.map((selection) => ({
			caseType: selection.caseType,
			worker: selection.source.kind === "worker-record",
			listModule:
				selection.source.kind === "choose" ? selection.source.module : null,
			held: selection.tag,
			selection,
		})) ??
		chain.map((load) => ({
			caseType: load.caseType,
			worker: false,
			listModule: load.moduleUuid,
			held: heldImplicitSelectionTag(f.doc, f.formUuid, load.moduleUuid),
			...(load.identifier !== undefined && { identifier: load.identifier }),
		}));
	const opens: Array<
		ActionState & {
			readonly operationUuid: Uuid;
			readonly caseType: string;
			readonly repeat: Uuid | undefined;
			readonly indexed: boolean;
		}
	> = [];
	const view = new Map<
		Uuid,
		{ readonly repeat: Uuid | undefined; readonly indexed: boolean }
	>();
	const heldWorkerTag = heldImplicitSelectionTag(
		f.doc,
		f.formUuid,
		"worker-record",
	);
	const usedHeld = new Set(
		[...loads.map((load) => load.held), heldWorkerTag].filter(
			(tag) => tag !== undefined,
		),
	);
	const onAction = new Map<
		Uuid,
		{ readonly slot: AdvancedSlot; readonly sharesWith?: Uuid }
	>();
	const elsewhere = new Map<Uuid, PlannedPlacement>();
	const asSubject = (op: CaseOperation): PlacementSubject => ({
		kind: "operation",
		operationUuid: op.uuid,
	});
	const attach = (
		op: CaseOperation,
		slot: AdvancedSlot,
		state: ActionState,
	): void => {
		const held = op.placement;
		if (
			held?.kind === "advanced" &&
			state.held === undefined &&
			!usedHeld.has(held.tag)
		) {
			state.held = held.tag;
			usedHeld.add(held.tag);
		}
		onAction.set(op.uuid, {
			slot,
			...(state.first !== undefined && { sharesWith: state.first }),
		});
		state.first ??= op.uuid;
	};
	let workerLoad: number | undefined;
	const loadIndex = (ref: AdvancedLoadRef): number => {
		if (ref.kind === "chain") return ref.index;
		if (workerLoad === undefined) {
			workerLoad = loads.length;
			loads.push({
				caseType: USERCASE_CASE_TYPE,
				worker: true,
				held: heldWorkerTag,
				listModule: null,
			});
		}
		return workerLoad;
	};

	if (f.form.caseSelections === undefined && opensWithWorkerValue(f.form))
		loadIndex({ kind: "worker" });

	for (const op of f.operations) {
		const authored = authoredCasePlacement(f, op.uuid);
		if (authored !== undefined) {
			elsewhere.set(op.uuid, {
				placement: authored,
				held:
					op.placement !== undefined &&
					sameCasePlacement(op.placement, authored),
			});
			continue;
		}
		const createUuid = sharedBy.get(op.uuid);
		const shared =
			createUuid === undefined ? undefined : onAction.get(createUuid);
		if (createUuid !== undefined && shared?.slot.kind === "open") {
			onAction.set(op.uuid, { slot: shared.slot, sharesWith: createUuid });
			continue;
		}
		const held = op.placement;
		if (
			held?.kind === "save-to-case" &&
			!options.carried.has(op.uuid) &&
			saveToCaseReasons(f, asSubject(op), held).length === 0
		) {
			elsewhere.set(op.uuid, { placement: held, held: true });
			continue;
		}
		if (!excluded.has(op.uuid) || options.forceBasic === op.uuid) {
			const load = advancedLoadOf(f, op);
			if (load !== undefined && loadClause(f, op, load) === undefined) {
				const index = loadIndex(load);
				const state = loads[index];
				if (state !== undefined) {
					attach(op, { kind: "load", index }, state);
					continue;
				}
			}
			if (
				opensCase(f, op) &&
				openActionClause(f, op, { opens: view }) === undefined
			) {
				const repeat = op.action === "create" ? op.forEach?.repeat : undefined;
				const indexed = (op.links ?? []).length > 0;
				const state: (typeof opens)[number] = {
					operationUuid: op.uuid,
					caseType:
						op.action === "create" ? op.caseType : (f.moduleCaseType ?? ""),
					repeat,
					indexed,
				};
				opens.push(state);
				view.set(op.uuid, { repeat, indexed });
				attach(op, { kind: "open", index: opens.length - 1 }, state);
				continue;
			}
		}
		elsewhere.set(op.uuid, {
			placement: derivedSaveToCase(f, asSubject(op), nodes),
			held: false,
		});
	}

	const tags = allocateAdvancedTags({
		loads: loads.map((load) => ({
			caseType: load.caseType,
			worker: load.worker,
			...(load.held !== undefined && { held: load.held }),
		})),
		opens: opens.map((open) => ({
			caseType: open.caseType,
			...(open.held !== undefined && { held: open.held }),
			...(open.repeat !== undefined && {
				rowNames: advancedRowNames(f, open.repeat),
			}),
		})),
		rootNames: advancedRootNames(f),
	});
	const indexedIn = new Map<Uuid, number>();
	for (const open of opens)
		if (open.repeat !== undefined && open.indexed)
			indexedIn.set(open.repeat, (indexedIn.get(open.repeat) ?? 0) + 1);
	const plannedOpens: PlannedOpenAction[] = opens.map((open, index) => ({
		tag: tags.opens[index] ?? "",
		operationUuid: open.operationUuid,
		caseType: open.caseType,
		...(open.repeat !== undefined && { repeat: open.repeat }),
		row: open.repeat !== undefined && (indexedIn.get(open.repeat) ?? 0) < 2,
	}));
	const ownIndex = ownFormSelectionIndex(f.doc, f.formUuid);
	const plannedLoads: PlannedLoad[] = loads.map((load, index) => {
		const source = load.selection?.source;
		const under = source?.kind === "choose" ? source.under : undefined;
		const previous =
			load.selection === undefined
				? index > 0 && !load.worker
					? tags.loads[index - 1]
					: undefined
				: loads.find((row) => row.selection?.uuid === under?.selection)?.held;
		const identifier = under?.identifier ?? load.identifier;
		return {
			tag: tags.loads[index] ?? "",
			caseType: load.caseType,
			listModule: load.listModule,
			...(load.selection && { selection: load.selection }),
			...(previous !== undefined &&
				identifier !== undefined && {
					index: {
						tag: previous,
						identifier,
						...(under?.relationship && { relationship: under.relationship }),
					},
				}),
			own: index === ownIndex,
			worker: load.worker,
		};
	});
	const actionPlacement = (slot: AdvancedSlot): AdvancedPlacement => {
		if (slot.kind === "load")
			return { kind: "advanced", tag: plannedLoads[slot.index]?.tag ?? "" };
		const open = plannedOpens[slot.index];
		return {
			kind: "advanced",
			tag: open?.tag ?? "",
			...(open?.row === true && { row: true as const }),
		};
	};

	const placements = new Map<PlacementSubjectKey, PlannedPlacement>();
	for (const op of f.operations) {
		const action = onAction.get(op.uuid);
		if (action === undefined) {
			const planned = elsewhere.get(op.uuid);
			if (planned !== undefined) placements.set(op.uuid, planned);
			continue;
		}
		const placement = actionPlacement(action.slot);
		placements.set(op.uuid, {
			placement,
			held:
				op.placement !== undefined &&
				sameCasePlacement(op.placement, placement),
			...(action.sharesWith !== undefined && {
				sharesWith: action.sharesWith,
			}),
		});
	}

	// The own close: its own held block first; else the own arm's action,
	// as the load's or the open action's `close_condition`, where the
	// condition can be stated; else the own arm's Save to Case block; else a
	// close-only block.
	if (f.closesOwn && f.own !== undefined) {
		const own = f.own;
		const held = f.form.ownClosePlacement;
		const ownPlanned = placements.get(own.uuid);
		const keptHeld =
			held !== undefined && ownCloseReasons(f, held).length === 0
				? {
						placement: held,
						held: true,
					}
				: undefined;
		const shares =
			ownPlanned !== undefined &&
			(ownPlanned.placement.kind === "advanced"
				? stateCondition(f, f.form.closeCondition, {
						own: false,
						repeat: undefined,
					}).reasons.length === 0
				: ownPlanned.placement.kind === "save-to-case" && !f.severalCases);
		placements.set(
			"own-close",
			keptHeld ??
				(shares && ownPlanned !== undefined
					? {
							placement: ownPlanned.placement,
							held: false,
							sharesWith: own.uuid,
						}
					: {
							placement: derivedSaveToCase(f, { kind: "own-close" }, nodes),
							held: false,
						}),
		);
	}

	const advancedTags = new Map<string, Uuid | undefined>();
	const holderOf = (state: ActionState): Uuid | undefined =>
		state.held === undefined
			? undefined
			: f.operations.find(
					(op) =>
						op.placement?.kind === "advanced" &&
						op.placement.tag === state.held &&
						onAction.has(op.uuid),
				)?.uuid;
	loads.forEach((load, index) => {
		advancedTags.set(plannedLoads[index]?.tag ?? "", holderOf(load));
	});
	opens.forEach((open, index) => {
		advancedTags.set(plannedOpens[index]?.tag ?? "", holderOf(open));
	});
	return {
		formKind: "advanced",
		placements,
		subcases: [],
		ownBasic: false,
		sharers,
		advanced: { loads: plannedLoads, opens: plannedOpens },
		advancedTags,
	};
}

// ── The readers ─────────────────────────────────────────────────────────

/** The kind `formUuid` is planned as: `moduleKind` where given, else the
 *  kind its menu is emitted as. */
function formKindOf(
	doc: BlueprintDoc,
	formUuid: Uuid,
	moduleKind: PlanPlacementsOptions["moduleKind"],
): "basic" | "advanced" {
	if (moduleKind !== undefined) return moduleKind;
	const moduleUuid = caseSlotFacts(doc, formUuid).moduleUuid;
	return moduleUuid === undefined
		? "basic"
		: emittedModuleKind(doc, moduleUuid);
}

/**
 * The plan of `formUuid` as `kind`, with `exclude` (sorted) kept out of
 * every basic slot and `forceBasic` planned in one where it is eligible. One
 * answer per document and these four: a form is asked for under several
 * option sets in one pass, and the kind is resolved before the ask so a
 * plan asked with its menu's kind and with none is one answer.
 */
const keptCorePlan = documentAnswerBy(
	"case placement plan",
	(
		formUuid: Uuid,
		kind: "basic" | "advanced",
		exclude: readonly Uuid[],
		forceBasic: Uuid | undefined,
	) => [formUuid, kind, exclude.join(","), forceBasic],
	(doc, formUuid, kind, exclude, forceBasic): CorePlan & FormPlacements => {
		const f = formCaseScope(doc, formUuid);
		const core: CoreOptions = {
			exclude: new Set([
				...exclude,
				...authoredCaseChangePaths(doc, formUuid).keys(),
				...f.operations
					.filter(needsCaseBlock)
					.map((operation) => operation.uuid),
			]),
			carried: new Set(carriedCreates(doc, formUuid).keys()),
			...(forceBasic !== undefined && { forceBasic }),
		};
		return withInexpressibleHolds(
			doc,
			formUuid,
			kind === "advanced" ? planAdvancedCore(f, core) : planCore(f, core),
		);
	},
);

/**
 * `plan` with the form's inexpressible holds, found when first read: finding
 * them asks what each hold's menu kind is, and the menu kind asks for plans
 * of a basic form (`moduleKind.ts`), which never read them. The holds are
 * no own enumerable property, so freezing the plan, and any walk over its
 * values, never reads them.
 */
function withInexpressibleHolds(
	doc: BlueprintDoc,
	formUuid: Uuid,
	plan: CorePlan,
): CorePlan & FormPlacements {
	const placements = {
		...plan,
		get inexpressible(): readonly InexpressibleHold[] {
			return formInexpressibleHolds(doc, formUuid);
		},
	};
	Object.defineProperty(placements, "inexpressible", { enumerable: false });
	return placements;
}

function corePlan(
	doc: BlueprintDoc,
	formUuid: Uuid,
	options: PlanPlacementsOptions | undefined,
	forceBasic?: Uuid,
): CorePlan & FormPlacements {
	return keptCorePlan(
		doc,
		formUuid,
		formKindOf(doc, formUuid, options?.moduleKind),
		[...(options?.excludeBasic ?? [])].sort(),
		forceBasic,
	);
}

/**
 * Every subject of `formUuid` holding a placement that no longer expresses
 * it, with every failed condition: an operation's `placement`, and the
 * form's `ownClosePlacement` (on a form that no longer closes its own case,
 * `no-close`). Whether a hold expresses its subject reads the document
 * alone, so the list is one per form whatever options a plan is made with.
 */
const formInexpressibleHolds = documentAnswerBy(
	"inexpressible case placements",
	(formUuid: Uuid) => formUuid,
	(doc, formUuid): readonly InexpressibleHold[] => {
		const f = caseSlotFacts(doc, formUuid);
		const found: InexpressibleHold[] = [];
		const check = (subject: PlacementSubject, held: CasePlacement): void => {
			const [first, ...rest] = placementIneligibility(
				doc,
				formUuid,
				subject,
				held,
			);
			if (first !== undefined)
				found.push({ subject, held, reasons: [first, ...rest] });
		};
		for (const op of f.operations)
			if (op.placement !== undefined)
				check({ kind: "operation", operationUuid: op.uuid }, op.placement);
		const ownClose = f.form.ownClosePlacement;
		if (ownClose !== undefined) check({ kind: "own-close" }, ownClose);
		return found;
	},
);

/**
 * Where each case change of `formUuid` is kept in CommCare HQ: the form's
 * plan with no subject forced into a basic slot. The inexpressible holds are
 * found when first read (`withInexpressibleHolds`).
 */
export function planPlacements(
	doc: BlueprintDoc,
	formUuid: Uuid,
	options?: PlanPlacementsOptions,
): FormPlacements {
	return corePlan(doc, formUuid, options);
}

/** Find the Basic worker update and overlapping authored root writes.
 * The editor presents each repeat’s operations with that repeat. The
 * physical submission plan puts the Basic update after authored content. */
export function basicWorkerWriteOrder(doc: BlueprintDoc, formUuid: Uuid) {
	const facts = caseSlotFacts(doc, formUuid);
	const plan = planPlacements(doc, formUuid);
	if (plan.formKind !== "basic") return undefined;
	const updates = facts.operations.filter(isWorkerRecordUpdate);
	const managed = updates.find((op) => {
		const placement = plan.placements.get(op.uuid)?.placement;
		return placement?.kind === "basic" && placement.slot === "usercase";
	});
	if (managed === undefined) return undefined;
	const properties = new Set(managed.writes?.map(({ property }) => property));
	const authored = updates
		.filter(
			(op) =>
				op.forEach === undefined &&
				plan.placements.get(op.uuid)?.placement.kind === "save-to-case" &&
				op.writes?.some(({ property }) => properties.has(property)),
		)
		.map(({ uuid }) => uuid);
	return { managed: managed.uuid, authored };
}

export function isManagedSelectedCasePlacement(
	placement: CasePlacement | undefined,
) {
	return (
		placement?.kind === "advanced" ||
		(placement?.kind === "basic" && placement.slot === "own")
	);
}

/**
 * HQ adds the selected case's managed block after the submitted form's source.
 * A direct authored update of the same selected case can therefore write an
 * ordinary property that the managed block writes later. Ordinary groups,
 * repeats and additional facets do not advance an authored block past the
 * appended block. The other validators still check those facets, links and
 * any change of the selected record's type.
 */
export function managedOwnPropertyOverlaps(doc: BlueprintDoc, formUuid: Uuid) {
	const facts = caseSlotFacts(doc, formUuid);
	const own = facts.own;
	const caseType = facts.moduleCaseType;
	if (
		!CASE_LOADING_FORM_TYPES.has(facts.form.type) ||
		facts.form.shadowOf !== undefined ||
		facts.severalCases ||
		own === undefined ||
		caseType === undefined
	)
		return undefined;
	const properties = new Set<string>(
		own.writes
			?.filter(
				({ property, via }) => !via && !isStandardCaseListProperty(property),
			)
			.map(({ property }) => property),
	);
	if (own.name !== undefined) properties.add("case_name");
	if (own.owner !== undefined) properties.add("owner_id");
	if (properties.size === 0) return undefined;
	const plan = planPlacements(doc, formUuid);
	if (!isManagedSelectedCasePlacement(plan.placements.get(own.uuid)?.placement))
		return undefined;

	const authored = new Map<Uuid, ReadonlySet<string>>();
	for (const operation of facts.operations) {
		if (
			plan.placements.get(operation.uuid)?.placement.kind !== "save-to-case" ||
			(operation.action !== "update" && operation.action !== "close") ||
			operation.target.kind !== "session" ||
			operation.caseType !== caseType
		)
			continue;

		const written = new Set(
			operation.writes
				?.filter(({ property, via }) => !via && properties.has(property))
				.map(({ property }) => property),
		);
		if (operation.rename !== undefined && properties.has("case_name"))
			written.add("case_name");
		if (operation.owner !== undefined && properties.has("owner_id"))
			written.add("owner_id");
		if (written.size === 0) continue;
		authored.set(operation.uuid, written);
	}
	return authored.size > 0
		? { authored, own: own.uuid, formKind: plan.formKind }
		: undefined;
}

/**
 * The Save to Case changes of the case a follow-up or close form loads that
 * set what the form's own change sets (a property, `external_id` among them,
 * the case's name or its owner) or close the case, other than the authored
 * writes `managedOwnPropertyOverlaps` names and a close beside an appended
 * Case Management block: chiefly where the own change is a Save to Case
 * block itself (a form of a menu that chooses several cases, whose Case
 * Management HQ builds no block for, or an own change Case Management cannot
 * state). Each maps to what it shares with the own change, `close` for a
 * close. A device applies the blocks in the form's order and HQ's server
 * keeps that order for one case's updates and moves only a close after them
 * (`casexml/apps/case/xform.py::order_updates`), so both keep the later
 * block's value; the commit gate holds every such pair.
 */
export function ownCaseChangesBesideOwn(
	doc: BlueprintDoc,
	formUuid: Uuid,
): ReadonlyMap<Uuid, readonly string[]> {
	const facts = caseSlotFacts(doc, formUuid);
	const own = facts.own;
	const beside = new Map<Uuid, readonly string[]>();
	if (!CASE_LOADING_FORM_TYPES.has(facts.form.type) || own === undefined)
		return beside;
	const ownFacets = new Set<string>(
		own.writes
			?.filter(({ via }) => via === undefined)
			.map(({ property }) => property),
	);
	if (own.name !== undefined) ownFacets.add("case_name");
	if (own.owner !== undefined) ownFacets.add("owner_id");
	const plan = planPlacements(doc, formUuid);
	const managed = isManagedSelectedCasePlacement(
		plan.placements.get(own.uuid)?.placement,
	);
	const taken = managedOwnPropertyOverlaps(doc, formUuid)?.authored;
	for (const operation of facts.operations) {
		if (
			operation.action === "own" ||
			operation.target.kind !== "session" ||
			plan.placements.get(operation.uuid)?.placement.kind !== "save-to-case"
		)
			continue;
		const already = taken?.get(operation.uuid);
		const shared = new Set<string>();
		for (const { property, via } of operation.writes ?? [])
			if (via === undefined && ownFacets.has(property)) shared.add(property);
		if (operation.rename !== undefined && ownFacets.has("case_name"))
			shared.add("case_name");
		if (operation.owner !== undefined && ownFacets.has("owner_id"))
			shared.add("owner_id");
		for (const facet of already ?? []) shared.delete(facet);
		if (
			!managed &&
			(operation.action === "close" || operation.closeAfter === true)
		)
			shared.add("close");
		if (shared.size > 0) beside.set(operation.uuid, [...shared]);
	}
	return beside;
}

/**
 * Whether a basic or an advanced action carries the operation
 * `operationUuid` of `formUuid`, or the own case's change, wherever it is
 * placed: the questions such an action reads a case name or an external id
 * from take the trimmed sibling (`lib/domain/caseScalarTextGuard.ts`), where
 * any other Save to Case block trims and checks its own values.
 */
export const placedBasic = documentAnswerBy(
	"placed in a basic or advanced action",
	(formUuid: Uuid) => formUuid,
	(doc, formUuid) => derivePlacedBasic(doc, formUuid),
);

function derivePlacedBasic(
	doc: BlueprintDoc,
	formUuid: Uuid,
): (operationUuid: Uuid) => boolean {
	const { placements } = planPlacements(doc, formUuid);
	// An inert subcase (a child of a several-case form) keeps its place in
	// `subcases` while its create is a block in the source, so its action
	// still names the question's trimmed sibling, as the own case's change
	// does in a several-case form, whose wrapper per selected case reads it.
	const subcases = new Set(
		planBasicSubcases(doc, formUuid).map((subcase) => subcase.operationUuid),
	);
	const own = doc.forms[formUuid]?.caseOperations?.find(
		(operation) => operation.action === "own",
	)?.uuid;
	return (operationUuid) => {
		const kind = placements.get(operationUuid)?.placement.kind;
		return (
			operationUuid === own ||
			kind === "basic" ||
			kind === "advanced" ||
			subcases.has(operationUuid)
		);
	};
}

/**
 * Whether the change `operationUuid` of `formUuid` reads a case name or an
 * external id from a question's trimmed sibling: each change `placedBasic`
 * names, but the own case's where it is a Save to Case block of its one case,
 * which trims and checks its own values. The own case's change reads the
 * sibling where an action carries it, and in a several-case form, whose
 * shared update of every selected case reads it
 * (`caseOps.ts::sharedRowSibling`). The question keeps its check wherever the
 * own case's change is (`placedBasic`).
 */
export const readsTrimmedSibling = documentAnswerBy(
	"reads a trimmed sibling",
	(formUuid: Uuid) => formUuid,
	(doc, formUuid) => deriveReadsTrimmedSibling(doc, formUuid),
);

/**
 * A form's guarded questions, create-name questions and trimmed-sibling
 * questions (`lib/domain/caseScalarTextGuard.ts::formCaseScalarText`) under
 * the document's own placement: `placedBasic`, and `readsTrimmedSibling`
 * where `readsSibling` is set. One per document, form and that choice, so an
 * emitter or an engine that asks for each of the three sets asks once. Both
 * predicates are answers of the document and form, so the choice of them is
 * all the key needs.
 */
export const placedCaseScalarText = documentAnswerBy(
	"case scalar text as placed",
	(formUuid: Uuid, readsSibling: boolean) => [formUuid, readsSibling],
	(doc, formUuid: Uuid, readsSibling: boolean): FormCaseScalarText =>
		formCaseScalarText(doc, formUuid, {
			placedBasic: placedBasic(doc, formUuid),
			...(readsSibling
				? { readsSibling: readsTrimmedSibling(doc, formUuid) }
				: {}),
		}),
);

function deriveReadsTrimmedSibling(
	doc: BlueprintDoc,
	formUuid: Uuid,
): (operationUuid: Uuid) => boolean {
	const placed = placedBasic(doc, formUuid);
	const { placements } = planPlacements(doc, formUuid);
	const f = caseSlotFacts(doc, formUuid);
	return (operationUuid) => {
		if (operationUuid !== f.own?.uuid) return placed(operationUuid);
		return (
			f.severalCases ||
			placements.get(operationUuid)?.placement.kind !== "save-to-case"
		);
	};
}

/** The basic subcases of `formUuid`, in `subcases` index order; none in a
 *  form of an advanced menu, unless `moduleKind` fixes the form as basic. */
export function planBasicSubcases(
	doc: BlueprintDoc,
	formUuid: Uuid,
	moduleKind?: "basic",
): readonly PlannedBasicSubcase[] {
	return corePlan(
		doc,
		formUuid,
		moduleKind === undefined ? undefined : { moduleKind },
	).subcases;
}

/** Every form's placements, in module and form order. */
export const appPlacements = documentAnswer(
	"every form's case placements",
	(doc): ReadonlyMap<Uuid, FormPlacements> => {
		const all = new Map<Uuid, FormPlacements>();
		for (const moduleUuid of doc.moduleOrder)
			for (const formUuid of doc.formOrder[moduleUuid] ?? [])
				if (doc.forms[formUuid] !== undefined)
					all.set(formUuid, planPlacements(doc, formUuid));
		return all;
	},
);

const CARRIED_CREATE: PlacementIneligibility = { reason: "carried-create" };

/**
 * Why `placement` cannot express `subject` on the document as it stands,
 * every failed condition in table order; empty when it can.
 */
export function placementIneligibility(
	doc: BlueprintDoc,
	formUuid: Uuid,
	subject: PlacementSubject,
	placement: CasePlacement,
): readonly PlacementIneligibility[] {
	const f = formCaseScope(doc, formUuid);
	if (subject.kind === "own-close") return ownCloseReasons(f, placement);
	const operation = f.operations.find(
		(op) => op.uuid === subject.operationUuid,
	);
	if (operation === undefined)
		throw new Error(
			`Nova was asked where the case change ${subject.operationUuid} of form ${formUuid} can be kept, and the form holds no such change.`,
		);
	const kind = formKindOf(doc, formUuid, undefined);
	const carried = carriedCreates(doc, formUuid).has(operation.uuid);
	if (placement.kind === "save-to-case")
		return [
			...saveToCaseReasons(f, subject, placement),
			...(carried ? [CARRIED_CREATE] : []),
		];
	if (placement.kind === "advanced")
		return advancedPlacementReasons(doc, f, operation, placement, {
			kind,
			carried,
		});
	const reasons = basicPlacementReasons(doc, formUuid, f, operation, placement);
	// A carried create keeps a session datum in a basic form only as the
	// registration's own case or a subcase at the form root.
	const keepsDatum =
		(placement.slot === "own" && f.registration) ||
		(placement.slot === "subcase" && operation.forEach === undefined);
	return [
		...(kind === "advanced" ? [{ reason: "module-advanced" as const }] : []),
		...reasons,
		...(carried && !keepsDatum ? [CARRIED_CREATE] : []),
	];
}

/** Why a basic slot cannot express `operation`, the menu's kind aside. */
function basicPlacementReasons(
	doc: BlueprintDoc,
	formUuid: Uuid,
	f: CaseSlotFacts,
	operation: CaseOperation,
	placement: Extract<CasePlacement, { kind: "basic" }>,
): PlacementIneligibility[] {
	if (operation.action === "close")
		return sharedCloseReasons(doc, formUuid, f, operation, placement);
	switch (placement.slot) {
		case "own":
			return ownSlotReasons(f, operation);
		case "usercase": {
			const reasons = usercaseSlotReasons(f, operation);
			const first = f.operations.find(
				(candidate) =>
					isWorkerRecordUpdate(candidate) &&
					candidate.placement?.kind !== "save-to-case" &&
					!f.positionedOperations.has(candidate.uuid),
			);
			return first !== undefined && first.uuid !== operation.uuid
				? [...reasons, SUBJECT_CANNOT_HOLD]
				: reasons;
		}
		case "subcase":
		case "subcase-row": {
			const plan = corePlan(doc, formUuid, { moduleKind: "basic" });
			const reasons = subcaseReasons(f, operation, {
				ownBasic: plan.ownBasic,
				sharers: plan.sharers,
			});
			if (reasons.some((r) => r.reason === "scope")) return reasons;
			const others = plan.subcases.filter(
				(s) => s.operationUuid !== operation.uuid,
			);
			const k = others.length + 1;
			const repeat = operation.forEach?.repeat;
			const inRepeat =
				repeat === undefined
					? 0
					: others.filter(
							(s) =>
								f.operations.find((op) => op.uuid === s.operationUuid)?.forEach
									?.repeat === repeat,
						).length + 1;
			const row = inRepeat === 1;
			if (placement.slot === "subcase") {
				const claimed = others.some((s) => {
					const held = f.operations.find(
						(op) => op.uuid === s.operationUuid,
					)?.placement;
					return (
						held?.kind === "basic" &&
						held.slot === "subcase" &&
						held.index === placement.index &&
						s.index === placement.index
					);
				});
				if (placement.index >= k || claimed)
					reasons.push({ reason: "subcase-index" });
				if (row) reasons.push({ reason: "subcase-nesting" });
			} else if (!row) reasons.push({ reason: "subcase-nesting" });
			return reasons;
		}
	}
}

/**
 * Why `placement`, a load or an open action, cannot express `operation`:
 * a form of a basic menu has none (`module-basic`); else the first clause
 * of `advancedPlacement.ts` that holds; else a tag another action of the
 * form takes, or the tag of an action whose place another change's hold
 * gives (`scope`), and a repeat shape the action no longer has
 * (`repeat-shared`). A carried create keeps its session datum only on an
 * open action outside a repeat.
 */
function advancedPlacementReasons(
	doc: BlueprintDoc,
	f: FormCaseScope,
	operation: CaseOperation,
	placement: AdvancedPlacement,
	{ kind, carried }: { kind: "basic" | "advanced"; carried: boolean },
): PlacementIneligibility[] {
	if (kind === "basic") return [{ reason: "module-basic" }];
	const plan = corePlan(doc, f.formUuid, { moduleKind: "advanced" });
	const planned = plan.placements.get(operation.uuid);
	const sharedCreate = [...plan.sharers].find(
		([, close]) => close.uuid === operation.uuid,
	)?.[0];
	if (
		sharedCreate !== undefined &&
		planned?.sharesWith === sharedCreate &&
		planned.placement.kind === "advanced"
	)
		return sameCasePlacement(planned.placement, placement)
			? []
			: [SUBJECT_CANNOT_HOLD];
	const load = advancedLoadOf(f, operation);
	const clause =
		load !== undefined
			? loadClause(f, operation, load)
			: opensCase(f, operation)
				? openActionClause(
						f,
						operation,
						openActionViewBefore(doc, f, operation),
					)
				: "scope";
	if (clause !== undefined) return [{ reason: clause }];
	const reasons: PlacementIneligibility[] = [];
	const tags = plan.advancedTags ?? new Map<string, Uuid | undefined>();
	if (planned?.placement.kind === "advanced") {
		const planTag = planned.placement.tag;
		const holder = tags.get(planTag);
		if (
			placement.tag !== planTag &&
			(tags.has(placement.tag) ||
				(holder !== undefined && holder !== operation.uuid))
		)
			reasons.push(SUBJECT_CANNOT_HOLD);
		if ((placement.row === true) !== (planned.placement.row === true))
			reasons.push({ reason: "repeat-shared" });
	} else if (tags.has(placement.tag)) reasons.push(SUBJECT_CANNOT_HOLD);
	if (carried && placement.row === true) reasons.push(CARRIED_CREATE);
	return reasons;
}

/**
 * Why a close cannot hold the basic subcase place `placement`. A close keeps
 * a basic place only by sharing the place of the create it closes (HQ's
 * `close_condition`), so it expresses exactly the place the plan shares;
 * otherwise the reasons are the close's own (its scope and its condition),
 * then the create's for that place, and a place the create could take but
 * does not is `subcase-index`.
 */
function sharedCloseReasons(
	doc: BlueprintDoc,
	formUuid: Uuid,
	f: CaseSlotFacts,
	close: CaseOperation,
	placement: Extract<CasePlacement, { kind: "basic" }>,
): PlacementIneligibility[] {
	if (caseHasSubmittedAttribution(close)) return [SUBJECT_CANNOT_HOLD];
	const planned = corePlan(doc, formUuid, {
		moduleKind: "basic",
	}).placements.get(close.uuid);
	if (
		planned?.sharesWith !== undefined &&
		sameCasePlacement(planned.placement, placement)
	)
		return [];
	const target = close.target;
	const createUuid = target?.kind === "op" ? target.opUuid : undefined;
	const create = f.operations.find(
		(op) => op.uuid === createUuid && op.action === "create",
	);
	if (
		create === undefined ||
		(placement.slot !== "subcase" && placement.slot !== "subcase-row")
	)
		return [SUBJECT_CANNOT_HOLD];
	const repeat = create.forEach?.repeat;
	const reasons: PlacementIneligibility[] = [];
	if (close.forEach?.repeat !== repeat) reasons.push({ reason: "scope" });
	for (const reason of stateCondition(f, close.condition, {
		own: false,
		repeat,
	}).reasons)
		reasons.push(
			reason.startsWith("condition-")
				? { reason, condition: "operation" }
				: { reason },
		);
	if (reasons.length > 0) return reasons;
	const createReasons = basicPlacementReasons(
		doc,
		formUuid,
		f,
		create,
		placement,
	);
	return createReasons.length > 0
		? [...createReasons]
		: [{ reason: "subcase-index" }];
}

export function placementExpresses(
	doc: BlueprintDoc,
	formUuid: Uuid,
	subject: PlacementSubject,
	placement: CasePlacement,
): boolean {
	return placementIneligibility(doc, formUuid, subject, placement).length === 0;
}

/**
 * The placements eligible for `subject` on the document as it stands,
 * simplest first: a basic slot in a basic form, or the advanced action the
 * plan gives it in an advanced form, then Save to Case, each with the
 * index, tag or path the procedure would give it.
 */
export function placementCandidates(
	doc: BlueprintDoc,
	formUuid: Uuid,
	subject: PlacementSubject,
): readonly CasePlacement[] {
	const f = formCaseScope(doc, formUuid);
	const plan = corePlan(doc, formUuid, undefined);
	const nodes = planGeneratedNodes(doc, formUuid);
	if (subject.kind === "own-close") {
		if (!f.closesOwn || f.own === undefined) return [];
		const planned = plan.placements.get("own-close");
		return [
			planned !== undefined && planned.sharesWith === undefined
				? planned.placement
				: derivedSaveToCase(f, subject, nodes),
		];
	}
	const operation = f.operations.find(
		(op) => op.uuid === subject.operationUuid,
	);
	const planned = plan.placements.get(subject.operationUuid);
	if (operation === undefined || planned === undefined) return [];
	const saveToCase =
		planned.placement.kind === "save-to-case"
			? planned.placement
			: derivedSaveToCase(f, subject, nodes);
	if (plan.formKind === "advanced")
		return planned.placement.kind === "advanced"
			? [planned.placement, saveToCase]
			: [saveToCase];
	const basic: CasePlacement[] = [];
	if (operation.action === "own" && ownSlotReasons(f, operation).length === 0)
		basic.push({ kind: "basic", slot: "own" });
	if (
		isWorkerRecordUpdate(operation) &&
		f.operations.find(isWorkerRecordUpdate)?.uuid === operation.uuid &&
		usercaseSlotReasons(f, operation).length === 0 &&
		(planned.placement.kind === "basic" ||
			!appendedNameTaken(f, USERCASE_BLOCK_NAME, undefined))
	)
		basic.push({ kind: "basic", slot: "usercase" });
	if (operation.action === "create") {
		if (planned.placement.kind === "basic") basic.push(planned.placement);
		else if (
			subcaseReasons(f, operation, {
				ownBasic: plan.ownBasic,
				sharers: plan.sharers,
			}).length === 0
		) {
			const forced = corePlan(
				doc,
				formUuid,
				undefined,
				operation.uuid,
			).placements.get(operation.uuid);
			if (forced?.placement.kind === "basic") basic.push(forced.placement);
		}
	}
	return [...basic, saveToCase];
}
