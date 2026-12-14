import type { PersistableDoc } from "./blueprint";
import type { Expression } from "./expression/types";
import { firstModuleListingForm } from "./formMembership";
import {
	CASE_LOADING_FORM_TYPES,
	type CaseOperation,
	caseOperationRunsPerSelectedCase,
	orderHeldCaseChangeSiblings,
} from "./forms";
import { caseSelectionCardinality } from "./modules";
import type { CasePlacement } from "./placements";
import { submissionLayout } from "./submissionLayout";
import type { Uuid } from "./uuid";

/** A follow-up or close form whose menu selects several cases. */
export function formSelectsSeveralCases(
	doc: PersistableDoc,
	formUuid: Uuid,
): boolean {
	const form = doc.forms[formUuid];
	const moduleUuid = firstModuleListingForm(doc.formOrder, formUuid);
	const menu = moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
	return (
		form !== undefined &&
		CASE_LOADING_FORM_TYPES.has(form.type) &&
		menu !== undefined &&
		caseSelectionCardinality(menu) === "multiple"
	);
}

export type CaseEffectLayoutNode =
	| {
			readonly kind: "generated";
			readonly operations: readonly CaseOperation[];
	  }
	| {
			readonly kind: "positioned";
			readonly fieldUuid: Uuid;
			readonly operation: CaseOperation;
	  }
	| {
			readonly kind: "repeat";
			readonly repeat: Uuid;
			readonly children: readonly CaseEffectLayoutNode[];
	  }
	| {
			readonly kind: "relevant-group";
			readonly fieldUuid: Uuid;
			/** A source condition can depend on a link whose owners are still
			 * being determined. Both branches remain possible until it binds. */
			readonly condition: Expression | undefined;
			readonly children: readonly CaseEffectLayoutNode[];
	  };

export type RelevantCaseGroup = Extract<
	CaseEffectLayoutNode,
	{ kind: "relevant-group" }
>;

/** The case blocks' order in the authored submission template. The root's
 * generated ordinary group leads; a repeat's group comes after its children.
 * A live submission expands a repeat node in concrete row order. The caller
 * supplies an appended root sequence only where the wire plan proves Case
 * Management adds it after the authored content.
 *
 * A form that holds no layout of its own has none (`undefined`: its blocks
 * run in operation order), except a form that selects several cases and
 * holds an operation that runs per selected case. Its selected-cases group
 * at the form root stands after all of the form's content, every repeat's
 * blocks included (`lib/commcare/xform/caseOps.ts::buildCaseOperations`
 * appends it to `/data`), and a device applies a submission's blocks in
 * document order (commcare-core `DataModelPullParser.java::parseBlock`), so
 * operation order would run that group before the repeats' blocks. */
