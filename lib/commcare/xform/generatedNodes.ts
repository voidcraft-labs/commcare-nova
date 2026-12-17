/**
 * The one allocator for every name Nova mints in a form's data tree.
 *
 * Nova's authored content is questions, case operations and Connect blocks;
 * every other node of a form's source is generated, and every generated name
 * is `nova_<purpose>...`, starting with a letter, from this plan. Nova
 * reserves no question names for its own nodes: an author may name a
 * question `nova_url_x`, and the allocator steps around it.
 *
 * The plan is a pure function of the document, so two exports of one
 * document agree, and the XForm builder, the case-operation emitter and
 * `formActions.ts` read one plan and cannot disagree about a node's name.
 * Lookups are by purpose and owner identity, never by path. A document is
 * never changed in place (the store replaces its snapshot on every commit),
 * so each form's plan is made once per document object and every reader of
 * that document gets the same plan.
 *
 * The collision rule:
 *
 * - **Base.** `nova_<purpose>_<owner id>[_<ordinal or kind>]`, or the fixed
 *   name of a container. A keyed create's count node is `nova_count_`
 *   followed by its repeat's own name, the rule every count node follows.
 * - **Scope.** One namespace per parent element. A question's generated
 *   siblings share the namespace of the question's container (a query
 *   repeat's `item` is its own, and so is its wrapper, whose only authored
 *   name is `item`). Every name inside the `nova_operations`
 *   groups of one authored scope shares one namespace, including names nested
 *   in condition groups and keyed repeats, so adding or removing a condition
 *   never renames a node; the selected-cases group of that scope shares it.
 * - **Taken before any allocation.** Every authored name in the scope: every
 *   sibling question id, earlier or later; at the form root, the form's
 *   Connect block ids; in an operations namespace, the id of every case
 *   operation of that scope. And every segment of every held Save to Case
 *   path of the form (an operation's `placement`, the form's
 *   `ownClosePlacement`): the first in its scope, the rest in that scope's
 *   operations namespace. A held segment names its owner's own node and a
 *   container of that name names the scope's container, so neither moves;
 *   any other base it takes gets a suffix.
 * - **Suffix.** A base that is taken becomes `<base>_<n>` for the smallest
 *   `n >= 1` not taken.
 * - **Order**, each allocation joining the taken set: in a query repeat's
 *   wrapper, `nova_query_ids_`, `nova_query_count_`, `nova_query_position_`;
 *   in its row, `nova_query_id_` and `nova_query_index_`, before any node an
 *   authored child of the row owns; then questions in field order, and for
 *   one question its constraint counts by ordinal, its constraint message,
 *   its url, its datetime, its trimmed value, then (a count repeat) its
 *   count; then the scope's containers `nova_operations`, `nova_subcases`,
 *   `nova_selected_cases`, then each operation's owner node `nova_owner_` in
 *   their authored order (`advancedOwnerNodeValue` says which operations
 *   have one). Inside an operations namespace: operations in
 *   their authored order, each `nova_count_nova_keyed_`, then `nova_keyed_`,
 *   then `nova_condition_`, then guards in the order `type`, `retype`,
 *   `text`; then `nova_condition_update_selected_cases`,
 *   `nova_update_selected_cases`, `nova_subcase_<n>` ascending,
 *   `nova_close_selected_cases`, `nova_condition_close` and `nova_close`.
 *
 * A selected-cases repeat inside an authored repeat takes the count
 * placement, its nodes `nova_query_ids_`, `nova_query_count_` (the wrapper)
 * and `nova_query_id_`, `nova_query_index_` (the row) followed by the
 * repeat's own name
 * (`caseOps.ts::selectedCountPlacementNames`): nothing authored shares
 * either namespace, so they need no allocation.
 *
 * A query repeat's five names and a count repeat's count are reserved from
 * the form's structure alone (`queryRepeatNames.ts`, `repeatCountNames.ts`),
 * whatever the repeat's placement and whether or not an expression reads the
 * node, so no generated name depends on what an expression reads.
 *
 * A generated name moves only when its owner is renamed or an authored
 * sibling equal to it appears or disappears, both edits to the same form.
 */

import { commCareLocalization } from "@/lib/commcare/localization";
import {
	caseOperationConditionalGuardUuids,
	caseOperationsInSubmissionOrder,
} from "@/lib/doc/caseOperationOrder";
import {
	type BlueprintDoc,
	type CaseOperation,
	caseOperationRunsPerSelectedCase,
	caseScalarTextGuards,
	expressionSlotValue,
	type Field,
	fieldKindCarriesValidation,
	formCaseWriteViews,
	type GuardKind,
	isCaptureField,
	isContainer,
	makeTranslationUnitId,
	operationGuardKinds,
	operationWithSharedLookups,
	orderedCaseOperations,
	type Uuid,
} from "@/lib/domain";
import { documentAnswerBy } from "@/lib/domain/answers";
import { caseSlotFacts, isKeyedRootCreate } from "@/lib/domain/basicCaseSlots";
import {
	caseWriteCalendarDayRead,
	savesFormattedInstant,
} from "@/lib/domain/caseWriteViews";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import {
	expressionFacts,
	referencedCountResults,
} from "@/lib/domain/expression/context";
import { formStructure } from "@/lib/domain/expression/formStructure";
import {
	instantLeaves,
	instantOperand,
} from "@/lib/domain/expression/instantOperand";
import type { Expression } from "@/lib/domain/expression/types";
import { writesMoment } from "@/lib/domain/fieldValueType";
import { effectiveQueryRepeatPlacement } from "@/lib/domain/queryRepeatPlacement";
import { planRepeatCountCarriers } from "@/lib/domain/repeatCount";
import { planFormCaseWire } from "../casePlacementPlan";
import { XML_ELEMENT_NAME_REGEX } from "../constants";
import { emissionPlan } from "../emissionPlan";
import { requireExpressionContext } from "../expressionContext";
import { placedCaseScalarText } from "../placement";
import { storedAsTypedInstant } from "../xpath/wire/instant";
import { queryRepeatNodeReads } from "./builder";
import { type CaptureUrlTarget, captureUrlNodePath } from "./captureUrlNode";
import { caseWriteSiblingPaths, collectFieldLocations } from "./caseOps";
import { planConstraintCollections } from "./constraintCollections";
import {
	bindCarriesConstraint,
	constraintMessageNeedsProtection,
} from "./constraintMessage";
import { datetimeCaseValuePath, holdsClockRead } from "./datetimeCaseValue";
import { descendFormPathIntoField, FormPath } from "./formPath";
import { isAllocatedName, Namespace } from "./namespace";
import { planQueryRepeatNames, queryRepeatBaseNames } from "./queryRepeatNames";
import { planRepeatCountNames, repeatCountBaseName } from "./repeatCountNames";

