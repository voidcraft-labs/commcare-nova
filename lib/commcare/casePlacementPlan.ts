import {
	bareRead,
	basicCreatedNameCalendarDay,
	basicOwnExternalIdDayValue,
	basicOwnNameCalendarDay,
	caseSlotFacts,
} from "@/lib/domain/basicCaseSlots";
import { formCaseEntryPlan } from "./formCaseEntryPlan";
import {
	advancedAutosetsOwner,
	basicAutosetsOwner,
	needsSingleGroup,
} from "./workerGroupsWire";
/**
 * One plan per form of how its case changes reach the wire: HQ's form
 * actions (a basic form's `FormActions`, an advanced form's
 * `AdvancedFormActions` with the loads and the generated owner nodes they
 * read), the Save to Case blocks the form's source holds, the new cases HQ
 * gives a session datum, and the blocks HQ's build appends. It turns
 * `placement.ts::planPlacements` into the wire in one place, so the action
 * list, the datum list and each block's path are decided together and every
 * emitter reads the same answer.
 *
 * Made once per document object (documents are replaced, never changed in
 * place), wire identity and attachment target.
 */

import {
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	type CaseOperation,
	type CasePlacement,
	type CaseWriteValueAt,
	type CaseWriteVia,
	caseScalarTextSiblings,
	caseWriteValueField,
	type DatumRef,
	type FieldCaseWriteSlot,
	type Form,
	formCaseWriteViews,
	isCaseScalarTextProperty,
	isViewAt,
	moduleUuidOfForm,
	orderedCaseOperations,
	type Uuid,
} from "@/lib/domain";
import { chainLoadOfTarget } from "@/lib/domain/advancedEntryDatums";
import {
	caseNameCalendarDayRead,
	caseWriteCalendarDayRead,
} from "@/lib/domain/caseWriteViews";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import type { Expression } from "@/lib/domain/expression/types";
import { fieldValueType, writesMoment } from "@/lib/domain/fieldValueType";
import { implicitFormSelectionId } from "@/lib/domain/formEntryCases";
import { openingAssignmentsInRunOrder } from "@/lib/domain/formOpeningAssignments";
import type {
	CaseOperationLink,
	FormOpeningAssignment,
} from "@/lib/domain/forms";
import type { PlannedLoad } from "./advancedSelections";
import { advancedCaseBlockName } from "./advancedTags";
import {
	alwaysCondition,
	emptyAdvancedFormActions,
	emptyFormActions,
	neverCondition,
	noCaseIndex,
} from "./hqShells";
import {
	type PlacementSubject,
	type PlacementSubjectKey,
	type PlannedOpenAction,
	type PlannedPlacement,
	planBasicSubcases,
	planPlacements,
	repeatRowPath,
	type StatedCondition,
	statedCondition,
} from "./placement";
import type {
	AdvancedFormActions,
	AdvancedOpenCaseAction,
	CaseIndex,
	ConditionalCaseUpdate,
	FormActionCondition,
	FormActions,
	LoadUpdateAction,
	OpenSubCaseAction,
} from "./types";
import { DERIVED_WIRE_IDENTITY, type WireIdentity } from "./wireIdentity";
import {
	type CaptureUrlTarget,
	captureUrlNodePath,
} from "./xform/captureUrlNode";
import {
	authoredCaseChangePaths,
	type CaseOperationSite,
	collectFieldLocations,
} from "./xform/caseOps";
import { datetimeCaseValuePath } from "./xform/datetimeCaseValue";
import { descendFormPathIntoField, FormPath } from "./xform/formPath";
import {
	advancedOwnerNodeValue,
	planGeneratedNodes,
	trimmedValuePath,
} from "./xform/generatedNodes";

/** Preserve the order in which HQ appends this load's ready assignments.
 * A dictionary can address each destination only once per physical load. */
function openingMap(
	assignments: readonly FormOpeningAssignment[],
	fieldPath: (uuid: Uuid) => FormPath,
): Record<string, string> {
	return Object.fromEntries(
		assignments.map((assignment) => [
			fieldPath(assignment.field).toXPath(),
			[
				...(assignment.via ?? []).map((step) => step.identifier),
				assignment.property === "case_name" ? "name" : assignment.property,
			].join("/"),
		]),
	);
}

/** A Save to Case block the form's source holds. */
export interface SaveToCaseBlock {
	readonly subject: PlacementSubject;
	/** The form root, or the `forEach` repeat's row. */
	readonly scope: FormPath;
	/** Element names from the scope to the block. */
	readonly path: readonly [string, ...string[]];
	readonly held: boolean;
	readonly authoredPath?: FormPath;
}

/** A new case HQ gives a session datum, which other forms and links read. */
export interface PlannedNewCaseDatum {
	readonly operationUuid: Uuid;
	/** `case_id_new_<type>_<i>`. */
	readonly id: string;
	readonly caseType: string;
	readonly ref: DatumRef;
}

/** A block HQ's build appends to the form, by the name it takes. */
export interface AppendedBlockName {
	/** The element HQ's build appends under. */
	readonly scope: FormPath;
	/** `case`, `subcase_<i>`, `commcare_usercase` or `case_<tag>`. */
	readonly name: string;
	readonly placement: CasePlacement;
}

// HQ appends an empty case block even on a follow-up whose own changes
// live in Save to Case. Only a change placed here owns that block.
function basicOwnOperation(
	operations: readonly CaseOperation[],
	placements: ReadonlyMap<PlacementSubjectKey, PlannedPlacement>,
): CaseOperation | undefined {
	const own = operations.find(({ action }) => action === "own");
	if (own === undefined) return undefined;
	const assigned = placements.get(own.uuid)?.placement;
	return assigned?.kind === "basic" && assigned.slot === "own"
		? own
		: undefined;
}

