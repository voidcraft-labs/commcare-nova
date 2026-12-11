// lib/commcare/reader/caseManagement/operationOrder.ts
//
// The order and the ids a reading gives a form's case operations, applied to
// any document: the reader's canonical choice for what CommCare HQ's form
// actions carry of neither. HQ's form actions list a form's changes in their
// own order (`subcases`; `load_update_cases` then `open_cases`) and name no
// operation, so every document that differs from another only there prints
// one source.

import {
	type CaseEffectOrderDifference,
	caseEffectOrderDifferences,
	caseOperationMultiplicityScopes,
	formHoldsCaseEffectLayout,
} from "@/lib/doc/caseOperationOrder";
import {
	type BlueprintDoc,
	type CaseOperation,
	isCaseOperationIdentifier,
	operationCaseType,
	ownCaseOperationId,
	type Uuid,
} from "@/lib/domain";
import { moduleUuidOfForm } from "@/lib/domain/postSubmit";
import {
	appendedRootCaseOperations,
	planFormCaseWire,
} from "../../casePlacementPlan";
import {
	appPlacements,
	basicWorkerWriteOrder,
	planBasicSubcases,
	planPlacements,
} from "../../placement";
import { chargeWork, rethrowWorkStop } from "../../workMeter";
import { generatedBaseName } from "../../xform/generatedNodes";
import { withCandidate } from "../candidate";
import { defineClaims, refuse, take } from "../claims";

const OWNER_NODE_PREFIX = generatedBaseName("owner", "");

export const ORDER_CLAIMS = defineClaims("caseManagement.operationOrder", {
	/** A form two of whose case blocks a device and CommCare HQ's server
	 *  apply to one case in opposite orders, neither a create, so the case
	 *  may keep one value on the device until sync and another at HQ
	 *  (`readingOrderDifferences`, `afterSyncUnwalked`;
	 *  `index.ts::settleCaseChanges`). */
	afterSync: refuse(
		"questions/a-savetocase-change-a-device-and-hq-s-server-apply-in-opposite-orders",
		"mug:SaveToCase",
	),
	/** A Save to Case block among the form's questions that sets something
	 *  of a case a Case Management action of the form may set too
	 *  (`positionedChangesBesideCaseManagement`). */
	mixedPosition: take(
		"questions/a-positioned-case-change-coupled-to-an-hq-case-action",
		"mug:SaveToCase",
	),
	/** A Save to Case change of a case it names directly (the selected case,
	 *  a case a create of the form makes, a case an opening step chooses)
	 *  that an earlier create or type change of the form, of a case Nova
	 *  cannot prove is another one, may give another type, and a block of
	 *  that earlier change: held with every type the case may hold there
	 *  (`lib/doc/caseOperationOrder.ts::analyzeCaseOperationTargetOrder`,
	 *  `typeChangesMet`; `index.ts::settleCaseChanges`). */
	typeChangeMet: take(
		"questions/a-savetocase-change-of-a-case-an-earlier-change-of-the-form-may-give-another-type",
		"mug:SaveToCase",
	),
	/** A change the gate holds by every type its case may hold where those
	 *  types do not declare alike a property it writes, in a shape no walk
	 *  shows (`validator/rules/caseOperations.ts::
	 *  changesHeldAcrossUnlikeDeclarations`; `index.ts::settleCaseChanges`). */
	unlikeDeclarations: refuse(
		"questions/a-change-of-a-case-that-may-hold-several-types-writing-a-property-they-declare-unlike",
		"mug:SaveToCase",
	),
	/** A form whose changes the gate's target-type rule refuses in the order
	 *  the reading holds: a block gives a case another type where a later
	 *  change may read it as the earlier one (`index.ts::settleCaseChanges`). */
	typeChange: refuse(
		"questions/a-savetocase-change-of-a-case-s-type-another-change-of-the-form-may-read-as-its-earlier-type",
		"mug:SaveToCase",
	),
});

/** HQ's wrapper is named by the field. Recover the operation's Nova id for
 * the already matched operation of the same form. */