export { GUARD_KINDS, type GuardKind } from "@/lib/domain";
export { queryRepeatBaseNames } from "./queryRepeatNames";
export { repeatCountBaseName } from "./repeatCountNames";

/** What a generated node is for, as `nodes` lists it. */
export type GeneratedNodePurpose =
	| "constraint-count"
	| "constraint-message"
	| "url"
	| "datetime"
	| "trimmed"
	| "count"
	| "query-ids"
	| "query-count"
	| "query-position"
	| "query-id"
	| "query-index"
	| "keyed-count"
	| "keyed"
	| "condition"
	| "guard"
	| "owner"
	| "instant";

/**
 * A purpose's base name for an owner id, the name the allocator takes before
 * any suffix. `part` is the count `n` of a constraint count, the kind of a
 * guard (`type`, `retype`, `text`) and the ordinal `n` of a clock node; other
 * purposes take none. A keyed create's count node is named for its repeat,
 * so its `ownerId` is the keyed repeat's own name, which may carry a suffix.
 * The allocator (`planGeneratedNodes`) and the reader of CommCare HQ's forms
 * both take every base name from here.
 */
export function generatedBaseName(
	purpose: GeneratedNodePurpose,
	ownerId: string,
	part?: string,
): string {
	const withPart = (base: string): string => {
		if (part === undefined)
			throw new Error(
				`The ${purpose} base name of ${ownerId} needs its part (a constraint count's n, a guard's kind or a clock node's n), and none was given.`,
			);
		return `${base}_${part}`;
	};
	switch (purpose) {
		case "constraint-count":
			return withPart(`nova_constraint_${ownerId}`);
		case "constraint-message":
			return `nova_constraint_message_${ownerId}`;
		case "url":
		case "datetime":
		case "trimmed":
		case "keyed":
		case "condition":
		case "owner":
			return `nova_${purpose}_${ownerId}`;
		case "count":
		case "keyed-count":
			return repeatCountBaseName(ownerId);
		case "query-ids":
			return queryRepeatBaseNames(ownerId).ids;
		case "query-count":
			return queryRepeatBaseNames(ownerId).count;
		case "query-position":
			return queryRepeatBaseNames(ownerId).position;
		case "query-id":
			return queryRepeatBaseNames(ownerId).id;
		case "query-index":
			return queryRepeatBaseNames(ownerId).index;
		case "guard":
			return withPart(`nova_guard_${ownerId}`);
		case "instant":
			return withPart(`nova_instant_${ownerId}`);
	}
}

export interface GeneratedNode {
	readonly purpose: GeneratedNodePurpose;
	readonly name: string;
	/** The owning question's or operation's uuid. */
	readonly owner: Uuid;
}