/** Operations for the case blocks HQ appends to the primary instance root,
 * in the same order as the compiled actions. A subcase already carried by
 * source uses its source position, even when HQ also manages its settings. */
export function appendedRootCaseOperations(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
	plan: FormCaseWirePlan,
	placements: ReadonlyMap<PlacementSubjectKey, PlannedPlacement>,
): readonly Uuid[] {
	const subcases =
		plan.kind === "basic"
			? new Map(
					planBasicSubcases(doc, formUuid).map((subcase) => [
						subcase.index,
						subcase,
					]),
				)
			: undefined;
	return plan.appendedNames.flatMap(({ scope, placement }) => {
		if (scope.segments().length !== 1) return [];
		if (placement.kind === "advanced")
			return operations.flatMap(({ uuid }) => {
				const assigned = placements.get(uuid)?.placement;
				return assigned?.kind === "advanced" && assigned.tag === placement.tag
					? [uuid]
					: [];
			});
		if (placement.kind !== "basic") return [];
		if (placement.slot === "subcase") {
			const subcase = subcases?.get(placement.index);
			if (!subcase || subcase.inSource) return [];
			return [
				subcase.operationUuid,
				...operations.flatMap(({ uuid }) =>
					placements.get(uuid)?.sharesWith === subcase.operationUuid
						? [uuid]
						: [],
				),
			];
		}
		if (placement.slot === "own") {
			const own = basicOwnOperation(operations, placements);
			return own === undefined ? [] : [own.uuid];
		}
		if (placement.slot !== "usercase") return [];
		const worker = operations.find(({ uuid }) => {
			const assigned = placements.get(uuid)?.placement;
			return assigned?.kind === "basic" && assigned.slot === "usercase";
		});
		return worker === undefined ? [] : [worker.uuid];
	});
}

/** Physical primary transaction of each HQ-managed case change. The
 * append plan supplies the wrapper or row, and the source Save to Case
 * emitter supplies the corresponding authored positions. */
export function managedCaseOperationSites(
	doc: BlueprintDoc,
	formUuid: Uuid,
	plan: FormCaseWirePlan,
): readonly CaseOperationSite[] {
	const form = doc.forms[formUuid];
	if (form === undefined) return [];
	const operations = orderedCaseOperations(form);
	const placements = planPlacements(doc, formUuid).placements;
	const subcases =
		plan.kind === "basic" ? planBasicSubcases(doc, formUuid) : [];
	let nextSubcase = 0;
	return plan.appendedNames.flatMap(({ scope, name, placement }) => {
		let operation: CaseOperation | undefined;
		let casePath: FormPath;
		if (placement.kind === "advanced") {
			operation = operations.find(({ uuid }) => {
				const assigned = placements.get(uuid);
				return (
					assigned?.sharesWith === undefined &&
					assigned?.placement.kind === "advanced" &&
					assigned.placement.tag === placement.tag
				);
			});
			casePath = placement.row
				? scope.child("case")
				: scope.child(name).child("case");
		} else if (placement.kind === "basic") {
			if (placement.slot === "subcase" || placement.slot === "subcase-row") {
				const subcase = subcases[nextSubcase++];
				if (subcase === undefined || subcase.inSource) return [];
				operation = operations.find(
					({ uuid }) => uuid === subcase.operationUuid,
				);
			} else if (placement.slot === "own") {
				operation = basicOwnOperation(operations, placements);
			} else if (placement.slot === "usercase") {
				operation = operations.find(({ uuid }) => {
					const assigned = placements.get(uuid)?.placement;
					return assigned?.kind === "basic" && assigned.slot === "usercase";
				});
			}
			casePath =
				name === "case" ? scope.child(name) : scope.child(name).child("case");
		} else return [];
		if (operation === undefined) return [];
		const primary: CaseOperationSite = {
			operation: operation.uuid,
			casePath,
			creates:
				operation.action === "create" ||
				(operation.action === "own" && form.type === "registration"),
		};
		// Each linked update gets a separate native transaction. Use the
		// operation that writes it even if other operations share its load.
		const parent = placement.kind === "advanced" ? casePath.parent() : scope;
		const related: CaseOperationSite[] = [];
		for (const candidate of operations) {
			const assignment = placements.get(candidate.uuid);
			if (
				candidate.uuid !== operation.uuid &&
				assignment?.sharesWith !== operation.uuid
			)
				continue;
			const chains = new Set<string>();
			for (const write of candidate.writes ?? []) {
				const via = write.via?.map(({ identifier }) => identifier);
				if (via === undefined) continue;
				const key = via.join("/");
				if (chains.has(key)) continue;
				chains.add(key);
				let path = parent.child("parents");
				for (const identifier of via) path = path.child(identifier);
				related.push({
					operation: candidate.uuid,
					casePath: path.child("case"),
					creates: false,
					via,
				});
			}
		}
		return [primary, ...related];
	});
}

/**
 * A Hidden Value an advanced form's source holds for an open action:
 * `nova_owner_<operation id>`, which the action names as its `owner_id`
 * where HQ's build would not set the owner the operation states
 * (`xform.py::autoset_owner_id_for_advanced_action`). It holds
 * the worker (`acting-user`, `session/context/userid`) or no owner
 * (`unowned`, `'-'`).
 */
export interface AdvancedGeneratedNode {
	readonly purpose: "owner";
	readonly operationUuid: Uuid;
	/** The form root, or the create's repeat row: where the node stands. */
	readonly scope: FormPath;
	readonly name: string;
	readonly value: "acting-user" | "unowned";
}

