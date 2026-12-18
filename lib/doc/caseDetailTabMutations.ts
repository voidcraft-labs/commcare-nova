import {
	type BlueprintDoc,
	type CaseListConfig,
	type Column,
	type PropertyColumn,
	sameColumnVia,
	type Uuid,
} from "@/lib/domain";
import { formerTabs } from "@/lib/domain/columnOptionOwners";
import {
	type DetailChoiceGuard,
	type DetailChoiceGuards,
	detailChoiceGuards,
	includeSharedChoiceMenus,
} from "@/lib/domain/detailChoiceGuards";
import { type DetailTab, detailTabMembership } from "@/lib/domain/detailTabs";
import type { Expression } from "@/lib/domain/expression";
import {
	detailTabRowScope,
	detailWalkTabs,
	unsortedTilePropertyHiddenFromResults,
	usesRetainedDetailTab,
} from "@/lib/domain/expression/detailRowScope";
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

export {
	type DetailChoiceGuards,
	detailChoiceGuards,
} from "@/lib/domain/detailChoiceGuards";

/** The saved Details position still supplies the wording and the row a
 * reveal will read, even when Results reads the same link from the menu. */
export function hiddenDetailWalk(
	column: Column,
	choices?: DetailChoiceGuards,
): boolean {
	return (
		column.kind !== "calculated" &&
		(column.via !== undefined ||
			usesRetainedDetailTab(column) ||
			choices?.has(column.uuid) === true) &&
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
		finalChoice,
	}: {
		replacement?: Column;
		remove?: Uuid;
		sameTabRow?: (previous: DetailTab, next: DetailTab) => boolean;
		choices?: DetailChoiceGuards;
		finalChoice?: (uuid: Uuid) => DetailChoiceGuard | undefined;
	} = {},
) {
	if (!before.detailTabs && !after.detailTabs) return;
	const formerOwner = (guard?: DetailChoiceGuard) =>
		guard === "former" || guard === "both";
	const unmarkedHide = (column: Column) =>
		column.visibleInDetail === false &&
		!column.notOnList &&
		unsortedTilePropertyHiddenFromResults(after.tile, column);
	// A hidden tile field can still belong to the list. Its saved
	// Details position must also keep supplying the same case on reveal,
	// including when it starts an ordinary tab after a records tab.
	const held = (column: Column) =>
		hiddenDetailWalk(column, choices) ||
		unmarkedHide(column) ||
		(column.kind === "plain" &&
			column.visibleInDetail === false &&
			formerOwner(finalChoice?.(column.uuid)));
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
	const omit =
		replacement?.visibleInDetail === false ? replacement.uuid : remove;
	const nextTabs = detailWalkTabs(after, omit);
	let oldFormer: ReturnType<typeof formerTabs> | undefined;
	let nextFormer: ReturnType<typeof formerTabs> | undefined;
	const checkedTabs = new Map<DetailTab, DetailTab>();
	function sameRow(from: DetailTab | undefined, to: DetailTab | undefined) {
		if (from && to && checkedTabs.get(from) === to) return true;
		// A changed filter can keep the same kind of record. Tab identity
		// alone is insufficient when the author changes Records in this tab.
		if (
			deepEqual(from?.rowSource, to?.rowSource) ||
			(from?.rowSource &&
				to?.rowSource &&
				from.uuid === to.uuid &&
				from.rowSource.kind === to.rowSource.kind &&
				sameTabRow?.(from, to))
		) {
			if (from && to) checkedTabs.set(from, to);
			return true;
		}
		return false;
	}
	// When hiding an anchor would also strand a field already hidden,
	// name the field the person can restore before hiding the anchor.
	let newlyHidden:
		| {
				column: PropertyColumn;
				from: DetailTab | undefined;
				wasHidden: boolean;
				losesWording: boolean;
		  }
		| undefined;
	for (const saved of after.columns) {
		if (saved.uuid === remove) continue;
		const column =
			replacement && replacement.uuid === saved.uuid ? replacement : saved;
		if (column.kind === "calculated") continue;
		const old = previous.get(column.uuid);
		if (
			!old ||
			old.kind === "calculated" ||
			old.readFrom !== column.readFrom ||
			!sameColumnVia(old.via, column.via) ||
			old.field !== column.field
		)
			continue;
		// A Details-only patch can silently transfer a tile field to
		// the selected case, even on the same tab. Undoing a reveal
		// explicitly puts the field back on Results in the same batch.
		if (
			old.visibleInDetail !== false &&
			!old.notOnList &&
			unsortedTilePropertyHiddenFromResults(before.tile, old) &&
			unmarkedHide(column) &&
			oldTabs.get(old.uuid)?.rowSource
		)
			return {
				column,
				from: oldTabs.get(old.uuid),
				wasHidden: false,
				losesWording: false,
				tileOwner: true,
			};
		if (!held(old) && !held(column)) continue;
		// Taking a Results-only field off the list (or undoing that edit)
		// transfers its menu origin to the saved position. Otherwise compare
		// the Details rows independently of the field's use on Results.
		const transfersMenuOrigin =
			!column.readFrom &&
			old.visibleInDetail === false &&
			column.visibleInDetail === false &&
			old.notOnList !== column.notOnList;
		const guard = choices?.get(column.uuid);
		// Adding or removing a second use of an ordinary translation
		// must not change which tab a still hidden field will return to.
		if (
			finalChoice &&
			old.visibleInDetail === false &&
			column.visibleInDetail === false
		) {
			const next = finalChoice(column.uuid);
			if (next !== guard && (formerOwner(guard) || formerOwner(next)))
				return {
					column,
					from: oldTabs.get(old.uuid),
					wasHidden: true,
					losesWording: true,
				};
		}
		if (
			transfersMenuOrigin &&
			column.notOnList &&
			(guard === "saved" ||
				((guard === "former" || guard === "both") &&
					oldTabs.get(old.uuid)?.rowSource))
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
		if (guard === "former" || guard === "both") {
			// A saved first field can return to the following tab, or
			// remain hidden beside it. Removing its last anchor loses the
			// labels even if the preceding row has not changed.
			oldFormer ??= formerTabs(before, detailTabMembership(before), oldTabs);
			const prior = oldFormer.get(column.uuid);
			if (guard === "former" && sameRow(prior, to)) continue;
			nextFormer ??= formerTabs(
				after,
				detailTabMembership(after),
				nextTabs,
				omit,
			);
			const following = nextFormer.get(column.uuid);
			if (
				!following ||
				!sameRow(prior, following) ||
				(finalChoice && column.visibleInDetail !== false)
			)
				return { column, from: prior, wasHidden: true, losesWording: false };
		}
		if (sameRow(from, to)) continue;
		// Hiding a revealed first field can put it immediately before its
		// tab if the next reveal will still restore that exact row.
		// Undo can also restore a Details-only field saved there. The
		// final document must identify the same tab from its wording.
		if (
			from &&
			old.visibleInDetail !== false &&
			column.visibleInDetail === false &&
			column.kind === "plain" &&
			(finalChoice
				? finalChoice(column.uuid) === "former"
				: !column.notOnList && guard === "restorable")
		) {
			nextFormer ??= formerTabs(
				after,
				detailTabMembership(after),
				nextTabs,
				omit,
			);
			const following = nextFormer.get(column.uuid);
			if (
				following?.uuid === from.uuid &&
				deepEqual(from.rowSource, following.rowSource)
			)
				continue;
		}
		const issue = { column, from, wasHidden: held(old), losesWording: false };
		if (issue.wasHidden) return issue;
		newlyHidden ??= issue;
	}
	return newlyHidden;
}

export interface DetailTabMoveIssue {
	readonly moduleUuid: Uuid;
	readonly hiddenLink?: string;
	readonly choice?: "choice" | "saved" | "field" | "tile";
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
			(m.kind === "updateColumn" && (m.visibilityPatch || m.column))
		)
			layouts.add(m.moduleUuid);
		if (m.kind === "addModule") layouts.add(m.module.uuid);
		if (m.kind === "removeModule") layouts.add(m.uuid);
		if (
			m.kind === "updateModule" &&
			("caseType" in m.patch ||
				"formsFromMenu" in m.patch ||
				m.patch.caseListConfig === null)
		)
			layouts.add(m.uuid);
		if (m.kind === "moveColumn" && m.surface === "detail") {
			moved.add(m.moduleUuid);
			layouts.add(m.moduleUuid);
		}
		if (m.kind === "setCaseListMeta" && "detailTabs" in m.patch) {
			explicit.add(m.uuid);
			layouts.add(m.uuid);
		}
	}
	includeSharedChoiceMenus(before, after, layouts);
	// An explicit grouping names only visible fields. It cannot authorize
	// a change to the case a hidden link reads.
	for (const uuid of layouts) {
		const previous = before.modules[uuid]?.caseListConfig;
		const next = after.modules[uuid]?.caseListConfig;
		if (!previous || !next) continue;
		const choices = detailChoiceGuards(before, uuid, next.detailTabs);
		let final: DetailChoiceGuards | undefined;
		const change = changedStoredWalk(previous, next, {
			choices,
			finalChoice(id) {
				final ??= detailChoiceGuards(after, uuid);
				return final.get(id);
			},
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
				choice:
					"tileOwner" in change
						? "tile"
						: change.losesWording
							? "saved"
							: change.column.via
								? undefined
								: choices.has(change.column.uuid)
									? "choice"
									: "field",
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
