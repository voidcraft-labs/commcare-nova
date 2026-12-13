import {
	type BlueprintDoc,
	type CaseListConfig,
	type Column,
	casePropertyOptionOccurrence,
	casePropertyOptionTranslationUnitId,
	effectiveCaseTypes,
	sameColumnVia,
	type Uuid,
} from "@/lib/domain";
import { columnOptionOwners } from "@/lib/domain/columnOptionOwners";
import { type DetailTab, detailTabMembership } from "@/lib/domain/detailTabs";
import type { Expression } from "@/lib/domain/expression";
import {
	detailTabRowScope,
	detailWalkTabs,
} from "@/lib/domain/expression/detailRowScope";
import { generatedWordingId } from "@/lib/domain/generatedWording";
import { columnAddMutation } from "./caseListColumnMutations";
import { deepEqual } from "./deepEqual";
import { withDetailFieldLayout } from "./detailFieldVisibility";
import { sequenceMovesTo } from "./mutations/sequence";
import type { Mutation } from "./types";

export interface DetailTabGroup {
	readonly uuid: Uuid;
	readonly title: string;
	readonly displayCondition?: DetailTab["displayCondition"] | null;
	readonly rowSource?: DetailTab["rowSource"] | null;
	readonly orderFields?: readonly Uuid[] | null;
	readonly fields: readonly Uuid[];
	readonly newFields?: readonly {
		uuid: Uuid;
		header: string;
		expression: Expression;
	}[];
}

/** Replacing the visible partition preserves every hidden column's position. A
 * group always travels with all of its fields, including those behind its first. */