export type FormCaseWirePlan =
	| {
			readonly kind: "basic";
			readonly groupDefaultOwners: readonly Uuid[];
			readonly actions: FormActions;
			readonly saveToCase: readonly SaveToCaseBlock[];
			readonly datums: readonly PlannedNewCaseDatum[];
			readonly appendedNames: readonly AppendedBlockName[];
	  }
	| {
			readonly kind: "advanced";
			readonly groupDefaultOwners: readonly Uuid[];
			readonly actions: AdvancedFormActions;
			readonly saveToCase: readonly SaveToCaseBlock[];
			readonly datums: readonly PlannedNewCaseDatum[];
			readonly appendedNames: readonly AppendedBlockName[];
			/** The form's loads, in `load_update_cases` order. */
			readonly loads: readonly PlannedLoad[];
			/** The owner nodes its open actions name, in `open_cases` order. */
			readonly generated: readonly AdvancedGeneratedNode[];
	  };

/** The plan of a form its menu emits as a basic menu. */
export type BasicFormCaseWirePlan = Extract<
	FormCaseWirePlan,
	{ kind: "basic" }
>;
/** The plan of a form its menu emits as an advanced menu. */
export type AdvancedFormCaseWirePlan = Extract<
	FormCaseWirePlan,
	{ kind: "advanced" }
>;

export interface PlanFormCaseWireOptions {
	/**
	 * Where a capture's link points. With none there is no origin and no
	 * project space to build an address from, so a basic slot's link write
	 * is withheld rather than emitted against a guess.
	 */
	readonly attachmentTarget?: CaptureUrlTarget | null;
	/** Preview keeps the same case actions and supplies its own attachment URLs. */
	readonly captures?: true;
	/** Plans the form as a basic form whatever its menu's kind
	 *  (`placement.ts::PlanPlacementsOptions.moduleKind`). */
	readonly moduleKind?: "basic";
	/** The ids the export writes for every menu: a load's `details_module`
	 *  names its list's menu by one. Absent: every id derived. */
	readonly identity?: WireIdentity;
}

const plans = new WeakMap<
	BlueprintDoc,
	Map<string, Map<WireIdentity, Map<boolean, FormCaseWirePlan>>>
>();

/** The wire plan of `formUuid`'s case changes. */
export function planFormCaseWire(
	doc: BlueprintDoc,
	formUuid: Uuid,
	options: PlanFormCaseWireOptions = {},
): FormCaseWirePlan {
	const captures =
		options.captures === true || options.attachmentTarget != null;
	let forms = plans.get(doc);
	if (forms === undefined) {
		forms = new Map();
		plans.set(doc, forms);
	}
	const identity = options.identity ?? DERIVED_WIRE_IDENTITY;
	const formKey = `${formUuid}\u0000${options.moduleKind ?? ""}`;
	let byIdentity = forms.get(formKey);
	if (byIdentity === undefined) {
		byIdentity = new Map();
		forms.set(formKey, byIdentity);
	}
	let byCaptureSetting = byIdentity.get(identity);
	if (byCaptureSetting === undefined) {
		byCaptureSetting = new Map();
		byIdentity.set(identity, byCaptureSetting);
	}
	const known = byCaptureSetting.get(captures);
	if (known !== undefined) return known;
	const plan = buildPlan(doc, formUuid, captures, options.moduleKind, identity);
	byCaptureSetting.set(captures, plan);
	return plan;
}