export function knownPositionedCaseOperationIdsOf(
	doc: BlueprintDoc,
): ReadonlyMap<Uuid, ReadonlyMap<Uuid, string>> {
	const positioned = new Set(
		Object.values(doc.fields).flatMap((field) =>
			field.kind === "case_change" ? [field.operationUuid] : [],
		),
	);
	const ids = new Map<Uuid, ReadonlyMap<Uuid, string>>();
	for (const form of Object.values(doc.forms)) {
		const operations = new Map<Uuid, string>();
		for (const operation of form.caseOperations ?? [])
			if (positioned.has(operation.uuid))
				operations.set(operation.uuid, operation.id);
		if (operations.size) ids.set(form.uuid, operations);
	}
	return ids;
}

/**
 * Keep the source order within a physical scope. HQ's managed action lists
 * can interleave scopes, so put those definitions in traversal order without
 * moving a create ahead of other blocks in its scope. HQ itself applies its
 * create-first rule only after the worker submits the blocks.
 */
export function inWireScopeOrder<T extends CaseOperation>(
	operations: readonly T[],
	scopeRank: ReadonlyMap<Uuid | undefined, number>,
): readonly T[] {
	let furthest = -1;
	let crossesScope = false;
	for (const one of operations) {
		if (one.action === "own") continue;
		const rank = scopeRank.get(one.forEach?.repeat);
		if (rank === undefined) continue;
		if (rank < furthest) crossesScope = true;
		else furthest = rank;
	}
	if (!crossesScope) return operations;
	let carried = 0;
	const ranked = operations
		.filter((one) => one.action !== "own")
		.map((one, index) => {
			const at = scopeRank.get(one.forEach?.repeat);
			if (at !== undefined) carried = at;
			return { one, index, rank: carried };
		})
		.sort((a, b) => a.rank - b.rank || a.index - b.index);
	const out = [
		...operations.filter((one) => one.action === "own"),
		...ranked.map(({ one }) => one),
	];
	return sameOrder(out, operations) ? operations : out;
}

function sameOrder(
	a: readonly CaseOperation[],
	b: readonly CaseOperation[],
): boolean {
	return a.length === b.length && a.every((one, i) => one === b[i]);
}

/** The Basic worker action always follows the authored writes it overlaps. */
export function orderBasicWorkerWrites<T extends { readonly uuid: Uuid }>(
	operations: readonly T[],
	order: { readonly managed: Uuid; readonly authored: readonly Uuid[] },
): readonly T[] {
	const managedAt = operations.findIndex(({ uuid }) => uuid === order.managed);
	const lastAuthored = operations.findLastIndex(({ uuid }) =>
		order.authored.includes(uuid),
	);
	if (managedAt < 0 || managedAt >= lastAuthored) return operations;
	const revised = [...operations];
	const [managed] = revised.splice(managedAt, 1);
	revised.splice(lastAuthored, 0, managed);
	return revised;
}

/** One form's operations in the reading's order, with the ids it renames. */
interface FormAsRead {
	readonly order: readonly Uuid[];
	readonly ids: ReadonlyMap<Uuid, string>;
}

/**
 * `doc` with every form's case operations in the order a reading writes them,
 * and each operation an advanced action keeps named as the reading names it:
 *
 * - the own arm first, wherever it is kept;
 * - then the operations Case Management keeps: in a basic form each child
 *   case in `subcases` order with the close that shares its place, then the
 *   worker's record; in an advanced form the changes of each load in
 *   `load_update_cases` order (its update, then its close), the creates in
 *   `open_cases` order each with the close that shares its place, then the
 *   worker's record;
 * - then every other operation, Save to Case's, in the order it holds;
 * - and the whole in the order the gate admits where that one is not
 *   (`inWireScopeOrder`).
 *
 * An advanced operation's id is named in the order the reading meets the
 * actions (each load in list order, then each open action): the name its
 * owner node carries where that is free, else its case type's id
 * (`ownCaseOperationId`), free among the ids the form's Save to Case blocks
 * carry and those named before it. `doc` itself where every form already
 * holds that.
 */
