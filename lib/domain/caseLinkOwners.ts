import {
	advancedKindTriggers,
	unplacedSessionGuardBlocks,
} from "./advancedEntryDatums";
import type { BlueprintDoc, PersistableDoc } from "./blueprint";
import {
	type CaseTypeFlow,
	caseEffectLayout,
	type DirectCaseTypes,
	formSelectsSeveralCases,
	joinCaseTypes,
	type RelevantCaseGroup,
	walkCaseTypeFlow,
} from "./caseEffectLayout";
import {
	orderCaseSelections,
	orderSelectionIndex,
} from "./caseSelectionIdentity";
import {
	analyzeCaseOperationTargetOrder,
	caseConditionByAnswer,
	generatedCreate,
	targetsOpeningChoice,
} from "./caseTargetOrder";
import { caseOperationLinkTypes } from "./caseTypeFormula";
import type { Expression } from "./expression/types";
import { firstModuleListingForm } from "./formMembership";
import {
	type CaseOperation,
	isSelectedEntryCaseTarget,
	omitsEmptyCaseUpdate,
	operationGuardKinds,
	orderedCaseOperations,
} from "./forms";
import { menuWithInheritedCaseSettings } from "./listedForms";
import { asWalkableDoc } from "./mediaRefs";
import {
	effectiveCaseSearchConfig,
	isOwnerOnlyCaseSearchConfig,
} from "./modules";
import { isDeeplySettled } from "./settled";
import type { Uuid } from "./uuid";

function directChoice(op: CaseOperation): boolean {
	return (
		targetsOpeningChoice(op) ||
		(op.placement?.kind === "save-to-case" &&
			op.placement.keepTargetId === true &&
			isSelectedEntryCaseTarget(op.target))
	);
}

/** A link can address a case created here or one the worker selected.
 * Earlier changes to the same ID determine which type receives the link. */
export function linkTypesDependOnLayout(
	operations: readonly CaseOperation[],
): boolean {
	return operations.some(
		(op) =>
			op.links?.length &&
			(op.action === "own" ||
				op.target?.kind === "op" ||
				op.target?.kind === "session" ||
				directChoice(op)),
	);
}

const sharedByParent = new WeakMap<
	PersistableDoc["forms"],
	ReadonlyMap<Uuid, readonly Uuid[]>
>();

/** A shared entry has its own selection order, but no operations of its
 * own. Group the routes once for a whole pass over a settled document. */
function sharedEntries(doc: PersistableDoc, formUuid: Uuid): readonly Uuid[] {
	const cached = sharedByParent.get(doc.forms);
	if (cached) return cached.get(formUuid) ?? [];
	if (!isDeeplySettled(doc.forms))
		return Object.values(doc.forms)
			.filter((entry) => entry.shadowOf?.form === formUuid)
			.map((entry) => entry.uuid);
	const routes = new Map<Uuid, Uuid[]>();
	for (const entry of Object.values(doc.forms)) {
		const parent = entry.shadowOf?.form;
		if (!parent) continue;
		const entries = routes.get(parent) ?? [];
		entries.push(entry.uuid);
		routes.set(parent, entries);
	}
	sharedByParent.set(doc.forms, routes);
	return routes.get(formUuid) ?? [];
}

type SelectionId = "session" | `selection:${Uuid}`;

/** Resolve references in the form that printed them. A second entry can
 * reorder or replace a choice, including its menu, without changing its ID.
 * The selected case and a direct read of that same choice are one address. */
