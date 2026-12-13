import { unplacedSessionGuardBlocks } from "./advancedEntryDatums";
import type { PersistableDoc } from "./blueprint";
import {
	type CaseTypeFlow,
	caseEffectLayout,
	type DirectCaseTypes,
	joinCaseTypes,
	walkCaseTypeFlow,
} from "./caseEffectLayout";
import {
	orderCaseSelections,
	orderSelectionIndex,
} from "./caseSelectionIdentity";
import {
	analyzeCaseOperationTargetOrder,
	targetsOpeningChoice,
} from "./caseTargetOrder";
import { caseOperationLinkTypes } from "./caseTypeFormula";
import { firstModuleListingForm } from "./formMembership";
import {
	type CaseOperation,
	omitsEmptyCaseUpdate,
	operationGuardKinds,
	orderedCaseOperations,
} from "./forms";
import type { Uuid } from "./uuid";

/** A link can address a case created here or one the worker selected.
 * Earlier changes to the same ID determine which type receives the link. */
export function linkTypesDependOnLayout(
	operations: readonly CaseOperation[],
): boolean {
	return operations.some(
		(op) =>
			op.links?.length &&
			(op.target?.kind === "op" ||
				op.target?.kind === "session" ||
				targetsOpeningChoice(op)),
	);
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
): ReadonlyMap<Uuid, DirectLinkEffect> {
	const effects = new Map<Uuid, DirectLinkEffect>();
	const operations = orderedCaseOperations(doc.forms[formUuid]);
	if (linkTypesDependOnLayout(operations))
		linkedCaseTypes(doc, formUuid, operations, moduleType, order, effects);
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
	effects?: Map<Uuid, DirectLinkEffect>,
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
	// Only generated blocks have a wrapper that can inherit another
	// operation's condition. A positioned block follows its own group.
	const conditions = new Map<Uuid, ReadonlySet<Uuid>>();
	const conditional = new Set(
		operations
			.filter((op) => op.condition && op.condition.kind !== "match-all")
			.map((op) => op.uuid),
	);
	if (conditional.size > 0) {
		walkCaseTypeFlow(layout, new Map(), (_, operation, position) => {
			if (position !== "generated") return;
			const required = new Set(
				[...(order.guards.get(operation.uuid) ?? [])].filter((id) =>
					conditional.has(id),
				),
			);
			if (conditional.has(operation.uuid)) required.add(operation.uuid);
			if (required.size) conditions.set(operation.uuid, required);
		});
	}
	type Id = Uuid | "session" | `selection:${Uuid}`;
	const selections = orderCaseSelections(doc, formUuid);
	const address = (op: CaseOperation): Id | undefined => {
		const target = op.target;
		if (target?.kind === "op") return target.opUuid;
		if (target?.kind === "session") return "session";
		if (!targetsOpeningChoice(op)) return;
		const index = orderSelectionIndex(doc, formUuid, target);
		if (index !== undefined) return `selection:${selections[index].uuid}`;
	};
	const consumers = new Map<Id, Map<string, Uuid>>();
	const representative = new Map<Uuid, Uuid>();
	const producers = new Map<Id, CaseOperation>();
	const linkedIds = new Set(
		operations.filter((op) => op.links?.length).map(address),
	);
	const opening = new Map<Id, ReadonlySet<string>>();
	for (const op of operations) {
		producers.set(op.uuid, op);
		const target = address(op);
		if (target === undefined || !linkedIds.has(target) || op.action === "own")
			continue;
		if (op.target.kind !== "op" && !opening.has(target)) {
			const selection = selections.find(
				(row) => `selection:${row.uuid}` === target,
			);
			const menu =
				target === "session"
					? firstModuleListingForm(doc.formOrder, formUuid)
					: selection?.source.kind === "choose"
						? selection.source.module
						: undefined;
			const primary = target === "session" ? moduleType : selection?.caseType;
			const also =
				menu === undefined
					? undefined
					: doc.modules[menu]?.caseListConfig?.additionalCaseTypes;
			opening.set(target, new Set([primary ?? op.caseType, ...(also ?? [])]));
		}
		if (!effects && !op.links?.length) continue;
		const groups = consumers.get(target) ?? new Map<string, Uuid>();
		const key = [...(conditions.get(op.uuid) ?? [])].sort().join(",");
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
	walkCaseTypeFlow(layout, flow, (current, operation) => {
		if (operation.action === "create" && consumers.has(operation.uuid)) {
			const types = caseOperationLinkTypes(operation, operation.caseType);
			start(current, operation.uuid, types);
			observed.set(operation.uuid, types);
			return;
		}
		const id = address(operation);
		if (id === undefined || operation.action === "own") return;
		const groups = consumers.get(id);
		if (!groups) return;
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
					if (change?.caseType === undefined) return [];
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
			operation.rename === undefined &&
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
				? operation.caseType
				: undefined;
		const entered = ownGroup && current.get(ownGroup);
		const incoming = entered && includeAliases(entered);
		if (effects && incoming) {
			const prior = effects.get(operation.uuid);
			effects.set(operation.uuid, {
				incoming: prior ? new Set([...prior.incoming, ...incoming]) : incoming,
				...(implicitType !== undefined && { implicitType }),
			});
		}
		// A link alone observes the type of this ID for just its own
		// condition. Only a type change needs to advance the other groups.
		if (
			operation.retype === undefined &&
			operation.retypeExpression === undefined &&
			operationGuardKinds(operation).length === 0 &&
			implicitType === undefined
		) {
			if (incoming)
				observed.set(
					operation.uuid,
					joinCaseTypes(observed.get(operation.uuid), incoming),
				);
			return;
		}
		const required = conditions.get(operation.uuid);
		const outcome = (before: ReadonlySet<string>) =>
			implicitType !== undefined && operationGuardKinds(operation).length === 0
				? new Set([implicitType])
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
				required && [...required].some((id) => !conditions.get(first)?.has(id));
			current.set(first, maySkip ? joinCaseTypes(before, after) : after);
		}
	});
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