export function caseManagementOperationsAsRead(
	doc: BlueprintDoc,
): BlueprintDoc {
	const changes = new Map<Uuid, FormAsRead>();
	for (const [formUuid, { placements }] of appPlacements(doc)) {
		const operations = doc.forms[formUuid]?.caseOperations ?? [];
		if (operations.length === 0) continue;
		const byUuid = new Map(operations.map((one) => [one.uuid, one]));
		const tagOf = (one: CaseOperation): string | undefined => {
			const placement = placements.get(one.uuid)?.placement;
			return placement?.kind === "advanced" ? placement.tag : undefined;
		};
		const kept = (one: CaseOperation): boolean => {
			const kind = placements.get(one.uuid)?.placement.kind;
			return kind === "basic" || kind === "advanced";
		};
		let plan: ReturnType<typeof planFormCaseWire> | undefined;
		try {
			plan = planFormCaseWire(doc, formUuid);
		} catch (error) {
			rethrowWorkStop(error);
			plan = undefined;
		}
		if (plan === undefined) continue;

		const own = operations.find((one) => one.action === "own");
		const managed: CaseOperation[] = [];
		const ids = new Map<Uuid, string>();
		// A child a field writes in a several-case form, kept beside HQ's
		// subcase: its block follows every other block of its row's group.
		const keptChildren: CaseOperation[] = [];
		if (plan.kind === "basic") {
			for (const subcase of planBasicSubcases(doc, formUuid)) {
				if (subcase.inSource) {
					const child = byUuid.get(subcase.operationUuid);
					if (child !== undefined && child !== own) keptChildren.push(child);
					continue;
				}
				const create = byUuid.get(subcase.operationUuid);
				if (create === undefined || !kept(create)) continue;
				managed.push(create);
				for (const close of operations)
					if (
						close.action === "close" &&
						placements.get(close.uuid)?.sharesWith === create.uuid
					)
						managed.push(close);
			}
			const worker = operations.find((one) => {
				const placement = placements.get(one.uuid)?.placement;
				return placement?.kind === "basic" && placement.slot === "usercase";
			});
			if (
				worker !== undefined &&
				!basicWorkerWriteOrder(doc, formUuid)?.authored.length
			)
				managed.push(worker);
		} else {
			const ofTag = (tag: string, action: CaseOperation["action"]) =>
				operations.find(
					(one) => one.action === action && tagOf(one) === tag && one !== own,
				);
			const moduleUuid = moduleUuidOfForm(doc, formUuid);
			const menuType =
				moduleUuid === undefined
					? undefined
					: doc.modules[moduleUuid]?.caseType;
			// The ids the blocks carry win; the reading names the rest in turn.
			const taken = new Set(
				operations.filter((one) => !kept(one)).map((one) => one.id),
			);
			const name = (
				one: CaseOperation | undefined,
				caseType: string | undefined,
				named?: string,
			) => {
				if (one === undefined || caseType === undefined || caseType === "")
					return;
				const id =
					named !== undefined && !taken.has(named)
						? named
						: ownCaseOperationId(caseType, taken);
				taken.add(id);
				ids.set(one.uuid, id);
			};
			const typeOf = (one: CaseOperation | undefined) =>
				one === undefined ? undefined : operationCaseType(doc, formUuid, one);
			let worker: CaseOperation | undefined;
			for (const load of plan.loads) {
				if (load.own) {
					if (own !== undefined && tagOf(own) === load.tag) name(own, menuType);
					continue;
				}
				if (load.worker) {
					worker = ofTag(load.tag, "update");
					name(worker, "commcare-user");
					continue;
				}
				for (const action of ["update", "close"] as const) {
					const one = ofTag(load.tag, action);
					if (one === undefined) continue;
					managed.push(one);
					name(one, typeOf(one));
				}
			}
			for (const open of plan.actions.open_cases) {
				const tag = open.case_tag;
				const opened =
					own !== undefined && tagOf(own) === tag ? own : ofTag(tag, "create");
				if (opened !== undefined) {
					if (opened !== own) managed.push(opened);
					const node = plan.generated.find(
						(one) => one.operationUuid === opened.uuid,
					)?.name;
					const carried = node?.startsWith(OWNER_NODE_PREFIX)
						? node.slice(OWNER_NODE_PREFIX.length)
						: undefined;
					name(
						opened,
						opened === own ? menuType : typeOf(opened),
						carried !== undefined && isCaseOperationIdentifier(carried)
							? carried
							: undefined,
					);
				}
				const close = ofTag(tag, "close");
				if (close !== undefined) {
					managed.push(close);
					name(close, typeOf(close));
				}
			}
			if (worker !== undefined) managed.push(worker);
		}

		const placed = new Set<Uuid>([
			...(own === undefined ? [] : [own.uuid]),
			...managed.map((one) => one.uuid),
			...keptChildren.map((one) => one.uuid),
		]);
		const rest = operations.filter((one) => !placed.has(one.uuid));
		for (const child of keptChildren) {
			// After the last block of its scope; a scope with none of its own
			// stands where the form's root blocks end, or last.
			const scope = child.forEach?.repeat;
			const last = rest.findLastIndex((one) => one.forEach?.repeat === scope);
			const firstRepeated = rest.findIndex((one) => one.forEach !== undefined);
			const at =
				last >= 0
					? last + 1
					: scope === undefined && firstRepeated >= 0
						? firstRepeated
						: rest.length;
			rest.splice(at, 0, child);
		}
		const scopeRank = new Map(
			caseOperationMultiplicityScopes(doc, formUuid).map((scope, index) => [
				scope,
				index,
			]),
		);
		const sourceOrder = [
			...(own === undefined ? [] : [own]),
			...managed,
			...rest,
		];
		const retainedOrder = formHoldsCaseEffectLayout(doc, formUuid);
		const ordered = retainedOrder
			? sourceOrder
			: inWireScopeOrder(sourceOrder, scopeRank);
		const workerOrder =
			!retainedOrder && plan.kind === "basic"
				? basicWorkerWriteOrder(doc, formUuid)
				: undefined;
		const order = (
			workerOrder === undefined
				? ordered
				: orderBasicWorkerWrites(ordered, workerOrder)
		).map((one) => one.uuid);
		const reordered = order.some((uuid, i) => operations[i]?.uuid !== uuid);
		const renamed = [...ids].some(([uuid, id]) => byUuid.get(uuid)?.id !== id);
		if (reordered || renamed) changes.set(formUuid, { order, ids });
	}
	if (changes.size === 0) return doc;
	return withCandidate(doc, (draft) => {
		for (const [formUuid, { order, ids }] of changes) {
			const form = draft.forms[formUuid];
			if (form?.caseOperations === undefined) continue;
			const byUuid = new Map(form.caseOperations.map((one) => [one.uuid, one]));
			const operations = order.flatMap((uuid) => {
				const one = byUuid.get(uuid);
				return one === undefined ? [] : [one];
			});
			for (const one of operations) {
				const id = ids.get(one.uuid);
				if (id !== undefined) one.id = id;
			}
			form.caseOperations = operations as typeof form.caseOperations;
		}
	});
}