function openingChoices(
	doc: BlueprintDoc | PersistableDoc,
	formUuid: Uuid,
	moduleType: string | undefined,
	operations: readonly CaseOperation[],
	entryUuid?: Uuid,
) {
	const selections = orderCaseSelections(doc, formUuid);
	const own = orderSelectionIndex(doc, formUuid, { kind: "session" });
	const session = own === undefined ? undefined : selections[own]?.uuid;
	const idOf = (uuid: Uuid): SelectionId =>
		uuid === session ? "session" : `selection:${uuid}`;
	const targets = new Map<Uuid, SelectionId>();
	for (const op of operations) {
		if (op.action === "own" || op.target?.kind === "session") {
			if (doc.forms[formUuid].type !== "registration")
				targets.set(op.uuid, "session");
		} else if (directChoice(op)) {
			const index = orderSelectionIndex(doc, formUuid, op.target);
			const choice = index === undefined ? undefined : selections[index];
			if (choice) targets.set(op.uuid, idOf(choice.uuid));
		}
	}
	const types = new Map<SelectionId, Set<string>>();
	if (!targets.size) return { targets, types };
	const owner = firstModuleListingForm(doc.formOrder, formUuid);
	const module = owner === undefined ? undefined : doc.modules[owner];
	let advanced: boolean | undefined;
	const otherTypes = (menu: Uuid) => {
		const source = menuWithInheritedCaseSettings(doc, menu);
		const others = source?.caseListConfig?.additionalCaseTypes;
		if (!source || !others?.length) return [];
		// Basic browse includes the other types. An Advanced manual datum
		// selects just its declared type. Its standalone Search can return
		// other types even though the browse list never shows them.
		advanced ??=
			module !== undefined &&
			advancedKindTriggers(
				"fieldParent" in doc ? doc : asWalkableDoc(doc),
				module.uuid,
			).length > 0;
		if (!advanced) return others;
		if (isOwnerOnlyCaseSearchConfig(source.caseSearchConfig)) return [];
		const search = effectiveCaseSearchConfig(source);
		return search &&
			!search.formsReadSearch &&
			(search.projectSearch || search.resultRecordTypes !== "primary-only")
			? others
			: [];
	};
	const add = (id: SelectionId, primary: string, menu?: Uuid) => {
		const set = types.get(id) ?? new Set<string>();
		set.add(primary);
		if (menu !== undefined)
			for (const other of otherTypes(menu)) set.add(other);
		types.set(id, set);
	};
	const routes =
		entryUuid === undefined
			? [formUuid, ...sharedEntries(doc, formUuid)]
			: [entryUuid];
	for (const route of routes) {
		const choices =
			route === formUuid ? selections : orderCaseSelections(doc, route);
		for (const row of choices)
			add(
				idOf(row.uuid),
				row.caseType,
				row.source.kind === "choose" ? row.source.module : undefined,
			);
		if (route === formUuid && session === undefined && moduleType !== undefined)
			add("session", moduleType, module?.uuid);
	}
	return { targets, types };
}

/** All opening choices for a directly addressed case, before any change
 * executes. Only a choice with several possible types needs an override. */
export function caseEntryTypes(
	doc: PersistableDoc,
	formUuid: Uuid,
): ReadonlyMap<Uuid, ReadonlySet<string>> {
	const menu = firstModuleListingForm(doc.formOrder, formUuid);
	const { targets, types } = openingChoices(
		doc,
		formUuid,
		menu === undefined ? undefined : doc.modules[menu]?.caseType,
		orderedCaseOperations(doc.forms[formUuid]),
	);
	const result = new Map<Uuid, ReadonlySet<string>>();
	for (const [uuid, target] of targets) {
		const choices = types.get(target);
		if (choices && choices.size > 1) result.set(uuid, choices);
	}
	return result;
}

type Order = Pick<
	ReturnType<typeof analyzeCaseOperationTargetOrder>,
	"directTargetTypes" | "typeChangesMet" | "guards"
>;

type DirectLinkEffect = {
	readonly incoming: ReadonlySet<string>;
	readonly implicitType?: string;
};

/** A direct link can still run after a conditional change was skipped.
 * Keep the types that can actually reach the change separate from the
 * types that determined the shape of its generated update. */
export function directLinkEffects(
	doc: PersistableDoc,
	formUuid: Uuid,
	moduleType: string | undefined,
	order: Order,
	entryUuid = formUuid,
): ReadonlyMap<Uuid, DirectLinkEffect> {
	const effects = new Map<Uuid, DirectLinkEffect>();
	const operations = orderedCaseOperations(doc.forms[formUuid]);
	if (linkTypesDependOnLayout(operations))
		linkedCaseTypes(doc, formUuid, operations, moduleType, order, {
			effects,
			entryUuid,
		});
	return effects;
}

/** The type at a link depends on which earlier changes have to run for
 * the link to run. Follow each ID once per distinct set of prerequisites
 * on its links. The first link's UUID identifies that set in the walk. */