export interface GeneratedNodePlan {
	/** The `ordinal`th count lifted out of a question's validation. */
	constraintCount(fieldUuid: Uuid, ordinal: number): string;
	/** The sibling that carries a protected validation message's itext. */
	constraintMessage(fieldUuid: Uuid): string;
	/** The sibling holding the link a capture writes to its case. */
	url(fieldUuid: Uuid): string;
	/** The sibling holding a datetime answer's case value as text. */
	datetime(fieldUuid: Uuid): string;
	/**
	 * The sibling holding a case name's or external id's value trimmed, which
	 * every write of that value names.
	 */
	trimmed(fieldUuid: Uuid): string;
	/**
	 * A count-bound repeat's reserved calculated-count name. The domain
	 * carrier plan determines whether its physical node is needed.
	 */
	count(repeatUuid: Uuid): string;
	/** A query repeat's wrapper child holding its query's ids (the count
	 * placement's `@ids`). Reserved in both placements. */
	queryIds(repeatUuid: Uuid): string;
	/** A query repeat's wrapper child holding how many ids its query found. */
	queryCount(repeatUuid: Uuid): string;
	/** A query repeat's wrapper child holding how many rows it holds. */
	queryPosition(repeatUuid: Uuid): string;
	/** A query repeat's row child holding the row's record id. */
	queryId(repeatUuid: Uuid): string;
	/** A query repeat's row child holding the row's 0-based position. */
	queryIndex(repeatUuid: Uuid): string;
	/** The operations group of an authored scope, the form root or a repeat. */
	operations(scope: FormPath): string;
	/** The extension-subcase group of an authored scope. */
	subcases(scope: FormPath): string;
	/** The selected-cases repeat of an authored scope. */
	selectedCases(scope: FormPath): string;
	/** The one-row repeat around a root create keyed by an answer. */
	keyed(operationUuid: Uuid): string;
	/** That repeat's count node. */
	keyedCount(operationUuid: Uuid): string;
	/** The group whose relevance carries an operation's condition. */
	condition(operationUuid: Uuid): string;
	/** One of an operation's update-only guard blocks. */
	guard(operationUuid: Uuid, kind: GuardKind): string;
	/**
	 * The Hidden Value an advanced open action names as its `owner_id`,
	 * for a create or a registration's own case whose owner HQ's build would
	 * not set as the operation states it (`advancedOwnerNodeValue`).
	 */
	owner(operationUuid: Uuid): string;
	/**
	 * The Hidden Value `nova_instant_<operation id>_<n>` that reads the `n`th
	 * typed leaf holding `now()` of an operation's date-and-time writes once
	 * (from 1, in write order), in the `nova_operations` group of the
	 * operation's scope. Each print of a value evaluates it again, and `now()`
	 * reads the clock each time, so the leaf is read once into this node.
	 * Which leaves take one is the emitter's classification
	 * (`xpath/wire/instant.ts::storedDatetimeValue`), so a name is allocated
	 * for each such leaf after every other name of the
	 * scope, and an added or removed clock read renames nothing else.
	 */
	instant(operationUuid: Uuid, n: number): string;
	/**
	 * The `n`th source-lowered subcase block: in the operations namespace of
	 * `operationsScope` when it stands in a selected-cases group, otherwise in
	 * its own `nova_subcases` group, which holds no authored name.
	 */
	subcase(n: number, operationsScope?: FormPath): string;
	/** The shared update of every selected case, at the form root. */
	updateSelectedCases(): string;
	/** The group whose relevance gates that shared update. */
	conditionUpdateSelectedCases(): string;
	/** The close of every selected case, at the form root. */
	closeSelectedCases(): string;
	/** The group whose relevance carries a Save to Case close's condition. */
	conditionClose(): string;
	/** The close-only block of the form's own case, inside that group. */
	close(): string;
	/** Every question- and operation-owned node the plan allocated. */
	readonly nodes: readonly GeneratedNode[];
}

export { operationGuardKinds, writesFixedTextColumn } from "@/lib/domain";

export { isKeyedRootCreate } from "@/lib/domain/basicCaseSlots";

/**
 * What the owner node of a create, or of a registration's own case, holds
 * where the operation becomes an advanced open action: `acting-user` (the
 * worker, `session/context/userid`), `unowned` (`'-'`), or nothing.
 *
 * HQ's build sets an open action's owner to the worker unless its
 * `case_properties` name `owner_id`, or every index it carries is an
 * extension (`xform.py::autoset_owner_id_for_advanced_action`), in which case
 * it writes `-`. So a node is needed exactly where the stated owner is not the
 * one HQ would set: the worker on a case whose every link is an extension,
 * and `unowned` on a case with no link or with a child link. An owner read
 * from a question names that question, and any other owner cannot be an
 * open action's (`advancedPlacement.ts`'s `owner` clause), so neither takes
 * a node. Neither does a create keyed by an answer, which is never an open
 * action (its `keyed` clause).
 *
 * The answer reads only the operation, never where it is placed, so the
 * node's name is the same whichever placement the operation takes.
 */
export function advancedOwnerNodeValue(
	formType: BlueprintDoc["forms"][Uuid]["type"],
	operation: CaseOperation,
): "acting-user" | "unowned" | undefined {
	const opens =
		operation.action === "own"
			? formType === "registration"
			: operation.action === "create" &&
				operation.target.kind === "new" &&
				operation.target.idFrom === undefined;
	if (!opens) return undefined;
	const owner = operation.owner?.kind ?? "acting-user";
	const links = operation.links ?? [];
	if (links.some((link) => link.relationshipQuestion !== undefined))
		return operation.owner !== undefined &&
			(owner === "unowned" || owner === "acting-user")
			? owner
			: undefined;
	const allExtension =
		links.length > 0 &&
		links.every((link) => link.relationship === "extension");
	if (owner === "acting-user") return allExtension ? "acting-user" : undefined;
	if (owner === "unowned") return allExtension ? undefined : "unowned";
	return undefined;
}

/**
 * The trimmed sibling of the question at `path`, which every write of a case
 * name or an external id names in place of the question.
 */
export function trimmedValuePath(
	plan: GeneratedNodePlan,
	fieldUuid: Uuid,
	path: FormPath,
): FormPath {
	return path.parent().child(plan.trimmed(fieldUuid));
}

const OPERATIONS = "nova_operations";
const SUBCASES = "nova_subcases";
const SELECTED_CASES = "nova_selected_cases";
const UPDATE_SELECTED_CASES = "nova_update_selected_cases";
const CLOSE_SELECTED_CASES = "nova_close_selected_cases";
const CLOSE = "nova_close";

/** Who a held path's segments belong to: an operation, or the own close. */
type HeldOwner = Uuid | typeof OWN_CLOSE;
const OWN_CLOSE = "own-close";

interface HeldPath {
	readonly owner: HeldOwner;
	/** Immediate authored container, absent at the root. */
	readonly parent: Uuid | undefined;
	readonly segments: readonly [string, ...string[]];
}

/**
 * Every held Save to Case path of the form: each operation's held
 * placement and the form's held own close. A held path is where a
 * published app keeps a block, so its segments are taken before anything
 * else is named: the first in its scope (the form root, or the held
 * repeat's row), the rest in that scope's operations namespace. A hold
 * that no longer expresses its subject still reserves its path, so no
 * generated name depends on the placement the plan reads these names for.
 */