/**
 * Where a device's order and CommCare HQ's server order of `formUuid`'s case
 * blocks, as the reading writes them, can leave a case different
 * (`caseEffectOrderDifferences`). HQ's build appends the root Case
 * Management blocks after the authored content and puts a repeat's child
 * case at the start of its row (`app_manager/xform.py::
 * XForm._create_casexml`); a device applies the blocks in that order, and
 * HQ's server applies a case's blocks by their first action, a create
 * first. A form whose placements cannot be planned has no differences here:
 * the gate's own finding names it.
 */
export function readingOrderDifferences(
	doc: BlueprintDoc,
	formUuid: Uuid,
): readonly CaseEffectOrderDifference[] {
	const operations = doc.forms[formUuid]?.caseOperations ?? [];
	if (operations.length < 2) return [];
	let appendedRoot: readonly Uuid[] | undefined;
	let placements: ReturnType<typeof planPlacements>["placements"];
	try {
		placements = planPlacements(doc, formUuid).placements;
		appendedRoot = appendedRootCaseOperations(
			doc,
			formUuid,
			operations,
			planFormCaseWire(doc, formUuid),
			placements,
		);
	} catch (error) {
		rethrowWorkStop(error);
		return [];
	}
	return caseEffectOrderDifferences(
		doc,
		formUuid,
		operations,
		appendedRoot,
		new Map(
			operations.flatMap(({ uuid }) => {
				const placement = placements.get(uuid)?.placement;
				return placement === undefined ? [] : [[uuid, placement] as const];
			}),
		),
	);
}