function buildPlan(
	doc: BlueprintDoc,
	formUuid: Uuid,
	captures: boolean,
	moduleKind: "basic" | undefined,
	identity: WireIdentity,
): FormCaseWirePlan {
	const form = doc.forms[formUuid];
	if (form === undefined)
		throw new Error(
			`Nova was asked for the case changes of form ${formUuid}, which the app does not hold.`,
		);
	const moduleUuid = moduleUuidOfForm(doc, formUuid);
	const moduleCaseType =
		moduleUuid === undefined ? undefined : doc.modules[moduleUuid]?.caseType;
	const operations = orderedCaseOperations(form);
	const byUuid = new Map(operations.map((op) => [op.uuid, op]));
	const { placements, formKind, advanced } = planPlacements(
		doc,
		formUuid,
		moduleKind === undefined ? undefined : { moduleKind },
	);
	const subcases = planBasicSubcases(doc, formUuid, moduleKind);
	const locations = collectFieldLocations(doc, form.shadowOf?.form ?? formUuid);
	const nodes = planGeneratedNodes(doc, formUuid);
	const caseTypes = effectiveCaseTypes(doc);
	const writeViews = formCaseWriteViews(doc, formUuid);

	const fieldPath = (uuid: Uuid): FormPath => {
		const location = locations.get(uuid);
		if (location === undefined)
			throw new Error(
				`A case change of form ${formUuid} reads question ${uuid}, which the form does not hold. The placement takes a basic slot only for a question of the form.`,
			);
		return location.path;
	};
	// The questions whose trimmed sibling the form's source holds: those a
	// change this plan gives an action reads a case name or an external id
	// from (the own case's where an action carries it, each basic subcase's,
	// each basic or advanced placement's), the rule
	// `placement.ts::readsTrimmedSibling` gives the XForm builder, which
	// writes the sibling. The set every candidate gives is wider: a question
	// a Save to Case block names a case from is in it, and a basic slot
	// reading that question by another write would name a sibling no source
	// holds.
	const ownUuid = operations.find((op) => op.action === "own")?.uuid;
	const subcaseOperations = new Set(
		subcases.map((subcase) => subcase.operationUuid),
	);
	const actionCarries = (operationUuid: Uuid): boolean => {
		const kind = placements.get(operationUuid)?.placement.kind;
		return (
			kind === "basic" ||
			kind === "advanced" ||
			subcaseOperations.has(operationUuid)
		);
	};
	const guarded = caseScalarTextSiblings(doc, formUuid, {
		placedBasic: (operationUuid) =>
			operationUuid === ownUuid || actionCarries(operationUuid),
		readsSibling: actionCarries,
	});
	/**
	 * The node a basic slot names for `property`: the question, its trimmed
	 * sibling for a case name or an external id, its date-and-time text, or
	 * a capture's link sibling. `null` where a link has no target to point at.
	 */
	const questionPath = (
		value: Expression,
		property: string,
		at?: CaseWriteValueAt,
	): string | null => {
		const source = caseWriteValueField(value);
		if (source === undefined)
			throw new Error(
				`A basic slot of form ${formUuid} writes ${property} from a value that reads no question bare. The placement takes a basic slot only for bare reads.`,
			);
		const path = fieldPath(source.field);
		if (source.link) {
			if (!captures) return null;
			return captureUrlNodePath(nodes, source.field, path).toXPath();
		}
		// A case name or an external id reads the question's trimmed sibling
		// where the form guards it (`lib/domain/caseScalarTextGuard.ts`: every
		// question a basic or an advanced action reads one from), else the
		// question itself. An app brought in from CommCare HQ whose action
		// names the question itself names the sibling from its first publish,
		// which the first-publish register declares (`case-names-checked`).
		const views = writeViews.get(source.field) ?? [];
		const view =
			at === undefined
				? undefined
				: views.find((one) => isViewAt(one, at, property));
		// Another action can still need a trimmed copy of the same answer.
		if (view?.basicScalar === "direct") return path.toXPath();
		if (isCaseScalarTextProperty(property) && guarded.has(source.field))
			return trimmedValuePath(nodes, source.field, path).toXPath();
		// A date and time's moment is read from its sibling; a date-and-time
		// question saved to a day is read as it is (`writesMoment`).
		const field = doc.fields[source.field];
		if (
			field !== undefined &&
			(view === undefined
				? fieldValueType(field, caseTypes, views) === "datetime"
				: writesMoment(field, caseTypes, views, view))
		)
			return datetimeCaseValuePath(nodes, source.field, path).toXPath();
		return path.toXPath();
	};
	/** The question a basic create's `name_update` names: a calendar day's
	 *  own question, read as it is (`basicCreatedNameCalendarDay`), else the
	 *  name's question by `questionPath`. */
	const createNamePath = (operation: CaseOperation): string | null => {
		if (operation.name === undefined) return null;
		const day = basicCreatedNameCalendarDay({ doc, form }, operation);
		const field = day === undefined ? undefined : bareRead(day);
		return field === undefined
			? questionPath(operation.name, "case_name")
			: fieldPath(field).toXPath();
	};
	const condition = (
		expression: Expression | undefined,
		scope: { own: boolean; repeat: Uuid | undefined },
	): FormActionCondition =>
		formActionCondition(
			statedCondition(doc, formUuid, expression, scope),
			fieldPath,
		);
	/** HQ's update map of a basic slot or an advanced action: each write by
	 *  its key (`name` for a rename, `owner_id` for an owner unless the
	 *  caller states it, `<identifiers>/<property>` through `via`), `edit`
	 *  for a write saved only when it changed. */
	const updateMap = (
		operation: CaseOperation,
		options: { readonly owner: boolean } = { owner: true },
	): Record<string, ConditionalCaseUpdate> => {
		const update: Record<string, ConditionalCaseUpdate> = {};
		const put = (
			key: string,
			value: Expression,
			property: string,
			mode: ConditionalCaseUpdate["update_mode"],
			slot: FieldCaseWriteSlot,
			via?: CaseWriteVia,
			directQuestion?: Uuid,
		) => {
			const path =
				directQuestion === undefined
					? questionPath(value, property, {
							operationUuid: operation.uuid,
							slot,
							...(via !== undefined && { via }),
						})
					: fieldPath(directQuestion).toXPath();
			if (path !== null)
				update[key] = { question_path: path, update_mode: mode };
		};
		const mode = (flag: true | undefined) => (flag ? "edit" : "always");
		if (
			operation.action === "own" &&
			!isRegistration(form) &&
			operation.name !== undefined
		) {
			const direct =
				formKind === "basic"
					? basicOwnNameCalendarDay(caseSlotFacts(doc, formUuid), operation)
					: undefined;
			put(
				"name",
				operation.name,
				"case_name",
				mode(operation.nameOnlyIfChanged),
				"name",
				undefined,
				direct === undefined ? undefined : bareRead(direct),
			);
		}
		if (operation.rename !== undefined)
			put(
				"name",
				operation.rename,
				"case_name",
				mode(operation.renameOnlyIfChanged),
				"name",
			);
		if (options.owner && operation.owner !== undefined)
			put(
				"owner_id",
				operation.owner,
				"owner_id",
				mode(operation.ownerOnlyIfChanged),
				"owner",
			);
		for (const write of operation.writes ?? []) {
			// HQ maps `name` to the case's `case_name` element
			// (`xform.py::XFormCaseBlock.add_case_updates`). An external id is
			// one of these writes, never `open_case.external_id`: HQ's build
			// writes the same `<update>` leaf for either, so an app brought in
			// that stores it in `open_case` is stored anew at its first publish
			// with nothing a runtime reads changed (`case-settings-respelled`).
			const property = write.property === "case_name" ? "name" : write.property;
			const key =
				write.via === undefined
					? property
					: `${write.via.map((step) => step.identifier).join("/")}/${property}`;
			const facts =
				formKind === "basic" && operation.action === "own"
					? caseSlotFacts(doc, formUuid)
					: undefined;
			const calendarDay = caseWriteCalendarDayRead(doc, write.value);
			const day =
				(facts && basicOwnExternalIdDayValue(facts, write)?.field) ??
				(calendarDay && bareRead(calendarDay));
			put(
				key,
				write.value,
				write.property,
				write.onlyIfChanged ? "edit" : "always",
				"write",
				write.via,
				day,
			);
		}
		return update;
	};

	const actions = emptyFormActions();
	const saveToCase: SaveToCaseBlock[] = [];
	const datums = formCaseEntryPlan(doc, formUuid, moduleKind).datums;
	const appendedNames: AppendedBlockName[] = [];
	const root = FormPath.root(doc.forms[formUuid]?.dataRootName);
	const scopeOf = (repeat: Uuid | undefined): FormPath =>
		repeat === undefined
			? root
			: (repeatRowPath(doc, formUuid, repeat) ?? root);

	if (formKind === "advanced") {
		if (advanced === undefined)
			throw new Error(
				`Nova planned form ${formUuid} as an advanced form and found no advanced actions in its placements. The placement of an advanced form always states its loads and open actions.`,
			);
		return advancedPlan({
			doc,
			formUuid,
			form,
			operations,
			placements,
			advanced,
			identity,
			nodes,
			fieldPath,
			questionPath,
			condition,
			updateMap,
			scopeOf,
		});
	}

	const assignments = form.openingAssignments?.filter(
		(row) => row.source.kind === "own",
	);
	if (assignments?.length) {
		actions.case_preload.preload = openingMap(
			openingAssignmentsInRunOrder(doc, formUuid, assignments),
			fieldPath,
		);
		actions.case_preload.condition = alwaysCondition();
	}

	const own = operations.find((op) => op.action === "own");
	const ownPlanned = own === undefined ? undefined : placements.get(own.uuid);
	const ownBasic = ownPlanned?.placement.kind === "basic";

	// HQ's Case Management save writes `always` on every form that opens or
	// requires a case (`case_config_ui.js::HQFormActions.from_case_transaction`).
	// An app brought in from CommCare HQ whose own update stores `never` or
	// `if` is read as this same state where CommCare HQ's build makes it one,
	// and stored as `always` at its first publish (`case-settings-respelled`);
	// the two shapes where it is not the same state are refused when the app
	// is read.
	// A registration opens one there only where its own arm takes the basic
	// slot. Where the own arm takes Save to Case the form requires no case and
	// opens none, and HQ's build refuses an active update on it ("To update a
	// case you must either open a case or require a case to begin with",
	// `xform.py::XForm._create_casexml`), so its update stays `never`, as a
	// survey's does.
	if (
		moduleCaseType &&
		(CASE_LOADING_FORM_TYPES.has(form.type) ||
			(isRegistration(form) && ownBasic))
	)
		actions.update_case.condition = alwaysCondition();
	if (own !== undefined && ownBasic && moduleCaseType) {
		if (isRegistration(form)) {
			if (own.name === undefined)
				throw new Error(
					`The registration form ${formUuid} reached emission with no name for the case it creates. The validator's CASE_CREATE_NAME_MISSING refuses that form.`,
				);
			actions.open_case.condition = condition(form.openCondition, {
				own: true,
				repeat: undefined,
			});
			const namePath = createNamePath(own);
			if (namePath !== null)
				actions.open_case.name_update.question_path = namePath;
		}
		actions.update_case.update = updateMap(own);
	}
	// The own close in the own arm's basic place is HQ's `close_case`: on a
	// close form every time when `closeCondition` is absent, on a
	// registration only where one is set (the form closes nothing otherwise,
	// and the plan holds no own close).
	const ownClose = placements.get("own-close");
	if (ownClose?.sharesWith !== undefined && ownBasic)
		actions.close_case.condition = condition(form.closeCondition, {
			own: true,
			repeat: undefined,
		});

	// The worker's record.
	for (const op of operations) {
		const planned = placements.get(op.uuid);
		if (
			planned?.placement.kind === "basic" &&
			planned.placement.slot === "usercase"
		) {
			actions.usercase_update.update = updateMap(op);
			if (Object.keys(actions.usercase_update.update).length > 0)
				actions.usercase_update.condition = alwaysCondition();
		}
	}

	// Basic subcases in index order, a sharing close as `close_condition`.
	const opensCase = actions.open_case.condition.type !== "never";
	const sharingClose = new Map<Uuid, CaseOperation>();
	for (const op of operations) {
		const planned = placements.get(op.uuid);
		if (op.action === "close" && planned?.sharesWith !== undefined)
			sharingClose.set(planned.sharesWith, op);
	}
	actions.subcases = subcases.map((subcase): OpenSubCaseAction => {
		const op = byUuid.get(subcase.operationUuid);
		if (op === undefined || op.action !== "create" || op.name === undefined)
			throw new Error(
				`The basic subcase ${subcase.operationUuid} of form ${formUuid} is no create with a name. The placement takes the subcase slot only for one.`,
			);
		const repeat = op.forEach?.repeat;
		const close = sharingClose.get(op.uuid);
		const caseProperties = updateMap(op);
		const identifier = op.links?.[0]?.identifier;
		return {
			doc_type: "OpenSubCaseAction",
			case_type: op.caseType,
			name_update: {
				question_path: createNamePath(op) ?? "",
				update_mode: "always",
			},
			// HQ's build names the index `parent` when the action holds none
			// (`xform.py::XForm._create_casexml`, `subcase.reference_id or
			// 'parent'`); the empty id keeps the bytes every Nova app holds. An
			// app brought in that stores `parent` is stored anew at its first
			// publish with the same index built (`case-settings-respelled`).
			reference_id:
				identifier === undefined || identifier === "parent" ? "" : identifier,
			case_properties: caseProperties,
			repeat_context: repeat === undefined ? "" : scopeOf(repeat).toXPath(),
			// A several-case form's field-written child keeps its subcase with
			// its own condition while its active create is a Save to Case
			// block: HQ's build writes no subcase there.
			relationship: "child",
			// HQ's own key order, `close_condition` before `condition`.
			close_condition:
				close === undefined || subcase.inSource
					? neverCondition()
					: condition(close.condition, { own: false, repeat }),
			condition:
				op.condition?.kind === "match-none"
					? neverCondition()
					: condition(op.condition, { own: false, repeat }),
		};
	});

	// The blocks HQ's build appends (`xform.py::XForm._create_casexml`): each
	// subcase at `subcase_<i>`, or at its row's own `case` when its repeat
	// holds no other (`get_action_path`'s `nest`, from
	// `count_subcases_per_repeat_context`), the form's own `case` where
	// `open_case` or `update_case` is active, and `commcare_usercase`.
	for (const subcase of subcases) {
		const op = byUuid.get(subcase.operationUuid);
		const scope = scopeOf(op?.forEach?.repeat);
		appendedNames.push(
			subcase.row
				? {
						scope,
						name: "case",
						placement: { kind: "basic", slot: "subcase-row" },
					}
				: {
						scope,
						name: `subcase_${subcase.index}`,
						placement: { kind: "basic", slot: "subcase", index: subcase.index },
					},
		);
	}
	const writesOwnBlock =
		opensCase ||
		(CASE_LOADING_FORM_TYPES.has(form.type) &&
			(actions.update_case.condition.type !== "never" ||
				actions.close_case.condition.type !== "never") &&
			!severalCasesForm(doc, form, moduleUuid));
	if (writesOwnBlock)
		appendedNames.push({
			scope: root,
			name: "case",
			placement: { kind: "basic", slot: "own" },
		});
	if (Object.keys(actions.usercase_update.update).length > 0)
		appendedNames.push({
			scope: root,
			name: "commcare_usercase",
			placement: { kind: "basic", slot: "usercase" },
		});

	saveToCase.push(...saveToCaseBlocks(doc, formUuid, moduleKind));

	const groupDefaultOwners = [
		...(opensCase && ownUuid && basicAutosetsOwner(actions) ? [ownUuid] : []),
		...subcases.flatMap((sub, i) =>
			actions.subcases[i].condition.type !== "never" &&
			!Object.hasOwn(actions.subcases[i].case_properties, "owner_id")
				? [sub.operationUuid]
				: [],
		),
	];
	return {
		kind: "basic",
		actions,
		saveToCase,
		datums,
		appendedNames,
		groupDefaultOwners,
	};
}