export function planDetailTabGroups(
	moduleUuid: Uuid,
	initial: CaseListConfig,
	requestedGroups: readonly DetailTabGroup[],
): { mutations: Mutation[] } | { error: string } {
	const additions: Mutation[] = [];
	const appended: Column[] = [];
	let listAnchor = initial.listColumnOrder.at(-1) ?? null;
	let detailAnchor = initial.detailColumnOrder.at(-1) ?? null;
	const groups = requestedGroups.map((group) => {
		const newFields = group.newFields ?? [];
		for (const value of newFields) {
			const column: Column = {
				kind: "calculated",
				uuid: value.uuid,
				header: value.header,
				expression: value.expression,
				...(value.expression.kind === "term" &&
					(value.expression.term.kind === "table-column" ||
						value.expression.term.kind === "location-field") && {
						rowField: true,
					}),
				visibleInList: false,
				notOnList: true,
			};
			additions.push(
				columnAddMutation(moduleUuid, column, {
					afterInList: listAnchor,
					afterInDetail: detailAnchor,
				}),
			);
			appended.push(column);
			listAnchor = detailAnchor = column.uuid;
		}
		return {
			...group,
			fields: [...group.fields, ...newFields.map((value) => value.uuid)],
		};
	});
	const config = appended.length
		? {
				...initial,
				columns: [...initial.columns, ...appended],
				detailColumnOrder: [
					...initial.detailColumnOrder,
					...appended.map((col) => col.uuid),
				],
			}
		: initial;
	const fields = groups.flatMap((group) => group.fields);
	const visible = new Set(
		config.columns
			.filter((column) => column.visibleInDetail !== false)
			.map((column) => column.uuid),
	);
	if (
		groups.length &&
		(visible.size !== fields.length ||
			new Set(fields).size !== fields.length ||
			fields.some((uuid) => !visible.has(uuid)))
	) {
		return {
			error:
				"Each field shown in Details needs one place in a tab. Open Details to check the current fields.",
		};
	}
	if (new Set(groups.map((group) => group.uuid)).size !== groups.length)
		return { error: "Each tab needs its own identity." };
	const previous = new Map(config.detailTabs?.map((tab) => [tab.uuid, tab]));
	const tabs: DetailTab[] = [];
	for (const group of groups) {
		const first = group.fields[0];
		if (!first || !group.title.trim())
			return { error: "A tab needs a title and at least one field." };
		const tab = {
			...previous.get(group.uuid),
			uuid: group.uuid,
			title: group.title.trim(),
			startColumnUuid: first,
		};
		if (group.displayCondition === null) delete tab.displayCondition;
		else if (group.displayCondition !== undefined)
			tab.displayCondition = group.displayCondition;
		if (group.rowSource === null) delete tab.rowSource;
		else if (group.rowSource !== undefined) tab.rowSource = group.rowSource;
		const orderable = (uuid: Uuid) =>
			config.columns.some(
				(column) =>
					column.uuid === uuid &&
					(column.kind === "plain" || column.kind === "calculated"),
			);
		if (
			group.orderFields &&
			(new Set(group.orderFields).size !== group.orderFields.length ||
				group.orderFields.some((uuid) => !group.fields.includes(uuid)) ||
				(group.orderFields.length > 0 && !tab.rowSource))
		)
			return {
				error:
					"Ordering fields must each belong to this tab and have a list of records to order.",
			};
		if (group.orderFields?.some((uuid) => !orderable(uuid)))
			return {
				error:
					"A tab of records orders its rows by text or calculated fields. Choose those fields to order by.",
			};
		// Left out, a tab keeps its ordering fields that are still its own
		// and can still order, in its new Details order.
		const wanted =
			group.orderFields === undefined
				? (tab.orderFields ?? [])
				: (group.orderFields ?? []);
		const orderFields = group.fields.filter(
			(uuid) => wanted.includes(uuid) && orderable(uuid),
		);
		if (orderFields.length === 0 || !tab.rowSource) delete tab.orderFields;
		else tab.orderFields = orderFields;
		tabs.push(tab);
	}
	let index = 0;
	const order = groups.length
		? config.detailColumnOrder.map((uuid) =>
				visible.has(uuid) ? (fields[index++] as Uuid) : uuid,
			)
		: config.detailColumnOrder;
	const mutations: Mutation[] = sequenceMovesTo(
		config.detailColumnOrder,
		order,
	).map((move) => ({
		kind: "moveColumn",
		moduleUuid,
		surface: "detail",
		uuid: move.uuid,
		after: move.after,
	}));
	if (
		!deepEqual(config.detailTabs ?? [], tabs) ||
		(tabs.length > 0 && mutations.length > 0)
	)
		mutations.push({
			kind: "setCaseListMeta",
			uuid: moduleUuid,
			patch: { detailTabs: tabs.length ? tabs : null },
		});
	return {
		mutations: withDetailFieldLayout(moduleUuid, initial, [
			...additions,
			...mutations,
		]),
	};
}

/** In a plain field reorder, each field stays with the tab the author put it
 * in. Reordering inside that group can change its first field. A field can
 * move to another group only when the editor describes that grouping. */
export function reorderDetailTabFields(
	moduleUuid: Uuid,
	config: CaseListConfig,
	requested: readonly Uuid[],
): { mutations: Mutation[] } | { error: string } {
	if (!config.detailTabs) return { mutations: [] };
	const old = detailTabMembership(config);
	const groups: DetailTabGroup[] = [];
	const seen = new Set<Uuid>();
	for (const field of requested) {
		const owner = old.get(field);
		if (!owner) continue;
		const last = groups.at(-1);
		if (last?.uuid === owner.uuid) {
			groups[groups.length - 1] = { ...last, fields: [...last.fields, field] };
			continue;
		}
		if (seen.has(owner.uuid))
			return {
				error:
					"That order would split a tab. Open Edit tabs to choose which fields belong together.",
			};
		seen.add(owner.uuid);
		groups.push({ ...owner, fields: [field] });
	}
	return planDetailTabGroups(moduleUuid, config, groups);
}

export type DetailChoiceGuards = ReadonlyMap<Uuid, "choice" | "saved">;

/** An ordinary choice reads its tab's labels even without a link. A
 * Results-only link can transfer to a selected-case tab unless doing so
 * would leave saved wording behind on a different option owner. */