function heldSaveToCasePaths(form: BlueprintDoc["forms"][Uuid]): {
	readonly paths: readonly HeldPath[];
	firstSegments(parent: Uuid | undefined): readonly string[];
} {
	const paths: HeldPath[] = [];
	for (const operation of orderedCaseOperations(form)) {
		const placement = operation.placement;
		if (placement?.kind === "save-to-case")
			paths.push({
				owner: operation.uuid,
				parent: placement.parent ?? placement.repeat,
				segments: placement.path,
			});
	}
	if (form.ownClosePlacement !== undefined)
		paths.push({
			owner: OWN_CLOSE,
			parent: form.ownClosePlacement.parent,
			segments: form.ownClosePlacement.path,
		});
	return {
		paths,
		firstSegments: (parent) =>
			paths
				.filter((path) => path.parent === parent)
				.map((path) => path.segments[0]),
	};
}

/** Every name is allocated before the first reader gets the plan. */
export const planGeneratedNodes: (
	doc: BlueprintDoc,
	formUuid: Uuid,
) => GeneratedNodePlan = documentAnswerBy(
	"generated node plan",
	(formUuid: Uuid) => formUuid,
	allocateGeneratedNodes,
);

function allocateGeneratedNodes(
	doc: BlueprintDoc,
	formUuid: Uuid,
): GeneratedNodePlan {
	const form = doc.forms[formUuid];
	if (form === undefined)
		throw new Error(
			`Nova was asked to name the generated nodes of form ${formUuid}, which the app does not hold.`,
		);
	const structure = formStructure(doc, formUuid);
	if (structure === undefined)
		throw new Error(
			`Nova could not resolve the structure of form ${formUuid} while naming its generated nodes.`,
		);
	const countNames = planRepeatCountNames(structure);
	const queryNames = planQueryRepeatNames(structure);
	const nodes: GeneratedNode[] = [];
	const byOwner = new Map<string, string>();
	const ownerKey = (purpose: GeneratedNodePurpose, owner: Uuid, part = "") =>
		`${purpose}\u0000${owner}\u0000${part}`;
	const record = (
		purpose: GeneratedNodePurpose,
		owner: Uuid,
		name: string,
		part = "",
	): void => {
		byOwner.set(ownerKey(purpose, owner, part), name);
		nodes.push({ purpose, name, owner });
	};
	const reservedQueryNames = (repeatUuid: Uuid) => {
		const reserved = queryNames.get(repeatUuid);
		if (reserved === undefined)
			throw new Error(
				`Nova reserved no generated names for the query repeat ${repeatUuid} in form ${formUuid}. The reservation and the plan of generated nodes walk the same fields, so they must agree.`,
			);
		return reserved;
	};
	/** Take a reserved name in its scope; the scope must still hold it free. */
	const takeReserved = (
		scope: Namespace,
		purpose: GeneratedNodePurpose,
		owner: Uuid,
		name: string,
	): void => {
		if (scope.allocate(name) !== name)
			throw new Error(
				`The reserved ${purpose} name ${name} is already in use in form ${formUuid}. The reservation must take every name before anything else of its scope.`,
			);
		record(purpose, owner, name);
	};

	const trimmedFields = caseScalarTextGuards(doc, formUuid);

	let localization: ReturnType<typeof commCareLocalization> | undefined;
	/** Whether a question's protected validation message has a carrier: the builder writes a
	 *  message only where its bind carries a constraint, so a message with none reserves no
	 *  name. The guards are every candidate's, not only those a placement gives an action,
	 *  because the placement plan reads this one. */
	const protectsMessage = (
		field: Field,
		validate: Expression | undefined,
	): boolean => {
		if (
			!bindCarriesConstraint(
				field.kind,
				validate,
				trimmedFields.get(field.uuid),
			)
		)
			return false;
		const slot =
			"extended_validate_msg" in field &&
			field.extended_validate_msg !== undefined
				? "extended_validate_msg"
				: "validate_msg";
		if (
			slot === "validate_msg" &&
			(!("validate_msg" in field) || field.validate_msg === undefined)
		)
			return false;
		localization ??= commCareLocalization(doc);
		const unitId = makeTranslationUnitId("field", field.uuid, slot);
		const active = localization;
		return constraintMessageNeedsProtection(
			active.languages.map((language) => active.prose(language, unitId)),
		);
	};

	// Each question an operation writes from gets its sibling (`nova_url_`
	// for a capture's link, `nova_datetime_` for a date and time) whichever
	// place the write takes, so no generated name depends on the placement
	// that reads this plan.
	const writeViews = formCaseWriteViews(doc, formUuid);
	const held = heldSaveToCasePaths(form);

	// Field namespaces: one per container's child element, in field order.
	const fieldScopes = new Map<string, Namespace>();
	const positioned = new Map<Uuid, { scope: Namespace; fieldId: string }>();
	const heldContainerScopes = new Map<string, Uuid | undefined>();
	const containerScopes = new Map<Uuid, FormPath>();
	const walk = (parentUuid: Uuid, parentPath: FormPath, root: boolean) => {
		const children = (structure.fieldOrder.get(parentUuid) ?? []).flatMap(
			(uuid) => {
				const field = doc.fields[uuid];
				// Validation can plan the valid scopes while a field ID is still invalid.
				return field !== undefined && XML_ELEMENT_NAME_REGEX.test(field.id)
					? [field]
					: [];
			},
		);
		const scopeKey: Uuid | undefined = root ? undefined : parentUuid;
		const scope = new Namespace([
			...children.map((field) => field.id),
			...held.firstSegments(scopeKey),
		]);
		heldContainerScopes.set(parentPath.toXPath(), scopeKey);
		fieldScopes.set(parentPath.toXPath(), scope);
		const parent = doc.fields[parentUuid];
		if (parent?.kind === "repeat" && parent.repeat_mode === "query_bound") {
			const reserved = reservedQueryNames(parentUuid);
			takeReserved(scope, "query-id", parentUuid, reserved.id);
			takeReserved(scope, "query-index", parentUuid, reserved.index);
		}
		for (const field of children) {
			const path = parentPath.child(field.id);
			if (field.kind === "case_change")
				positioned.set(field.operationUuid, { scope, fieldId: field.id });
			const expression = expressionSlotValue(doc, {
				entity: "field",
				uuid: field.uuid,
				slot: "validate",
			});
			if (fieldKindCarriesValidation(field.kind) && expression !== undefined) {
				planConstraintCollections(expression, field.uuid, doc, path, (n) => {
					const name = scope.allocate(
						generatedBaseName("constraint-count", field.id, String(n)),
					);
					record("constraint-count", field.uuid, name, String(n));
					return name;
				});
			}
			if (protectsMessage(field, expression))
				record(
					"constraint-message",
					field.uuid,
					scope.allocate(generatedBaseName("constraint-message", field.id)),
				);
			const views = writeViews.get(field.uuid) ?? [];
			if (isCaptureField(field) && views.some((view) => view.link))
				record(
					"url",
					field.uuid,
					scope.allocate(generatedBaseName("url", field.id)),
				);
			const caseTypes = effectiveCaseTypes(doc);
			if (
				views.some(
					(view) =>
						!view.link &&
						writesMoment(
							field,
							caseTypes,
							views,
							view,
							expressionFacts(doc).openingDayAnswers,
						),
				)
			)
				record(
					"datetime",
					field.uuid,
					scope.allocate(generatedBaseName("datetime", field.id)),
				);
			if (trimmedFields.has(field.uuid))
				record(
					"trimmed",
					field.uuid,
					scope.allocate(generatedBaseName("trimmed", field.id)),
				);
			if (field.kind === "repeat" && field.repeat_mode === "count_bound") {
				const name = countNames.get(field.uuid);
				if (name === undefined)
					throw new Error(
						`Missing reserved repeat count name for ${field.uuid}.`,
					);
				if (scope.allocate(name) !== name)
					throw new Error(
						`The reserved repeat count name ${name} is already in use.`,
					);
				record("count", field.uuid, name);
			}
			if (field.kind === "repeat" && field.repeat_mode === "query_bound") {
				const reserved = reservedQueryNames(field.uuid);
				const wrapper = new Namespace(["item"]);
				takeReserved(wrapper, "query-ids", field.uuid, reserved.ids);
				takeReserved(wrapper, "query-count", field.uuid, reserved.count);
				takeReserved(wrapper, "query-position", field.uuid, reserved.position);
			}
		}
		for (const field of children) {
			if (!isContainer(field)) continue;
			const childPath = descendFormPathIntoField(
				field,
				parentPath.child(field.id),
			);
			walk(field.uuid, childPath, false);
			containerScopes.set(field.uuid, childPath);
		}
	};
	walk(formUuid, FormPath.root(form.dataRootName), true);

	// Each scope's containers, after its questions' generated siblings.
	const containers = new Map<
		string,
		{ operations: string; subcases: string; selectedCases: string }
	>();
	for (const scopePath of [
		FormPath.root(form.dataRootName),
		...containerScopes.values(),
	]) {
		const scope = fieldScopes.get(scopePath.toXPath()) ?? new Namespace([]);
		// A held path that passes through a container names that container:
		// the scope's one group of its kind, which unheld blocks share.
		const heldHere = new Set(
			held.firstSegments(heldContainerScopes.get(scopePath.toXPath())),
		);
		const container = (base: string) =>
			heldHere.has(base) ? base : scope.allocate(base);
		containers.set(scopePath.toXPath(), {
			operations: container(OPERATIONS),
			subcases: container(SUBCASES),
			selectedCases: container(SELECTED_CASES),
		});
	}

	// Operations namespaces: one per authored scope.
	const operations = orderedCaseOperations(form);
	const { severalCases, moduleCaseType } = caseSlotFacts(doc, formUuid);
	const scopeOf = (operation: CaseOperation): string => {
		const parent =
			operation.placement?.kind === "save-to-case"
				? (operation.placement.parent ?? operation.forEach?.repeat)
				: operation.forEach?.repeat;
		return (
			(parent === undefined ? undefined : containerScopes.get(parent)) ??
			FormPath.root(form.dataRootName)
		).toXPath();
	};
	// Every held segment after the first is taken in its scope's operations
	// namespace before anything is allocated there.
	const heldRest = new Map<string, Map<string, Set<HeldOwner>>>();
	for (const path of held.paths) {
		const scopePath =
			path.parent === undefined
				? FormPath.root(form.dataRootName)
				: containerScopes.get(path.parent);
		if (scopePath === undefined) continue;
		const key = scopePath.toXPath();
		let names = heldRest.get(key);
		if (names === undefined) {
			names = new Map();
			heldRest.set(key, names);
		}
		for (const segment of path.segments.slice(1)) {
			const owners = names.get(segment) ?? new Set<HeldOwner>();
			owners.add(path.owner);
			names.set(segment, owners);
		}
	}
	const operationScopes = new Map<string, Namespace>();
	const operationNamespace = (scopePath: string): Namespace => {
		let scope = operationScopes.get(scopePath);
		if (scope === undefined) {
			scope = new Namespace([
				...operations
					.filter((candidate) => scopeOf(candidate) === scopePath)
					.map((candidate) => candidate.id),
				...(heldRest.get(scopePath)?.keys() ?? []),
			]);
			operationScopes.set(scopePath, scope);
		}
		return scope;
	};
	for (const operation of operations) operationNamespace(scopeOf(operation));
	/**
	 * Allocate `base` for `owner`: a name the owner's own held path holds is
	 * the owner's, kept as held; any other taken name takes a suffix.
	 */
	const allocateFor = (
		scopePath: string,
		owner: HeldOwner,
		base: string,
	): string =>
		heldRest.get(scopePath)?.get(base)?.has(owner) === true
			? base
			: operationNamespace(scopePath).allocate(base);
	// Saved operations can sit in separate physical groups in the same
	// repeat or at the form root. Siblings in those groups have separate
	// names, even when both operations got the same editor name in HQ.
	const physicalGroups = new Map<
		string,
		Map<string, (typeof held.paths)[number][]>
	>();
	for (const path of held.paths) {
		if (path.segments.length < 2) continue;
		const scope =
			path.parent === undefined
				? FormPath.root(form.dataRootName)
				: containerScopes.get(path.parent);
		if (scope === undefined) continue;
		const group = path.segments[0];
		const key = scope.toXPath();
		const groups = physicalGroups.get(key) ?? new Map();
		const members = groups.get(group) ?? [];
		members.push(path);
		groups.set(group, members);
		physicalGroups.set(key, groups);
	}
	const physicalNamespaces = new Map<string, Namespace>();
	const localNamespace = (scopePath: string, operation: CaseOperation) => {
		const groups = physicalGroups.get(scopePath);
		if (!groups || groups.size < 2) return;
		const placement = operation.placement;
		const group =
			placement?.kind === "save-to-case" && placement.path.length > 1
				? placement.path[0]
				: containers.get(scopePath)?.operations;
		if (group === undefined) return;
		const key = `${scopePath}/${group}`;
		let namespace = physicalNamespaces.get(key);
		const members = groups.get(group) ?? [];
		if (!namespace) {
			namespace = new Namespace([
				...members.flatMap((path) => path.segments.slice(1)),
				...(containers.get(scopePath)?.operations === group
					? operations
							.filter(
								(item) =>
									scopeOf(item) === scopePath &&
									item.placement?.kind !== "save-to-case",
							)
							.map((item) => item.id)
					: []),
			]);
			physicalNamespaces.set(key, namespace);
		}
		return { namespace, members };
	};
	const operationByUuid = new Map(
		operations.map((operation) => [operation.uuid, operation]),
	);
	const inheritedGuards = caseOperationConditionalGuardUuids(
		doc,
		formUuid,
		operations,
	);
	for (const operation of operations) {
		const scopePath = scopeOf(operation);
		const local = localNamespace(scopePath, operation);
		const scope = local?.namespace ?? operationNamespace(scopePath);
		const allocate = (base: string) =>
			local === undefined
				? allocateFor(scopePath, operation.uuid, base)
				: local.members.some(
							({ owner, segments }) =>
								owner === operation.uuid && segments.slice(1).includes(base),
						)
					? base
					: local.namespace.allocate(base);
		const keyedRoot = isKeyedRootCreate(
			operation,
			severalCases && caseOperationRunsPerSelectedCase(operation),
		);
		const heldPath =
			operation.placement?.kind === "save-to-case"
				? operation.placement.path
				: undefined;
		// Basic subcase leaves hold the publishing slot, whose guard instead
		// keeps the operation name. In other regions reuse the saved leaf.
		const keptSubcase =
			heldPath !== undefined && isAllocatedName(heldPath[0], SUBCASES);
		const heldName = keptSubcase
			? operation.id
			: (heldPath?.at(-1) ?? operation.id);
		if (keyedRoot) {
			const keyedBase = generatedBaseName("keyed", heldName);
			// A saved repeat can already have a suffix. The operation's
			// local child name and its logical editor id can differ.
			const savedWrapper = heldPath?.at(-2);
			const keyed =
				savedWrapper !== undefined ? savedWrapper : scope.peek(keyedBase);
			record(
				"keyed-count",
				operation.uuid,
				allocate(generatedBaseName("keyed-count", keyed)),
			);
			record("keyed", operation.uuid, allocate(savedWrapper ?? keyedBase));
		}
		const conditional =
			operation.condition !== undefined ||
			[...(inheritedGuards.get(operation.uuid) ?? [])].some(
				(uuid) => operationByUuid.get(uuid)?.condition !== undefined,
			);
		if (conditional) {
			const conditionBase = generatedBaseName("condition", heldName);
			const parent = heldPath?.at(-2);
			const savedCondition =
				!keyedRoot &&
				parent !== undefined &&
				isAllocatedName(parent, conditionBase)
					? parent
					: undefined;
			record(
				"condition",
				operation.uuid,
				allocate(savedCondition ?? conditionBase),
			);
		}
		const position = positioned.get(operation.uuid);
		for (const kind of operationGuardKinds(
			operationWithSharedLookups(doc, formUuid, operation),
		)) {
			const base = generatedBaseName(
				"guard",
				position?.fieldId ?? heldName,
				kind,
			);
			record(
				"guard",
				operation.uuid,
				position === undefined ? allocate(base) : position.scope.allocate(base),
				kind,
			);
		}
	}
	const root = FormPath.root(form.dataRootName).toXPath();
	const rootOperations = operationNamespace(root);
	const conditionUpdateSelectedCases = rootOperations.allocate(
		generatedBaseName("condition", UPDATE_SELECTED_CASES.slice("nova_".length)),
	);
	const updateSelectedCases = rootOperations.allocate(UPDATE_SELECTED_CASES);
	const closeSelectedCases =
		heldRest.get(root)?.get(CLOSE_SELECTED_CASES)?.has(OWN_CLOSE) === true
			? CLOSE_SELECTED_CASES
			: rootOperations.peek(CLOSE_SELECTED_CASES);
	const conditionClose = allocateFor(
		root,
		OWN_CLOSE,
		generatedBaseName("condition", CLOSE.slice("nova_".length)),
	);
	const close = allocateFor(root, OWN_CLOSE, CLOSE);

	// Each owner node is a sibling of the questions of its operation's scope
	// (the form root, or the create's repeat row), allocated after every other
	// name of that scope, its containers included, so adding or removing one
	// renames nothing else.
	for (const operation of operations) {
		if (advancedOwnerNodeValue(form.type, operation) === undefined) continue;
		const scope = fieldScopes.get(scopeOf(operation));
		if (scope === undefined)
			throw new Error(
				`Nova found no scope for the owner node of case operation ${operation.id} in form ${formUuid}. Every operation runs at the form root or in one of its repeats, and each of those has one.`,
			);
		record(
			"owner",
			operation.uuid,
			scope.allocate(generatedBaseName("owner", operation.id)),
		);
	}

	// Clock nodes are last. Count typed leaves, not calls: a condition
	// can read now() without its result needing a node, and a typed leaf
	// can read now() several times. A direct field copy never reads now()
	// in the write itself, so only datetime destinations need classification.
	const clockReads = new Map<Uuid, number>();
	for (const operation of operations) {
		for (const write of operation.writes ?? []) {
			// Linked writes have no Save to Case block. Its property slot
			// cannot describe the linked destination, even if both cases
			// declare the same property. Validation reports unsupported writes.
			if (write.via !== undefined || !holdsClockRead(write.value)) continue;
			const type =
				operation.retype ??
				(operation.action === "own" ? moduleCaseType : operation.caseType);
			const destination = effectiveCaseTypes(doc)
				.find((candidate) => candidate.name === type)
				?.properties.find((property) => property.name === write.property);
			if (
				!savesFormattedInstant(
					write,
					caseWriteCalendarDayRead(doc, write.value),
					destination?.data_type,
					undefined,
				)
			)
				continue;
			const context = requireExpressionContext(doc, {
				entity: "form",
				uuid: formUuid,
				slot: "case_operation_write_value",
				member: { operationUuid: operation.uuid, property: write.property },
			});
			for (const leaf of instantLeaves(instantOperand(write.value, context))) {
				if (storedAsTypedInstant(leaf) && holdsClockRead(leaf.value))
					clockReads.set(
						operation.uuid,
						(clockReads.get(operation.uuid) ?? 0) + 1,
					);
			}
		}
	}
	if (clockReads.size > 0) {
		for (const operation of caseOperationsInSubmissionOrder(
			doc,
			formUuid,
			operations,
		)) {
			const count = clockReads.get(operation.uuid) ?? 0;
			for (let n = 1; n <= count; n++) {
				const part = String(n);
				const name = allocateFor(
					scopeOf(operation),
					operation.uuid,
					generatedBaseName("instant", operation.id, part),
				);
				record("instant", operation.uuid, name, part);
			}
		}
	}

	const lookup = (
		purpose: GeneratedNodePurpose,
		owner: Uuid,
		part = "",
	): string => {
		const name = byOwner.get(ownerKey(purpose, owner, part));
		if (name === undefined)
			throw new Error(
				`Nova looked for the ${purpose} node of ${owner}${part ? ` (${part})` : ""} in form ${formUuid}, and the form's plan of generated nodes holds none. The emitter and the plan must agree on which nodes a form has.`,
			);
		return name;
	};
	const container = (scope: FormPath) =>
		containers.get(scope.toXPath()) ?? {
			operations: OPERATIONS,
			subcases: SUBCASES,
			selectedCases: SELECTED_CASES,
		};

	return {
		constraintCount: (fieldUuid, ordinal) =>
			lookup("constraint-count", fieldUuid, String(ordinal)),
		constraintMessage: (fieldUuid) => lookup("constraint-message", fieldUuid),
		url: (fieldUuid) => lookup("url", fieldUuid),
		datetime: (fieldUuid) => lookup("datetime", fieldUuid),
		trimmed: (fieldUuid) => lookup("trimmed", fieldUuid),
		count: (repeatUuid) => lookup("count", repeatUuid),
		queryIds: (repeatUuid) => lookup("query-ids", repeatUuid),
		queryCount: (repeatUuid) => lookup("query-count", repeatUuid),
		queryPosition: (repeatUuid) => lookup("query-position", repeatUuid),
		queryId: (repeatUuid) => lookup("query-id", repeatUuid),
		queryIndex: (repeatUuid) => lookup("query-index", repeatUuid),
		operations: (scope) => container(scope).operations,
		subcases: (scope) => container(scope).subcases,
		selectedCases: (scope) => container(scope).selectedCases,
		keyed: (operationUuid) => lookup("keyed", operationUuid),
		keyedCount: (operationUuid) => lookup("keyed-count", operationUuid),
		condition: (operationUuid) => lookup("condition", operationUuid),
		guard: (operationUuid, kind) => lookup("guard", operationUuid, kind),
		owner: (operationUuid) => lookup("owner", operationUuid),
		instant: (operationUuid, n) => lookup("instant", operationUuid, String(n)),
		subcase: (n, operationsScope) =>
			operationsScope === undefined
				? `nova_subcase_${n}`
				: (operationScopes
						.get(operationsScope.toXPath())
						?.peek(`nova_subcase_${n}`) ?? `nova_subcase_${n}`),
		updateSelectedCases: () => updateSelectedCases,
		conditionUpdateSelectedCases: () => conditionUpdateSelectedCases,
		closeSelectedCases: () => closeSelectedCases,
		conditionClose: () => conditionClose,
		close: () => close,
		nodes,
	};
}