/** What the advanced arm reads of the plan's shared readers. */
interface AdvancedPlanInput {
	readonly doc: BlueprintDoc;
	readonly formUuid: Uuid;
	readonly form: Form;
	readonly operations: readonly CaseOperation[];
	readonly placements: ReadonlyMap<PlacementSubjectKey, PlannedPlacement>;
	readonly advanced: {
		readonly loads: readonly PlannedLoad[];
		readonly opens: readonly PlannedOpenAction[];
	};
	readonly identity: WireIdentity;
	readonly nodes: ReturnType<typeof planGeneratedNodes>;
	readonly fieldPath: (uuid: Uuid) => FormPath;
	readonly questionPath: (value: Expression, property: string) => string | null;
	readonly condition: (
		expression: Expression | undefined,
		scope: { own: boolean; repeat: Uuid | undefined },
	) => FormActionCondition;
	readonly updateMap: (
		operation: CaseOperation,
		options?: { readonly owner: boolean },
	) => Record<string, ConditionalCaseUpdate>;
	readonly scopeOf: (repeat: Uuid | undefined) => FormPath;
}

/**
 * The plan of a form of an advanced menu: HQ's
 * `AdvancedFormActions` from the loads and open actions its placements
 * state. A load carries the changes placed on it (the own arm of a
 * follow-up or close form on the own load, an update or close of a chain
 * case on that case's load, the worker's record on the worker's load); the
 * registration's own arm is `open_cases[0]`, and every other create placed
 * on an open action follows it, each indexed as its links say. Every other
 * change is a Save to Case block, as in a basic form.
 *
 * Conditions are stated without the own case's double-quote rule: HQ's
 * advanced save keeps the posted actions as sent
 * (`views/forms.py::edit_advanced_form_actions`). Every `preload` is `{}`:
 * a preload is the question's default.
 */