export function detailChoiceGuards(
	doc: BlueprintDoc,
	moduleUuid: Uuid | undefined,
	incomingTabs?: CaseListConfig["detailTabs"],
): DetailChoiceGuards {
	const guards = new Map<Uuid, "choice" | "saved">();
	const mod = moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
	const config = mod?.caseListConfig;
	if (!mod || !config) return guards;
	// A first records tab can take over a hidden field's position. Resolve
	// its labels on the original selected case, before the new tabs exist.
	if (!config.detailTabs && !incomingTabs?.some((tab) => tab.rowSource))
		return guards;
	const types = effectiveCaseTypes(doc);
	const owners = columnOptionOwners(doc);
	const entries = doc.localization
		? [
				...Object.values(doc.localization.translations),
				doc.localization.generatedSourceWording,
			]
		: [];
	for (const column of config.columns) {
		if (column.kind !== "plain" || column.showChoice === "saved-value")
			continue;
		if (column.via && (!doc.localization || column.visibleInDetail !== false))
			continue;
		const { details, results } = owners(mod, column);
		if (!details || (column.via && details === results)) continue;
		const property = types
			.find((type) => type.name === details)
			?.properties.find((prop) => prop.name === column.field);
		if (
			!property?.options?.length ||
			(property.data_type !== "single_select" &&
				property.data_type !== "multi_select")
		)
			continue;
		if (!column.via) {
			guards.set(column.uuid, "choice");
			continue;
		}
		const options = property.options;
		for (const [index, option] of options.entries()) {
			const base = casePropertyOptionTranslationUnitId(
				details,
				column.field,
				option.value,
				casePropertyOptionOccurrence(options, index),
			);
			const ids = [
				base,
				generatedWordingId(column.uuid, "caseDetails", base),
				generatedWordingId(column.uuid, "searchDetails", base),
			];
			if (entries.some((saved) => saved && ids.some((id) => saved[id]))) {
				guards.set(column.uuid, "saved");
				break;
			}
		}
	}
	return guards;
}

/** The saved Details position still supplies the wording and the row a
 * reveal will read, even when Results reads the same link from the menu. */
export function hiddenDetailWalk(
	column: Column,
	choices?: DetailChoiceGuards,
): boolean {
	return (
		column.kind !== "calculated" &&
		(column.via !== undefined || choices?.has(column.uuid) === true) &&
		column.visibleInDetail === false
	);
}

/** A saved link must keep its source even if an edit changes only its
 * neighbors. Hide and Delete preview losing an anchor before the layout
 * write. Admission checks the actual final order, tabs and record types. */
export function changedStoredWalk(
	before: CaseListConfig,
	after: CaseListConfig,
	{
		replacement,
		remove,
		sameTabRow,
		choices,
	}: {
		replacement?: Column;
		remove?: Uuid;
		sameTabRow?: (previous: DetailTab, next: DetailTab) => boolean;
		choices?: DetailChoiceGuards;
	} = {},
) {
	if (!before.detailTabs && !after.detailTabs) return;
	const held = (column: Column) => hiddenDetailWalk(column, choices);
	if (
		!(replacement && held(replacement)) &&
		!before.columns.some(held) &&
		!after.columns.some(held)
	)
		return;
	const previous = new Map(
		before.columns.map((column) => [column.uuid, column]),
	);
	const oldTabs = detailWalkTabs(before);
	const nextTabs = detailWalkTabs(
		after,
		replacement?.visibleInDetail === false ? replacement.uuid : remove,
	);
	const checkedTabs = new Set<Uuid>();
	for (const saved of after.columns) {
		if (saved.uuid === remove) continue;
		const column =
			replacement && replacement.uuid === saved.uuid ? replacement : saved;
		if (column.kind === "calculated") continue;
		const old = previous.get(column.uuid);
		if (
			!old ||
			old.kind === "calculated" ||
			!sameColumnVia(old.via, column.via) ||
			old.field !== column.field ||
			(!held(old) && !held(column))
		)
			continue;
		// Taking a Results-only field off the list (or undoing that edit)
		// transfers its menu origin to the saved position. Otherwise compare
		// the Details rows independently of the field's use on Results.
		const transfersMenuOrigin =
			column.via !== undefined &&
			old.visibleInDetail === false &&
			column.visibleInDetail === false &&
			old.notOnList !== column.notOnList;
		if (
			transfersMenuOrigin &&
			column.notOnList &&
			choices?.get(column.uuid) === "saved"
		)
			return {
				column,
				from: oldTabs.get(column.uuid),
				wasHidden: true,
				losesWording: true,
			};
		const from =
			transfersMenuOrigin && !old.notOnList ? undefined : oldTabs.get(old.uuid);
		const to =
			transfersMenuOrigin && !column.notOnList
				? undefined
				: nextTabs.get(column.uuid);
		if (from && from.uuid === to?.uuid && checkedTabs.has(from.uuid)) continue;
		if (deepEqual(from?.rowSource, to?.rowSource)) continue;
		// A changed filter can keep the same kind of record. Tab identity
		// alone is insufficient when the author changes Records in this tab.
		if (
			from?.rowSource &&
			to?.rowSource &&
			from.uuid === to.uuid &&
			from.rowSource.kind === to.rowSource.kind &&
			sameTabRow?.(from, to)
		) {
			checkedTabs.add(from.uuid);
			continue;
		}
		return { column, from, wasHidden: held(old), losesWording: false };
	}
}