/**
 * Whether `difference` is a pair a device and HQ's server apply in opposite
 * orders where the block HQ applies first is no create: a block that only
 * links a case ahead of a later block of that case that sets the same link.
 * A change ahead of a create whose case id may name an existing case is the
 * walked shape: the device keeps the later create's result until sync and
 * HQ's server the earlier change's after it, on an installed Android app and
 * in Web Apps (`proof/editors/test_remaining_save_to_case.py::
 * test_guarded_retype_after_an_earlier_change`, `existing-keyed-order-*`,
 * `existing-keyed-values-on-installed-android`) and in CommCare Core's
 * runtime (`test_case_name_written_before_a_repeat_create_depends_on_native_order`).
 */
export function afterSyncUnwalked(
	doc: BlueprintDoc,
	formUuid: Uuid,
	difference: CaseEffectOrderDifference,
): boolean {
	if (difference.kind !== "after-sync") return false;
	const form = doc.forms[formUuid];
	const later = form?.caseOperations?.find(
		({ uuid }) => uuid === difference.later,
	);
	return !(
		later?.action === "create" ||
		(later?.action === "own" && form?.type === "registration")
	);
}

/**
 * The Save to Case blocks among `formUuid`'s questions whose effect on a case
 * depends on their order beside a change Case Management makes of the same
 * case: both set one of its properties, its name, owner, type or a link
 * (`readingOrderDifferences`), in an order a device and HQ's server both keep
 * (`same-order`), or ahead of a create HQ applies first, the walked
 * `after-sync` shape. Any other pair the two apply in opposite orders is the
 * form's `ORDER_CLAIMS.afterSync` (`afterSyncUnwalked`).
 */
export function positionedChangesBesideCaseManagement(
	doc: BlueprintDoc,
	formUuid: Uuid,
	differences: readonly CaseEffectOrderDifference[],
): ReadonlySet<Uuid> {
	const operations = doc.forms[formUuid]?.caseOperations ?? [];
	if (operations.length === 0) return new Set();
	// The form's own Save to Case questions: a question places only a change
	// of its own form, so the walk is the form's, never the whole app's.
	const positioned = new Set<Uuid>();
	const parents: Uuid[] = [formUuid];
	for (let parent = parents.pop(); parent; parent = parents.pop()) {
		const children = doc.fieldOrder[parent] ?? [];
		chargeWork("visit", children.length);
		for (const uuid of children) {
			const field = doc.fields[uuid];
			if (field?.kind === "case_change") positioned.add(field.operationUuid);
			if (doc.fieldOrder[uuid] !== undefined) parents.push(uuid);
		}
	}
	if (!operations.some((one) => positioned.has(one.uuid))) return new Set();
	let placements: ReturnType<typeof planPlacements>["placements"];
	try {
		placements = planPlacements(doc, formUuid).placements;
	} catch (error) {
		rethrowWorkStop(error);
		return new Set();
	}
	const managed = (uuid: Uuid) => {
		const kind = placements.get(uuid)?.placement.kind;
		return kind === "basic" || kind === "advanced";
	};
	const coupled = new Set<Uuid>();
	for (const difference of differences) {
		if (
			difference.kind === "device-refuses" ||
			afterSyncUnwalked(doc, formUuid, difference)
		)
			continue;
		for (const [one, other] of [
			[difference.earlier, difference.later],
			[difference.later, difference.earlier],
		])
			if (positioned.has(one) && managed(other)) coupled.add(one);
	}
	return coupled;
}