export function caseEffectLayout(
	doc: PersistableDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
	appendedRoot?: readonly Uuid[],
	includeGeneratedOnly = false,
	placements?: ReadonlyMap<Uuid, CasePlacement>,
	pendingGroups?: ReadonlySet<Uuid>,
): readonly CaseEffectLayoutNode[] | undefined {
	const { children, parents } = submissionLayout(
		formUuid,
		doc.fields,
		doc.fieldOrder,
	);
	const groupPositions = doc.forms[formUuid]?.caseChangeGroups ?? [];
	const savedPlacementOf = (operation: CaseOperation) => {
		const placement = placements?.get(operation.uuid) ?? operation.placement;
		return placement?.kind === "save-to-case" ? placement : undefined;
	};
	const pathOf = (operation: CaseOperation): readonly string[] =>
		savedPlacementOf(operation)?.path ?? [];
	const positions = new Map<Uuid, Uuid>();
	for (const uuid of parents.keys()) {
		const field = doc.fields[uuid];
		if (field?.kind === "case_change") positions.set(field.operationUuid, uuid);
	}
	const selectsSeveral = formSelectsSeveralCases(doc, formUuid);
	if (
		positions.size === 0 &&
		groupPositions.length === 0 &&
		!appendedRoot?.length &&
		!includeGeneratedOnly &&
		!(selectsSeveral && operations.some(caseOperationRunsPerSelectedCase))
	)
		return undefined;

	const appendedIds = new Set(appendedRoot);
	const positioned = new Map<Uuid, CaseOperation>();
	const generated = new Map<
		Uuid,
		Map<Uuid | "end" | undefined, Map<string, CaseOperation[]>>
	>();
	const groupsByParent = new Map<Uuid, (typeof groupPositions)[number][]>();
	for (const group of groupPositions) {
		const parent = group.parent ?? formUuid;
		const entries = groupsByParent.get(parent) ?? [];
		entries.push(group);
		groupsByParent.set(parent, entries);
	}
	for (const operation of operations) {
		if (appendedIds.has(operation.uuid)) continue;
		const fieldUuid = positions.get(operation.uuid);
		if (fieldUuid !== undefined) {
			positioned.set(fieldUuid, operation);
			continue;
		}
		const parent =
			savedPlacementOf(operation)?.parent ??
			operation.forEach?.repeat ??
			formUuid;
		const path = pathOf(operation);
		const perSelected =
			selectsSeveral && caseOperationRunsPerSelectedCase(operation);
		const candidates = groupsByParent.get(parent);
		const key =
			path[0] ?? (perSelected ? "nova_selected_cases" : "nova_operations");
		const group = candidates?.find(({ group }) => group === key);
		const anchor =
			group?.beforeDataField ??
			(group?.defaultPosition === "last" || parent !== formUuid || perSelected
				? "end"
				: undefined);
		const byAnchor =
			generated.get(parent) ??
			new Map<Uuid | "end" | undefined, Map<string, CaseOperation[]>>();
		const groups = byAnchor.get(anchor) ?? new Map<string, CaseOperation[]>();
		const list = groups.get(key) ?? [];
		list.push(operation);
		groups.set(key, list);
		byAnchor.set(anchor, groups);
		generated.set(parent, byAnchor);
	}
	const generatedAt = (
		parent: Uuid,
		anchor?: Uuid | "end",
	): CaseEffectLayoutNode[] => {
		const entries = generated.get(parent)?.get(anchor);
		if (!entries) return [];
		const held = groupsByParent.get(parent);
		return orderHeldCaseChangeSiblings(
			[...entries],
			held?.map(({ group }) => group),
			([group]) => group,
		).map<CaseEffectLayoutNode>(([group, operations]) => {
			const rowGroups = held?.find(
				({ group: name }) => name === group,
			)?.selectedRowGroups;
			const selected =
				selectsSeveral && operations.some(caseOperationRunsPerSelectedCase);
			if (!selected) return { kind: "generated", operations };
			const byRowGroup = new Map<string, CaseOperation[]>();
			for (const operation of operations) {
				const name = pathOf(operation)[2] ?? "nova_operations";
				const siblings = byRowGroup.get(name) ?? [];
				siblings.push(operation);
				byRowGroup.set(name, siblings);
			}
			const rowGroupOrder = rowGroups?.map(({ group }) => group);
			return {
				kind: "generated",
				operations: orderHeldCaseChangeSiblings(
					[...byRowGroup],
					rowGroupOrder,
					([name]) => name,
				).flatMap(([name, siblings]) =>
					orderHeldCaseChangeSiblings(
						siblings,
						rowGroups?.find(({ group }) => group === name)?.children,
						(operation) => pathOf(operation)[3],
					),
				),
			};
		});
	};
	const walk = (parent: Uuid): CaseEffectLayoutNode[] => {
		const nodes = generatedAt(parent);
		for (const uuid of children.get(parent) ?? []) {
			nodes.push(...generatedAt(parent, uuid));
			const field = doc.fields[uuid];
			if (field === undefined) continue;
			if (field.kind === "case_change") {
				const operation = positioned.get(uuid);
				if (operation)
					nodes.push({ kind: "positioned", fieldUuid: uuid, operation });
			} else if (field.kind === "repeat") {
				const nested = walk(uuid);
				if (nested.length > 0)
					nodes.push({ kind: "repeat", repeat: uuid, children: nested });
			} else {
				const nested = walk(uuid);
				if (nested.length === 0) continue;
				const condition = "relevant" in field ? field.relevant : undefined;
				if (
					(condition && condition.kind !== "match-all") ||
					pendingGroups?.has(uuid)
				)
					nodes.push({
						kind: "relevant-group",
						fieldUuid: uuid,
						condition,
						children: nested,
					});
				else nodes.push(...nested);
			}
		}
		nodes.push(...generatedAt(parent, "end"));
		return nodes;
	};
	const layout = walk(formUuid);
	if (appendedRoot?.length) {
		const operationsByUuid = new Map(operations.map((one) => [one.uuid, one]));
		const appended = appendedRoot.flatMap((uuid) => {
			const operation = operationsByUuid.get(uuid);
			return operation === undefined ? [] : [operation];
		});
		layout.push({ kind: "generated", operations: appended });
	}
	return layout;
}