/**
 * The purposes of the nodes Nova writes beside a form's authored content:
 * each a Hidden Value outside the case region, which the reader of CommCare
 * HQ's forms folds back into its owner. A keyed repeat and its count, a
 * condition group, a guard and a clock node stand in a `nova_operations`
 * group, the case region, which is compared as the blocks it holds.
 */
const GENERATED_BESIDE_CONTENT: ReadonlySet<GeneratedNodePurpose> =
	new Set<GeneratedNodePurpose>([
		"constraint-count",
		"constraint-message",
		"url",
		"datetime",
		"trimmed",
		"count",
		"query-ids",
		"query-count",
		"query-position",
		"query-id",
		"query-index",
		"owner",
	]);

/**
 * Every generated node outside the case region that the form's source holds
 * when `expandDoc` writes `doc` with `attachmentTarget`, keyed by its absolute
 * data path (`/data/...`), each the plan's own `GeneratedNode`.
 *
 * The plan reserves names the source may not use: a count-bound repeat's
 * count where the count needs no node, a query repeat's nodes where it takes
 * model iteration, its position node where nothing reads it, a link, a date
 * and time's text or a trimmed value where no case change reads it, and a
 * protected message's carrier where no constraint carries the message. So
 * each node is kept by the rule the XForm builder writes it by
 * (`builder.ts::buildFieldParts`, `buildRepeat`, and the owner nodes of an
 * advanced form's open actions), over the document the builder is handed
 * (`emissionPlan.ts::emissionPlan`), and placed by the function the builder
 * places it by.
 */