function advancedPlan(input: AdvancedPlanInput): AdvancedFormCaseWirePlan {
	const {
		doc,
		formUuid,
		form,
		operations,
		placements,
		advanced,
		identity,
		nodes,
		fieldPath,
		questionPath,
		condition,
		updateMap,
		scopeOf,
	} = input;
	const root = FormPath.root(doc.forms[formUuid]?.dataRootName);
	const loadOfTag = new Map(advanced.loads.map((load, i) => [load.tag, i]));
	const openOfTag = new Map(advanced.opens.map((open, i) => [open.tag, i]));
	const openTagOf = new Map(
		advanced.opens.map((open) => [open.operationUuid, open.tag]),
	);
	const byUuid = new Map(operations.map((op) => [op.uuid, op]));
	const atRoot = { own: false, repeat: undefined } as const;

	const loadProperties = advanced.loads.map(
		(): Record<string, ConditionalCaseUpdate> => ({}),
	);
	const loadClose = advanced.loads.map(
		(): FormActionCondition => neverCondition(),
	);
	/** The close that shares each open action, by its index. */
	const openClose = new Map<number, CaseOperation>();
	for (const op of operations) {
		const planned = placements.get(op.uuid);
		if (planned?.placement.kind !== "advanced") continue;
		const loadIndex = loadOfTag.get(planned.placement.tag);
		if (loadIndex !== undefined) {
			Object.assign(loadProperties[loadIndex] ?? {}, updateMap(op));
			if (op.action === "close")
				loadClose[loadIndex] = condition(op.condition, atRoot);
			continue;
		}
		const openIndex = openOfTag.get(planned.placement.tag);
		if (
			openIndex !== undefined &&
			op.action === "close" &&
			planned.sharesWith !== undefined
		)
			openClose.set(openIndex, op);
	}

	// The own close shares the own arm's action where it can be stated
	// there: the own load's `close_condition`, or a registration's
	// `open_cases[0]`.
	const ownClose = placements.get("own-close");
	let ownOpenClose: FormActionCondition | undefined;
	if (
		ownClose?.placement.kind === "advanced" &&
		ownClose.sharesWith !== undefined
	) {
		const stated = condition(form.closeCondition, atRoot);
		const loadIndex = loadOfTag.get(ownClose.placement.tag);
		if (loadIndex !== undefined) loadClose[loadIndex] = stated;
		else if (openOfTag.has(ownClose.placement.tag)) ownOpenClose = stated;
	}

	const load_update_cases = advanced.loads.map((load, i): LoadUpdateAction => {
		const retained =
			load.selection?.source.kind === "choose"
				? undefined
				: load.selection?.automaticDetailsMenu;
		return {
			doc_type: "LoadUpdateAction",
			case_type: load.caseType,
			case_tag: load.tag,
			details_module:
				load.listModule !== null
					? identity.moduleUniqueId(load.listModule)
					: retained?.kind === "menu"
						? identity.moduleUniqueId(retained.module)
						: (retained?.id ?? null),
			case_properties: loadProperties[i] ?? {},
			preload: openingMap(
				openingAssignmentsInRunOrder(
					doc,
					formUuid,
					(form.openingAssignments ?? []).filter(({ source }) => {
						if (source.kind === "own") return load.own;
						if (source.kind === "worker-record")
							return (
								i === advanced.loads.findIndex((candidate) => candidate.worker)
							);
						const selected =
							load.selection?.uuid ??
							(load.listModule
								? implicitFormSelectionId(formUuid, load.listModule)
								: load.worker
									? implicitFormSelectionId(formUuid, "worker-record")
									: undefined);
						return source.selection === selected;
					}),
				),
				fieldPath,
			),
			close_condition: loadClose[i] ?? neverCondition(),
			case_index:
				load.index === undefined
					? noCaseIndex()
					: {
							doc_type: "CaseIndex",
							tag: load.index.tag,
							reference_id: load.index.identifier,
							relationship:
								typeof load.index.relationship === "object"
									? "question"
									: (load.index.relationship ?? "child"),
							relationship_question:
								typeof load.index.relationship === "object"
									? fieldPath(load.index.relationship.question).toXPath()
									: "",
						},
			auto_select: load.worker
				? {
						doc_type: "AutoSelectCase",
						mode: "usercase",
						value_source: "",
						value_key: "",
					}
				: null,
			load_case_from_fixture: null,
			show_product_stock: false,
			product_program: "",
		};
	});

	/** The tag of the action a link names: a chain load, or an earlier
	 *  create's open action. */
	const indexTag = (link: CaseOperationLink, op: CaseOperation): string => {
		const chainIndex = chainLoadOfTarget(doc, formUuid, link.target);
		const loadTag =
			chainIndex === undefined ? undefined : advanced.loads[chainIndex]?.tag;
		if (loadTag !== undefined) return loadTag;
		const openTag =
			link.target?.kind === "op"
				? openTagOf.get(link.target.opUuid)
				: undefined;
		if (openTag !== undefined) return openTag;
		throw new Error(
			`The open action of case change ${op.id} in form ${formUuid} links to a case the form neither loads nor opens before it. The placement gives an open action only to a create whose links name one.`,
		);
	};

	const generated: AdvancedGeneratedNode[] = [];
	const datums = formCaseEntryPlan(doc, formUuid).datums;
	const appendedNames: AppendedBlockName[] = [];
	const open_cases = advanced.opens.map((open, i): AdvancedOpenCaseAction => {
		const op = byUuid.get(open.operationUuid);
		const registrationOwn = op?.action === "own";
		if (
			op === undefined ||
			(op.action !== "create" && !registrationOwn) ||
			op.name === undefined
		)
			throw new Error(
				`The open action ${open.tag} of form ${formUuid} carries no create with a name. The placement gives an open action only to a create or a registration's own case, and each has a name.`,
			);
		const repeat = open.repeat;
		const scope = scopeOf(repeat);
		const caseProperties = updateMap(op, { owner: false });
		// The owner: a generated node where HQ's build would not
		// set the owner the operation states, the question where it reads one,
		// else nothing, and HQ sets it.
		const ownerValue = advancedOwnerNodeValue(form.type, op);
		if (ownerValue !== undefined) {
			const name = nodes.owner(op.uuid);
			generated.push({
				purpose: "owner",
				operationUuid: op.uuid,
				scope,
				name,
				value: ownerValue,
			});
			caseProperties.owner_id = {
				question_path: scope.child(name).toXPath(),
				update_mode: "always",
			};
		} else if (
			op.owner !== undefined &&
			op.owner.kind !== "acting-user" &&
			op.owner.kind !== "unowned"
		) {
			const path = questionPath(op.owner, "owner_id");
			if (path !== null)
				caseProperties.owner_id = {
					question_path: path,
					update_mode: op.ownerOnlyIfChanged ? "edit" : "always",
				};
		}
		const close = openClose.get(i);
		if (close !== undefined) Object.assign(caseProperties, updateMap(close));
		const caseIndices = (op.links ?? []).map(
			(link): CaseIndex => ({
				doc_type: "CaseIndex",
				tag: indexTag(link, op),
				reference_id: link.identifier,
				relationship:
					link.relationshipQuestion === undefined
						? link.relationship
						: "question",
				relationship_question:
					link.relationshipQuestion === undefined
						? ""
						: fieldPath(link.relationshipQuestion).toXPath(),
			}),
		);
		const caseType = open.caseType;
		const calendarNameRead = caseNameCalendarDayRead(doc, op.name);
		const calendarNameField =
			calendarNameRead === undefined ? undefined : bareRead(calendarNameRead);

		appendedNames.push({
			scope,
			name: open.row ? "case" : advancedCaseBlockName(open.tag),
			placement: {
				kind: "advanced",
				tag: open.tag,
				...(open.row && { row: true as const }),
			},
		});
		return {
			doc_type: "AdvancedOpenCaseAction",
			case_type: caseType,
			case_tag: open.tag,
			name_update: {
				question_path:
					calendarNameField === undefined
						? (questionPath(op.name, "case_name") ?? "")
						: fieldPath(calendarNameField).toXPath(),
				update_mode: "always",
			},
			case_properties: caseProperties,
			repeat_context: repeat === undefined ? "" : scope.toXPath(),
			case_indices: caseIndices,
			open_condition: condition(
				registrationOwn ? form.openCondition : op.condition,
				{ own: false, repeat },
			),
			close_condition: registrationOwn
				? (ownOpenClose ?? neverCondition())
				: close === undefined
					? neverCondition()
					: condition(close.condition, { own: false, repeat }),
		};
	});

	// HQ's build writes a load's block only where it writes or closes
	// something (`xform.py::XForm._create_casexml_advanced`), always at the
	// data root; the open actions' blocks were named above. They come first
	// in HQ's build, before the open actions'.
	const loadNames: AppendedBlockName[] = [];
	load_update_cases.forEach((load) => {
		if (
			Object.keys(load.case_properties).length > 0 ||
			load.close_condition.type !== "never"
		)
			loadNames.push({
				scope: root,
				name: advancedCaseBlockName(load.case_tag),
				placement: { kind: "advanced", tag: load.case_tag },
			});
	});

	const actions = emptyAdvancedFormActions();
	actions.load_update_cases = load_update_cases;
	actions.open_cases = open_cases;
	return {
		kind: "advanced",
		groupDefaultOwners: advanced.opens.flatMap((o, i) =>
			advancedAutosetsOwner(open_cases[i]) ? [o.operationUuid] : [],
		),
		actions,
		saveToCase: saveToCaseBlocks(doc, formUuid),
		datums,
		appendedNames: [...loadNames, ...appendedNames],
		loads: advanced.loads,
		generated,
	};
}

