import {
	advancedKindTriggers,
	advancedLoadTags,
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
import { entrySelections } from "./entryDatumSupplies";
import type { Expression } from "./expression/types";
import { formContentUuid } from "./formEntryCases";
import { firstModuleListingForm } from "./formMembership";
import {
	type CaseOperation,
	type Form,
	formLinkEntries,
	isSelectedEntryCaseTarget,
	omitsEmptyCaseUpdate,
	operationGuardKinds,
	orderedCaseOperations,
} from "./forms";
import {
	menuWithInheritedCaseSettings,
	routeContainsForm,
} from "./listedForms";
import { asWalkableDoc } from "./mediaRefs";
import {
	effectiveCaseSearchConfig,
	isOwnerOnlyCaseSearchConfig,
	moduleShowsFormsInMenuAbove,
} from "./modules";
import { declaresAndroid } from "./platforms";
import { searchConditionOf } from "./searchConditions";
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

/** Manual assignments have their own held-case type test. A menu command
 * alone does not supply that menu's form with a selected case. */
function automaticDestinations(form: Form) {
	return formLinkEntries(form).flatMap(({ link }) =>
		link.datums ||
		link.target.type === "module" ||
		("condition" in link && link.condition?.kind === "match-none")
			? []
			: [link.target],
	);
}

export function hasAutomaticCarry(form: Form): boolean {
	return (
		(form.formLinks !== undefined || form.otherwise?.kind === "link") &&
		automaticDestinations(form).length > 0
	);
}

interface Routes {
	shared: Map<Uuid, Uuid[]>;
	incoming: Map<Uuid, Uuid[]>;
}
const routesByForms = new WeakMap<PersistableDoc["forms"], Routes>();

/** Group both kinds of entry once. The reader can ask before the reference
 * index exists, and an in-progress edit can still have its previous index. */
function entryRoutes(doc: PersistableDoc): Routes {
	const cached = routesByForms.get(doc.forms);
	if (cached) return cached;
	const routes: Routes = { shared: new Map(), incoming: new Map() };
	function add(groups: Map<Uuid, Uuid[]>, key: Uuid, entry: Uuid) {
		const group = groups.get(key);
		if (group) group.push(entry);
		else groups.set(key, [entry]);
	}
	for (const entry of Object.values(doc.forms)) {
		if (entry.shadowOf) add(routes.shared, entry.shadowOf.form, entry.uuid);
		if (!entry.formLinks && entry.otherwise?.kind !== "link") continue;
		for (const target of automaticDestinations(entry))
			add(
				routes.incoming,
				target.type === "form" ? target.formUuid : entry.uuid,
				entry.uuid,
			);
	}
	if (isDeeplySettled(doc.forms)) routesByForms.set(doc.forms, routes);
	return routes;
}

/** Basic browse includes the other types on both platforms. An Advanced
 * manual datum lists just its own type. After standalone Search Android
 * keeps the result. Formplayer replays it against that narrower list. */
function additionalTypes(doc: BlueprintDoc | PersistableDoc, entry: Uuid) {
	let advanced: boolean | undefined;
	return (menu: Uuid) => {
		const source = menuWithInheritedCaseSettings(doc, menu);
		const others = source?.caseListConfig?.additionalCaseTypes;
		if (!source || !others?.length) return [];
		if (advanced === undefined) {
			const owner = firstModuleListingForm(doc.formOrder, entry);
			const module = owner === undefined ? undefined : doc.modules[owner];
			advanced =
				module !== undefined &&
				advancedKindTriggers(
					"fieldParent" in doc ? doc : asWalkableDoc(doc),
					module.uuid,
				).length > 0;
		}
		if (!advanced) return others;
		if (
			!declaresAndroid(doc) ||
			moduleShowsFormsInMenuAbove(source) ||
			isOwnerOnlyCaseSearchConfig(source.caseSearchConfig)
		)
			return [];
		const search = effectiveCaseSearchConfig(source);
		return search &&
			!search.formsReadSearch &&
			search.resultRecordTypes !== "primary-only" &&
			search.searchButtonDisplayCondition?.kind !== "match-none" &&
			searchConditionOf(source.caseListConfig)?.kind !== "match-none"
			? others
			: [];
	};
}

type SelectionId = "session" | `selection:${Uuid}`;

/** Resolve references in the form that printed them. A second entry can
 * reorder or replace a choice, including its menu, without changing its ID.
 * The selected case and a direct read of that same choice are one address. */
function selectionTargets(
	doc: PersistableDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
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
	return { targets, idOf, selections, session };
}

/** A type name cannot contain NUL. Following this marker through the same
 * submission walk as a saved link tells us whether the incoming type can
 * survive to the next form, independently of which form supplied it. */
const incomingType = "\0";

function frameChoices(doc: BlueprintDoc | PersistableDoc, entry: Uuid) {
	const owner = firstModuleListingForm(doc.formOrder, entry);
	const menu = owner === undefined ? undefined : doc.modules[owner];
	if (!menu) return [];
	// Root alignment caches by object identity. A mutable document can be
	// read twice across an edit, so give each reading a fresh container.
	const source =
		"fieldParent" in doc
			? isDeeplySettled(doc)
				? doc
				: { ...doc }
			: asWalkableDoc(doc);
	const keys = entrySelections(
		source,
		{
			kind: "form",
			module: menu.uuid,
			form: entry,
		},
		(form, owner) =>
			advancedKindTriggers(source, owner).length > 0
				? advancedLoadTags(source, form)
				: undefined,
	);
	let index = 0;
	return orderCaseSelections(doc, entry).flatMap((choice) => {
		// A calculated load has a declared type in the form but supplies
		// no type to the link matcher, on either side of a link.
		if (choice.source.kind !== "choose") return [];
		const key = keys[index++]?.key;
		if (key === undefined) return [];
		return [
			{
				uuid: choice.uuid,
				caseType: choice.caseType,
				key,
				list: choice.source.module,
			},
		];
	});
}

/** The source's contribution to automatic form links, without walking
 * inbound links. Comparing just this evidence lets a change to a list,
 * destination or submitted type invalidate a downstream link's readers. */
export function automaticCarryInputs(doc: PersistableDoc, entry: Uuid) {
	const form = doc.forms[entry];
	if (!form || !declaresAndroid(doc)) return;
	const targets = automaticDestinations(form).flatMap((link) =>
		link.type === "this-form"
			? [entry]
			: routeContainsForm(doc, link.moduleUuid, link.formUuid)
				? [link.formUuid]
				: [],
	);
	if (!targets.length) return;
	const content = formContentUuid(doc, entry);
	const parent = doc.forms[content];
	if (!parent || parent.shadowOf) return;
	const choices = frameChoices(doc, entry);
	if (!choices.length) return;
	const operations = orderedCaseOperations(parent);
	const { targets: addressed, idOf } = selectionTargets(
		doc,
		content,
		operations,
	);
	const final = new Map<SelectionId, ReadonlySet<string>>();
	for (const choice of choices)
		final.set(idOf(choice.uuid), new Set([incomingType]));
	if (addressed.size) {
		const owner = firstModuleListingForm(doc.formOrder, content);
		linkedCaseTypes(
			doc,
			content,
			operations,
			owner === undefined ? undefined : doc.modules[owner]?.caseType,
			analyzeCaseOperationTargetOrder(doc, content, operations),
			{ final, targets: addressed },
		);
	}
	const additional = additionalTypes(doc, entry);
	return {
		targets,
		choices: choices.map((choice) => {
			const after = final.get(idOf(choice.uuid));
			const keepsType = after?.has(incomingType) === true;
			const types = new Set(after);
			types.delete(incomingType);
			if (keepsType) {
				types.add(choice.caseType);
				for (const type of additional(choice.list)) types.add(type);
			}
			return { ...choice, entry, keepsType, types: [...types] };
		}),
	};
}

type Carry = NonNullable<ReturnType<typeof automaticCarryInputs>>;
type CarriedChoice = Carry["choices"][number];
type Carried = Map<Uuid, Set<string>>;
const carriedByDoc = new WeakMap<PersistableDoc, Map<Uuid, Carried>>();

/** HQ matches the first remaining source of the declared type and consumes
 * the destination's key, which can differ from the source's. Android keeps
 * that ID on the new frame. Walk backwards through only those choices whose
 * type survives submission. A cycle can supply each choice at most once. */
function carriedTypes(doc: PersistableDoc, entry: Uuid, routes: Routes) {
	const cached = carriedByDoc.get(doc)?.get(entry);
	if (cached) return cached;
	const sources = new Map<Uuid, Carry>();
	const incoming = new Map<Uuid, Map<Uuid, Set<CarriedChoice>>>();
	function supplies(target: Uuid) {
		const known = incoming.get(target);
		if (known) return known;
		const choices = frameChoices(doc, target);
		const matched = new Map<Uuid, Set<CarriedChoice>>();
		incoming.set(target, matched);
		for (const source of routes.incoming.get(target) ?? []) {
			const carry = sources.get(source) ?? automaticCarryInputs(doc, source);
			if (!carry?.targets.includes(target)) continue;
			sources.set(source, carry);
			let unused = carry.choices;
			for (const choice of choices) {
				const match = unused.find(
					(other) => other.caseType === choice.caseType,
				);
				if (!match) continue;
				unused = unused.filter((other) => other.key !== choice.key);
				const rows = matched.get(choice.uuid) ?? new Set<CarriedChoice>();
				rows.add(match);
				matched.set(choice.uuid, rows);
			}
		}
		return matched;
	}
	const result: Carried = new Map();
	for (const [uuid, rows] of supplies(entry)) {
		const types = new Set<string>();
		const pending = new Set(rows);
		for (const row of pending) {
			for (const type of row.types) types.add(type);
			if (row.keepsType && routes.incoming.has(row.entry))
				for (const prior of supplies(row.entry).get(row.uuid) ?? [])
					pending.add(prior);
		}
		result.set(uuid, types);
	}
	if (isDeeplySettled(doc)) {
		const cache = carriedByDoc.get(doc) ?? new Map();
		cache.set(entry, result);
		carriedByDoc.set(doc, cache);
	}
	return result;
}

function openingChoices(
	doc: PersistableDoc,
	formUuid: Uuid,
	moduleType: string | undefined,
	operations: readonly CaseOperation[],
	entryUuid?: Uuid,
) {
	const { targets, idOf, selections, session } = selectionTargets(
		doc,
		formUuid,
		operations,
	);
	const types = new Map<SelectionId, Set<string>>();
	if (!targets.size) return { targets, types };
	const links = entryRoutes(doc);
	const routes =
		entryUuid === undefined
			? [formUuid, ...(links.shared.get(formUuid) ?? [])]
			: [entryUuid];
	for (const route of routes) {
		const otherTypes = additionalTypes(doc, route);
		const choices =
			route === formUuid ? selections : orderCaseSelections(doc, route);
		const carried =
			links.incoming.has(route) && declaresAndroid(doc)
				? carriedTypes(doc, route, links)
				: undefined;
		for (const row of choices) {
			const id = idOf(row.uuid);
			const set = types.get(id) ?? new Set<string>();
			set.add(row.caseType);
			if (row.source.kind === "choose")
				for (const other of otherTypes(row.source.module)) set.add(other);
			for (const other of carried?.get(row.uuid) ?? []) set.add(other);
			types.set(id, set);
		}
		if (
			route === formUuid &&
			session === undefined &&
			moduleType !== undefined
		) {
			const owner = firstModuleListingForm(doc.formOrder, formUuid);
			const module = owner === undefined ? undefined : doc.modules[owner];
			types.set(
				"session",
				new Set([moduleType, ...(module ? otherTypes(module.uuid) : [])]),
			);
		}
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
	submission?:
		| {
				effects: Map<Uuid, DirectLinkEffect>;
				entryUuid: Uuid;
		  }
		| {
				final: Map<SelectionId, ReadonlySet<string>>;
				targets: Map<Uuid, SelectionId>;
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
	const carry = submission && "final" in submission ? submission : undefined;
	const preview =
		submission && "effects" in submission ? submission : undefined;
	const { targets, types: opening } = carry
		? { targets: carry.targets, types: carry.final }
		: openingChoices(doc, formUuid, moduleType, operations, preview?.entryUuid);
	const effects = preview?.effects;
	const several = formSelectsSeveralCases(doc, formUuid);
	const address = (op: CaseOperation): Id | undefined => {
		const target = op.target;
		if (target?.kind === "op") return target.opUuid;
		return targets.get(op.uuid);
	};
	const consumers = new Map<Id, Map<string, Id>>();
	if (carry)
		for (const id of carry.final.keys())
			consumers.set(id, new Map([["[]", id]]));
	const representative = new Map<Uuid, Id>();
	const linkedIds = new Set(
		operations.filter((op) => op.links?.length).map(address),
	);
	for (const op of operations) {
		const target = address(op);
		if (carry || target === undefined || !linkedIds.has(target)) continue;
		if (!effects && !op.links?.length) continue;
		const groups = consumers.get(target) ?? new Map<string, Id>();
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
	if (carry)
		for (const id of carry.final.keys()) {
			const after = flow.get(id);
			if (after) carry.final.set(id, after);
		}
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