export function generatedNodePaths(
	doc: BlueprintDoc,
	formUuid: Uuid,
	attachmentTarget: CaptureUrlTarget | null,
): ReadonlyMap<string, GeneratedNode> {
	const wireDoc = emissionPlan(doc).doc;
	const plan = planGeneratedNodes(wireDoc, formUuid);
	const form = formStructure(doc, formUuid);
	if (form === undefined)
		throw new Error(
			`Nova could not resolve the structure of form ${formUuid} while placing its generated nodes.`,
		);
	const locations = collectFieldLocations(wireDoc, formUuid);
	const { guards, siblings: trimmed } = placedCaseScalarText(
		wireDoc,
		formUuid,
		true,
	);
	const siblings = caseWriteSiblingPaths(
		wireDoc,
		formUuid,
		plan,
		attachmentTarget,
	);
	const counts = planRepeatCountCarriers(
		form,
		referencedCountResults(doc, formUuid),
		expressionFacts(doc),
	);
	const positionsRead = queryRepeatNodeReads(wireDoc, formUuid).positions;
	const caseWire = planFormCaseWire(wireDoc, formUuid, { attachmentTarget });
	const owners = caseWire.kind === "advanced" ? caseWire.generated : [];

	const fieldPath = (uuid: Uuid): FormPath => {
		const location = locations.get(uuid);
		if (location === undefined)
			throw new Error(
				`Nova's plan of generated nodes for form ${formUuid} names question ${uuid}, which the form does not hold.`,
			);
		return location.path;
	};
	const placed = (node: GeneratedNode): FormPath | undefined => {
		switch (node.purpose) {
			case "constraint-count":
			case "constraint-message":
			case "count":
				return presentBesideQuestion(node)
					? fieldPath(node.owner).parent().child(node.name)
					: undefined;
			case "url": {
				const path = captureUrlNodePath(
					plan,
					node.owner,
					fieldPath(node.owner),
				);
				return attachmentTarget !== null && siblings.has(path.toXPath())
					? path
					: undefined;
			}
			case "datetime": {
				const path = datetimeCaseValuePath(
					plan,
					node.owner,
					fieldPath(node.owner),
				);
				return trimmed.has(node.owner) || siblings.has(path.toXPath())
					? path
					: undefined;
			}
			case "trimmed":
				return trimmed.has(node.owner)
					? trimmedValuePath(plan, node.owner, fieldPath(node.owner))
					: undefined;
			case "query-ids":
			case "query-count":
			case "query-position":
				return effectiveQueryRepeatPlacement(form, node.owner) === "count" &&
					(node.purpose !== "query-position" || positionsRead.has(node.owner))
					? fieldPath(node.owner).child(node.name)
					: undefined;
			case "query-id":
			case "query-index": {
				const repeat = wireDoc.fields[node.owner];
				return repeat !== undefined &&
					effectiveQueryRepeatPlacement(form, node.owner) === "count"
					? descendFormPathIntoField(repeat, fieldPath(node.owner)).child(
							node.name,
						)
					: undefined;
			}
			case "owner": {
				const owner = owners.find(
					(candidate) =>
						candidate.operationUuid === node.owner &&
						candidate.name === node.name,
				);
				return owner?.scope.child(owner.name);
			}
			default:
				return undefined;
		}
	};
	/** A validation count is written wherever the plan names it, a protected
	 *  message's carrier where its question's bind carries a constraint, and a
	 *  count-bound repeat's count where the count needs a node of its own. */
	const presentBesideQuestion = (node: GeneratedNode): boolean => {
		if (node.purpose === "constraint-count") return true;
		if (node.purpose === "count")
			return counts.forRepeat(node.owner)?.materialized === true;
		const field = wireDoc.fields[node.owner];
		return (
			field !== undefined &&
			bindCarriesConstraint(
				field.kind,
				expressionSlotValue(wireDoc, {
					entity: "field",
					uuid: node.owner,
					slot: "validate",
				}),
				guards.get(node.owner),
			)
		);
	};

	const paths = new Map<string, GeneratedNode>();
	for (const node of plan.nodes) {
		if (!GENERATED_BESIDE_CONTENT.has(node.purpose)) continue;
		const path = placed(node);
		if (path !== undefined) paths.set(path.toXPath(), node);
	}
	return paths;
}