/**
 * The Save to Case blocks the form's source holds, each where its
 * placement says, a held path verbatim. Read from the placements alone, so
 * it answers for every form the placement does, a form whose basic slots
 * the plan could not write included. `moduleKind` fixes the form as basic,
 * as `planFormCaseWire`'s option does.
 */
export function saveToCaseBlocks(
	doc: BlueprintDoc,
	formUuid: Uuid,
	moduleKind?: "basic",
): readonly SaveToCaseBlock[] {
	const blocks: SaveToCaseBlock[] = [];
	const authored = authoredCaseChangePaths(doc, formUuid);
	const fields = collectFieldLocations(doc, formUuid);
	const { placements } = planPlacements(
		doc,
		formUuid,
		moduleKind === undefined ? undefined : { moduleKind },
	);
	for (const [key, planned] of placements) {
		if (
			planned.placement.kind !== "save-to-case" ||
			planned.sharesWith !== undefined
		)
			continue;
		const subject: PlacementSubject =
			key === "own-close"
				? { kind: "own-close" }
				: { kind: "operation", operationUuid: key };
		const parent = planned.placement.parent ?? planned.placement.repeat;
		const path = parent === undefined ? undefined : fields.get(parent)?.path;
		const field = parent === undefined ? undefined : doc.fields[parent];
		const authoredPath =
			subject.kind === "operation"
				? authored.get(subject.operationUuid)?.path
				: undefined;
		blocks.push({
			subject,
			scope:
				path === undefined || field === undefined
					? FormPath.root(doc.forms[formUuid]?.dataRootName)
					: descendFormPathIntoField(field, path),
			path: planned.placement.path,
			held: planned.held,
			...(authoredPath !== undefined && { authoredPath }),
		});
	}
	return blocks;
}

function isRegistration(form: Form): boolean {
	return form.type === "registration";
}

function severalCasesForm(
	doc: BlueprintDoc,
	form: Form,
	moduleUuid: Uuid | undefined,
): boolean {
	const mod = moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
	return (
		CASE_LOADING_FORM_TYPES.has(form.type) &&
		mod?.caseListConfig?.selection?.kind === "multiple"
	);
}

/** HQ's `FormActionCondition` for a stated condition: `always` for none,
 * and the question's path with nulls where HQ's page keeps none. */
function formActionCondition(
	stated: StatedCondition | undefined,
	fieldPath: (uuid: Uuid) => FormPath,
): FormActionCondition {
	if (stated === undefined) return alwaysCondition();
	return {
		type: "if",
		question: fieldPath(stated.question).toXPath(),
		answer: stated.answer ?? null,
		operator: stated.operator,
		doc_type: "FormActionCondition",
	};
}

/** The actual actions determine entry admission even if an action is conditional. */
export function formSharingPlan(doc: BlueprintDoc, formUuid: Uuid) {
	if (!doc.appSettings.caseSharing) return undefined;
	const plan = planFormCaseWire(doc, formUuid);
	return needsSingleGroup(plan.actions) ? plan : undefined;
}