/** Null denotes an open type calculation. */
export type CaseTypeFlow = ReadonlySet<string> | null;
// A link writer tracks its own record only after the connection is
// written. The ID alone also covers paths that never wrote that link.
type FlowKey =
	| Uuid
	| "session"
	| "waiting"
	| `selection:${Uuid}`
	| CaseOperation;
export type DirectCaseTypes = Map<FlowKey, CaseTypeFlow>;

export function joinCaseTypes(
	left: CaseTypeFlow | undefined,
	right: CaseTypeFlow,
): CaseTypeFlow {
	if (left === undefined) return right;
	return left === null || right === null ? null : new Set([...left, ...right]);
}

/** A repeated row can start after any number of previous rows. A relevant
 * group joins its executed and skipped branches only after its last
 * submitted child, so siblings see changes earlier in the same group.
 * For a consumer that requires this group, only the executed branch
 * can reach it. A repeat can still have zero rows. */
export function walkCaseTypeFlow(
	layout: readonly CaseEffectLayoutNode[],
	flow: DirectCaseTypes,
	apply: (
		current: DirectCaseTypes,
		operation: CaseOperation,
		position: "positioned" | "generated",
		ancestors: readonly RelevantCaseGroup[],
	) => void,
	requiresGroup?: (key: FlowKey, group: RelevantCaseGroup) => boolean,
	leaveRow?: (repeat: Uuid, current: DirectCaseTypes) => void,
): void {
	const equal = (left: CaseTypeFlow | undefined, right: CaseTypeFlow) =>
		left === right ||
		(left != null &&
			right !== null &&
			left.size === right.size &&
			[...left].every((type) => right.has(type)));
	const walk = (
		nodes: readonly CaseEffectLayoutNode[],
		current: DirectCaseTypes,
		ancestors: readonly RelevantCaseGroup[],
	) => {
		for (const node of nodes) {
			if (node.kind === "positioned") {
				apply(current, node.operation, node.kind, ancestors);
			} else if (node.kind === "generated") {
				for (const operation of node.operations)
					apply(current, operation, node.kind, ancestors);
			} else if (node.kind === "relevant-group") {
				if (node.condition?.kind === "match-none") continue;
				const entered = new Map(current);
				walk(node.children, entered, [...ancestors, node]);
				// A new ID exists only on the executed branch. Later children
				// of this row see the last type the group assigned to it.
				for (const [key, after] of entered) {
					const before = current.get(key);
					if (before === after) continue;
					current.set(
						key,
						requiresGroup?.(key, node) ? after : joinCaseTypes(before, after),
					);
				}
			} else {
				const rowEntry = new Map(current);
				let grew: boolean;
				do {
					grew = false;
					const rowExit = new Map(rowEntry);
					walk(node.children, rowExit, ancestors);
					// A case can survive this row even when the answer that
					// identified it will have a new value in the next one.
					leaveRow?.(node.repeat, rowExit);
					// A create that first appears inside this row has a new ID
					// on the next row and cannot supply a case outside its scope.
					for (const [key, before] of rowEntry) {
						const after = rowExit.get(key);
						if (after === undefined) continue;
						const merged = joinCaseTypes(before, after);
						if (!equal(before, merged)) {
							rowEntry.set(key, merged);
							grew = true;
						}
					}
				} while (grew);
				for (const [key, types] of rowEntry) current.set(key, types);
			}
		}
	};
	walk(layout, flow, []);
}