export interface DetailTabMoveIssue {
	readonly moduleUuid: Uuid;
	readonly hiddenLink?: string;
	readonly choice?: "choice" | "saved";
}

/** Recheck the old and new field identities at admission. A stale neighbor
 * from another editor may still exist after its tab membership changed. */
export function implicitTabMembershipChange(
	before: BlueprintDoc,
	after: BlueprintDoc,
	mutations: readonly Mutation[],
): DetailTabMoveIssue | undefined {
	const moved = new Set<Uuid>();
	const explicit = new Set<Uuid>();
	const layouts = new Set<Uuid>();
	for (const m of mutations) {
		if (
			m.kind === "addColumn" ||
			m.kind === "removeColumn" ||
			(m.kind === "updateColumn" && m.visibilityPatch)
		)
			layouts.add(m.moduleUuid);
		if (m.kind === "moveColumn" && m.surface === "detail") {
			moved.add(m.moduleUuid);
			layouts.add(m.moduleUuid);
		}
		if (m.kind === "setCaseListMeta" && "detailTabs" in m.patch) {
			explicit.add(m.uuid);
			layouts.add(m.uuid);
		}
	}
	// An explicit grouping names only visible fields. It cannot authorize
	// a change to the case a hidden link reads.
	for (const uuid of layouts) {
		const previous = before.modules[uuid]?.caseListConfig;
		const next = after.modules[uuid]?.caseListConfig;
		if (!previous || !next) continue;
		const change = changedStoredWalk(previous, next, {
			choices: detailChoiceGuards(before, uuid, next.detailTabs),
			sameTabRow(oldTab, nextTab) {
				const from = detailTabRowScope(before, before.modules[uuid], oldTab);
				const to = detailTabRowScope(after, after.modules[uuid], nextTab);
				return (
					from?.kind === "case" &&
					from.caseType !== undefined &&
					to?.kind === "case" &&
					from.root === to.root &&
					from.caseType === to.caseType
				);
			},
		});
		if (change)
			return {
				moduleUuid: uuid,
				...(change.wasHidden && { hiddenLink: change.column.header }),
				choice: change.losesWording
					? "saved"
					: change.column.via
						? undefined
						: "choice",
			};
	}
	for (const uuid of moved) {
		const previous = before.modules[uuid]?.caseListConfig;
		const next = after.modules[uuid]?.caseListConfig;
		if (!previous?.detailTabs || !next?.detailTabs || explicit.has(uuid))
			continue;
		const prior = detailTabMembership(previous);
		for (const [id, tab] of detailTabMembership(next)) {
			if (prior.has(id) && prior.get(id)?.uuid !== tab.uuid)
				return { moduleUuid: uuid };
		}
	}
}