function linkedCaseTypes(
	doc: PersistableDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
	moduleType: string | undefined,
	order: Order,
	submission?: {
		effects: Map<Uuid, DirectLinkEffect>;
		entryUuid: Uuid;
	},
): ReadonlyMap<Uuid, CaseTypeFlow> {
	const observed = new Map<Uuid, CaseTypeFlow>();
	const layout = caseEffectLayout(doc, formUuid, operations, undefined, true);
	if (!layout) return observed;
	const sessionGuardBlocks = unplacedSessionGuardBlocks(
		doc,
		formUuid,
		operations,
	);
	const own =
		doc.forms[formUuid].type === "registration"
			? operations.find((op) => op.action === "own")?.uuid
			: undefined;
	type Id = Uuid | SelectionId;
	const producers = new Map<Id, CaseOperation>();
	const conditional = new Map<Uuid, Expression>();
	for (const op of operations) {
		producers.set(op.uuid, op);
		if (op.condition && op.condition.kind !== "match-all")
			conditional.set(op.uuid, op.condition);
	}
	// Selected cases and authored IDs can recur in other rows. Only a
	// generated ID is confined to the row in which it was allocated.
	const freshRow = (operation: CaseOperation | undefined) => {
		if (!operation?.forEach || operation.target?.kind !== "op") return;
		const create = producers.get(operation.target.opUuid);
		if (generatedCreate(create)) return create?.forEach?.repeat;
	};
	// Only generated blocks can inherit a wrapper. Both kinds of block
	// can sit inside groups. Test a group's skipped path at its exit,
	// never between siblings that ran together in that group.
	const wrappers = new Map<Uuid, ReadonlySet<string>>();
	const prerequisites = new Map<Id, ReadonlySet<string>>();
	const byAnswer = caseConditionByAnswer(doc, formUuid);
	walkCaseTypeFlow(layout, new Map(), (_, operation, position, ancestors) => {
		if (!ancestors.length && !conditional.size) return;
		const required = new Set<string>();
		const row = freshRow(operation);
		if (position === "generated" && conditional.size > 0) {
			const inherited = order.guards.get(operation.uuid) ?? [];
			for (const id of [...inherited, operation.uuid]) {
				const condition = conditional.get(id);
				if (condition)
					required.add(
						byAnswer(condition, operation.forEach?.repeat, row) ?? id,
					);
			}
			if (required.size) wrappers.set(operation.uuid, new Set(required));
		}
		for (const ancestor of ancestors) {
			const key = byAnswer(ancestor.condition, ancestor.fieldUuid, row);
			if (key !== undefined) required.add(key);
		}
		if (required.size) prerequisites.set(operation.uuid, required);
	});
	const requiresGroup = (id: Id, group: RelevantCaseGroup) => {
		const key = byAnswer(
			group.condition,
			group.fieldUuid,
			freshRow(producers.get(id)),
		);
		return key !== undefined && prerequisites.get(id)?.has(key) === true;
	};
	const { targets, types: opening } = openingChoices(
		doc,
		formUuid,
		moduleType,
		operations,
		submission?.entryUuid,
	);
	const effects = submission?.effects;
	const several = formSelectsSeveralCases(doc, formUuid);
	const address = (op: CaseOperation): Id | undefined => {
		const target = op.target;
		if (target?.kind === "op") return target.opUuid;
		return targets.get(op.uuid);
	};
	const consumers = new Map<Id, Map<string, Uuid>>();
	const representative = new Map<Uuid, Uuid>();
	const linkedIds = new Set(
		operations.filter((op) => op.links?.length).map(address),
	);
	for (const op of operations) {
		const target = address(op);
		if (target === undefined || !linkedIds.has(target)) continue;
		if (!effects && !op.links?.length) continue;
		const groups = consumers.get(target) ?? new Map<string, Uuid>();
		const key = JSON.stringify([...(prerequisites.get(op.uuid) ?? [])].sort());
		const first = groups.get(key) ?? op.uuid;
		groups.set(key, first);
		consumers.set(target, groups);
		representative.set(op.uuid, first);
	}
	const flow: DirectCaseTypes = new Map();
	const start = (
		current: DirectCaseTypes,
		id: Id,
		types: ReadonlySet<string>,
	) => {
		for (const first of consumers.get(id)?.values() ?? [])
			current.set(first, types);
	};
	for (const [id, initial] of opening) start(flow, id, initial);
	if (own && moduleType !== undefined) start(flow, own, new Set([moduleType]));
	walkCaseTypeFlow(
		layout,
		flow,
		(current, operation) => {
			if (operation.action === "create" && consumers.has(operation.uuid)) {
				const types = caseOperationLinkTypes(operation, operation.caseType);
				start(current, operation.uuid, types);
				observed.set(operation.uuid, types);
				return;
			}
			const id = address(operation);
			if (id === undefined) return;
			const groups = consumers.get(id);
			if (!groups) return;
			// Only a physical Save to Case block can supply an ordering
			// update or a guard. The shared row of a multiple selection uses
			// neither. Its typed index alone cannot retype the selected cases.
			const ownUpdate = operation.action === "own";
			const ownBlock =
				ownUpdate &&
				!several &&
				(operation.placement?.kind === "save-to-case" ||
					sessionGuardBlocks.has(operation.uuid) ||
					!!operation.links?.length);
			const declared = ownUpdate ? moduleType : operation.caseType;
			const ownGroup = representative.get(operation.uuid);
			// A calculation can reach the very same ID by a different path.
			// Keep those possible types even when a named target has one origin.
			const met = order.typeChangesMet.get(operation.uuid);
			const aliases =
				met &&
				new Set(
					met.changes.flatMap((uuid) => {
						const change = producers.get(uuid);
						// An untyped ID can still receive a named type in the update.
						if (change?.caseType === undefined || address(change) === id)
							return [];
						return [
							...caseOperationLinkTypes(
								change,
								change.caseType,
								sessionGuardBlocks,
							),
						].filter((type) => type !== "");
					}),
				);
			const includeAliases = (types: ReadonlySet<string>) =>
				aliases?.size ? new Set([...types, ...aliases]) : types;
			const implicitType =
				operation.action !== "create" &&
				(!ownUpdate || ownBlock) &&
				(ownUpdate ? operation.name : operation.rename) === undefined &&
				operation.owner === undefined &&
				operation.retype === undefined &&
				operation.retypeExpression === undefined &&
				!operation.writes?.length &&
				!omitsEmptyCaseUpdate(
					operation,
					producers.get(id),
					order.directTargetTypes.has(operation.uuid),
					operation.action === "close" || operation.closeAfter === true,
				)
					? declared
					: undefined;
			const entered = ownGroup && current.get(ownGroup);
			const incoming = entered && includeAliases(entered);
			if (effects && incoming) {
				const prior = effects.get(operation.uuid);
				effects.set(operation.uuid, {
					incoming: prior
						? new Set([...prior.incoming, ...incoming])
						: incoming,
					...(implicitType !== undefined && { implicitType }),
				});
			}
			// A link alone observes the type of this ID for just its own
			// condition. Only a type change needs to advance the other groups.
			const guarded =
				(!ownUpdate || ownBlock) && operationGuardKinds(operation).length > 0;
			if (
				operation.retype === undefined &&
				operation.retypeExpression === undefined &&
				!guarded &&
				implicitType === undefined
			) {
				if (incoming)
					observed.set(
						operation.uuid,
						joinCaseTypes(observed.get(operation.uuid), incoming),
					);
				return;
			}
			const required = wrappers.get(operation.uuid);
			// Every entry runs the very same XForm. A guarded own update
			// writes the parent menu's literal, including when this entry
			// supplied a different type for the selected ID.
			const fixed = guarded
				? ownBlock
					? moduleType
					: undefined
				: implicitType;
			const outcome = (before: ReadonlySet<string>) =>
				fixed !== undefined
					? new Set([fixed])
					: caseOperationLinkTypes(operation, before, sessionGuardBlocks);
			for (const first of groups.values()) {
				const before = current.get(first);
				if (!before) continue;
				const after = outcome(includeAliases(before));
				if (ownGroup === first)
					observed.set(
						operation.uuid,
						joinCaseTypes(observed.get(operation.uuid), after),
					);
				if (operation.condition?.kind === "match-none") continue;
				// A conversion can be skipped if it depends on another create
				// or condition the later link does not require.
				const maySkip =
					required &&
					[...required].some((id) => !prerequisites.get(first)?.has(id));
				current.set(first, maySkip ? joinCaseTypes(before, after) : after);
			}
		},
		requiresGroup,
	);
	return observed;
}

/** A direct link can inherit conditions that narrow the types reaching it.
 * The live catalog and the reader follow the same submission order. */
export function* caseOperationsWithLinkTypes(
	doc: PersistableDoc,
	formUuid: Uuid,
	moduleType: string | undefined,
	directTargetTypes?: ReadonlyMap<Uuid, ReadonlySet<string>>,
) {
	const form = doc.forms[formUuid];
	const operations = orderedCaseOperations(form);
	const observed = linkTypesDependOnLayout(operations)
		? linkedCaseTypes(
				doc,
				formUuid,
				operations,
				moduleType,
				analyzeCaseOperationTargetOrder(doc, formUuid, operations),
			)
		: undefined;

	for (const operation of operations) {
		const declared =
			operation.action === "own" ? moduleType : operation.caseType;
		const initial = directTargetTypes?.get(operation.uuid) ?? declared;
		if (initial === undefined) continue;
		const types =
			observed?.get(operation.uuid) ??
			caseOperationLinkTypes(operation, initial);
		const creating =
			operation.action === "create" ||
			(operation.action === "own" && form.type === "registration");
		yield { operation, declared, creating, types };
	}
}
