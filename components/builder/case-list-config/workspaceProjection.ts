// components/builder/case-list-config/workspaceProjection.ts
//
// Pure column projections for the case-list authoring workspace. Column
// definitions are shared; Results and Details each own a sequence over them.
//
// Both sequences name EVERY column, visible or not, which is what makes hiding
// a genuinely reversible presentation choice: the place is held by the config's
// ordering array. A linked Results field may need a different, disclosed
// Details position to keep reading the selected case while hidden.
// Results visibility and List search membership share one write.

import {
	changedStoredWalk,
	type DetailChoiceGuards,
	hiddenDetailWalk,
} from "@/lib/doc/caseDetailTabMutations";
import { columnSnapshotMutations } from "@/lib/doc/caseListColumnMutations";
import type { Mutation, Uuid } from "@/lib/doc/types";
import {
	type CaseListConfig,
	type Column,
	hasColumnPropertyName,
	orderedColumns,
} from "@/lib/domain";
import { detailTabMembership } from "@/lib/domain/detailTabs";
import {
	detailWalkTabs,
	tabOnReveal,
} from "@/lib/domain/expression/detailRowScope";

export type CaseDisplaySurface = "list" | "detail";

export interface CaseWorkspaceColumnProjection {
	/** Every definition, in the Results sequence: the add-menu's recovery list. */
	readonly ordered: readonly Column[];
	readonly listVisible: readonly Column[];
	/** Definitions available to add to Results. */
	readonly listHidden: readonly Column[];
	readonly detailVisible: readonly Column[];
	/** Definitions available to add to Details. */
	readonly detailHidden: readonly Column[];
	/** Definitions currently absent from both user-facing screens. */
	readonly fullyHidden: readonly Column[];
}

/**
 * Split each surface's sequence into what it shows and what it offers.
 * Visibility slots follow the domain convention: absent is visible.
 */
export function projectCaseWorkspaceColumns(
	config: CaseListConfig,
): CaseWorkspaceColumnProjection {
	const listSequence = orderedColumns(config, "list");
	const detailSequence = orderedColumns(config, "detail");

	const listVisible: Column[] = [];
	const listHidden: Column[] = [];
	for (const column of listSequence) {
		(column.visibleInList !== false ? listVisible : listHidden).push(column);
	}

	const detailVisible: Column[] = [];
	const detailHidden: Column[] = [];
	for (const column of detailSequence) {
		(column.visibleInDetail !== false ? detailVisible : detailHidden).push(
			column,
		);
	}

	const fullyHidden = listSequence.filter(
		(column) =>
			column.visibleInList === false && column.visibleInDetail === false,
	);

	return {
		ordered: listSequence,
		listVisible,
		listHidden,
		detailVisible,
		detailHidden,
		fullyHidden,
	};
}

/** A hidden property on a row list is stored by name, including when the
 * visible display is a link, a time interval or a choice label. A calculated
 * column keeps its expression even while hidden. */
export function needsVisibleProperty(column: Column): boolean {
	return (
		column.kind !== "calculated" &&
		!hasColumnPropertyName({ name: column.field })
	);
}

/** The inspector explains the exact list change before the author hides it. */
export function hideColumnControl(
	column: Column,
	surface: CaseDisplaySurface,
	tile?: CaseListConfig["tile"],
): {
	readonly disabledReason?: string;
	readonly leavesList?: boolean;
	readonly description?: string;
} {
	if (surface !== "list") return {};
	const leavesList = needsVisibleProperty(column);
	if (
		column.sort &&
		(leavesList ||
			(tile && (column.kind === "calculated" || column.field === "case_id")))
	)
		return {
			disabledReason:
				"This information needs to stay visible while the list sorts by it. You can remove it from Default order first.",
		};
	if (tile?.namedSlots && Object.values(tile.namedSlots).includes(column.uuid))
		return {
			disabledReason:
				"This information has a place in the tile. You can choose another field in Edit image and text layout first.",
		};
	return leavesList
		? {
				leavesList: true,
				description:
					"Hiding this also stops List search from matching it. You can add it back in Results from Add information.",
			}
		: {};
}

/**
 * Hide one definition from a user-facing screen. The definition always stays in
 * the document, and keeps its place in that screen's sequence, so the author
 * can restore it through Add information. Nova treats visibility as a
 * reversible presentation choice, never as deletion.
 */
export function removeColumnFromDisplay(
	columns: readonly Column[],
	uuid: Column["uuid"],
	surface: CaseDisplaySurface,
	tile?: CaseListConfig["tile"],
): Column[] {
	return columns.map((column) => {
		if (column.uuid !== uuid) return column;
		const action = hideColumnControl(column, surface, tile);
		if (action.disabledReason) return column;
		if (surface === "detail")
			return {
				...column,
				visibleInDetail: false,
				// An unsorted field hidden on a tile emits no Results field.
				// Keep the record it reads when its last display goes away.
				...(tile &&
					column.visibleInList === false &&
					!column.sort &&
					column.kind !== "calculated" &&
					!column.readFrom && { notOnList: true as const }),
			};
		return {
			...column,
			visibleInList: false,
			...(action.leavesList && { notOnList: true as const }),
		};
	});
}

/** Taking a Results-only property off the list can make it inherit a records
 * tab. Keep the visible orders intact and state the new Details positions
 * before Hide or the return to Rows. Multiple links keep their order. */
export function planStoredLinkPositions(
	moduleUuid: Uuid,
	config: CaseListConfig,
	leavingList: readonly Column[],
	choices?: DetailChoiceGuards,
): {
	readonly mutations: Mutation[];
	readonly description?: string;
	readonly disabledReason?: string;
} {
	const mutations: Mutation[] = [];
	if (!config.detailTabs || !leavingList.length) return { mutations };
	const walks = detailWalkTabs(config);
	const links = leavingList.filter(
		(column) =>
			column.kind !== "calculated" &&
			!column.readFrom &&
			column.visibleInDetail === false &&
			walks.get(column.uuid)?.rowSource,
	);
	if (!links.length) return { mutations };
	const translated = links.find((link) => {
		const guard = choices?.get(link.uuid);
		return guard === "saved" || guard === "former" || guard === "both";
	});
	if (translated)
		return {
			mutations,
			disabledReason: `Moving ${translated.header ? `“${translated.header}”` : "this field"} would remove saved choice labels from Details. You can add it back in Details first.`,
		};
	const moving = new Set(links.map((column) => column.uuid));
	const owners = detailTabMembership(config);
	let after = config.detailColumnOrder.findLast((id) => {
		const tab = owners.get(id);
		return tab && !tab.rowSource;
	});
	const tab = after && owners.get(after);
	if (!after || !tab)
		return {
			mutations,
			disabledReason:
				"A hidden field would read a different case. In Edit tabs, you can add a tab for the selected case and put a field there first.",
		};
	for (const uuid of config.detailColumnOrder) {
		if (!moving.has(uuid)) continue;
		mutations.push({
			kind: "moveColumn",
			moduleUuid,
			surface: "detail",
			uuid,
			after,
		});
		after = uuid;
	}
	const subject =
		links.length > 1
			? `The saved places for ${links.length} hidden fields`
			: `The saved place for ${links[0].header ? `“${links[0].header}”` : "this field"}`;
	return {
		mutations,
		description: `${subject} will move to the end of “${tab.title}” in Details to keep reading the selected case. Visible fields stay in place.`,
	};
}

function anchorReason(link: Column, choices?: DetailChoiceGuards) {
	const label = link.header ? ` “${link.header}”` : "";
	if (link.kind === "plain" && !link.via && choices?.has(link.uuid))
		return `This would change the choice labels for the hidden field${label}. You can add it back in Details first.`;
	if (link.kind !== "calculated" && !link.via)
		return `This would change which case supplies the hidden field${label}. You can add it back in Details first.`;
	return `This would change which case the hidden link${label} starts from. You can add the linked field back in Details first.`;
}

export function deleteColumnDisabledReason(
	config: CaseListConfig,
	column: Column,
	choices?: DetailChoiceGuards,
) {
	if (column.visibleInDetail === false) return;
	const change = changedStoredWalk(config, config, {
		remove: column.uuid,
		choices,
	});
	return change && anchorReason(change.column, choices);
}

/** Results reads the selected case. A hidden link that reads a tab's
 * records can be restored to Details without changing its meaning. */
export function resultsLinkDisabledReasons(
	config: CaseListConfig,
	choices?: DetailChoiceGuards,
) {
	const reasons = new Map<Uuid, string>();
	if (!config.detailTabs) return reasons;
	const walks = detailWalkTabs(config);
	for (const column of config.columns) {
		if (!column.notOnList || !hiddenDetailWalk(column)) continue;
		const tab = tabOnReveal(config, column.uuid, choices, walks);
		if (tab?.rowSource)
			reasons.set(
				column.uuid,
				`This field reads a record in “${tab.title}”. You can add it back in Details.`,
			);
	}
	return reasons;
}

export function planColumnHide(
	moduleUuid: Uuid,
	config: CaseListConfig,
	column: Column,
	surface: CaseDisplaySurface,
	choices?: DetailChoiceGuards,
): {
	readonly hidden?: Column;
	readonly mutations: Mutation[];
	readonly description?: string;
	readonly disabledReason?: string;
} {
	const action = hideColumnControl(column, surface, config.tile);
	if (action.disabledReason) return { ...action, mutations: [] };
	const [hidden] = removeColumnFromDisplay(
		[column],
		column.uuid,
		surface,
		config.tile,
	);
	const mutations = columnSnapshotMutations(moduleUuid, column, hidden);
	if (surface === "list") {
		if (!action.leavesList) return { hidden, mutations };
		const positions = planStoredLinkPositions(
			moduleUuid,
			config,
			[column],
			choices,
		);
		if (positions.disabledReason) return positions;
		return {
			hidden,
			mutations: [...mutations, ...positions.mutations],
			description: [action.description, positions.description]
				.filter(Boolean)
				.join(" "),
		};
	}
	const change = changedStoredWalk(config, config, {
		replacement: hidden,
		choices,
	});
	if (!change) return { hidden, mutations };
	if (change.column.uuid !== column.uuid)
		return {
			mutations: [],
			disabledReason: anchorReason(change.column, choices),
		};
	const origin = change.from?.rowSource
		? `a record in “${change.from.title}”`
		: "the selected case";
	return {
		mutations: [],
		disabledReason: `${column.kind === "plain" && !column.via && choices?.has(column.uuid) ? "The choice labels come from" : "This field reads"} ${origin}. In Edit tabs, you can place another field above it on the same tab before hiding it.`,
	};
}

/**
 * Restore a definition to one screen. It returns to the place it already holds
 * in that screen's sequence, because hiding never took it out of there. Shown
 * on Results, a definition is on the list too, so both list slots clear in
 * the one write, and its rule's name in Sort by with them.
 */
export function showColumnOnDisplay(
	columns: readonly Column[],
	uuid: Column["uuid"],
	surface: CaseDisplaySurface,
): Column[] {
	return columns.map((column) => {
		if (column.uuid !== uuid) return column;
		if (surface === "list") {
			const {
				visibleInList: _visibility,
				notOnList: _notOnList,
				...rest
			} = column;
			// Shown on Results, Sort by lists the column under its header, so a
			// name its rule gave it there goes with the move.
			if (rest.sort?.label === undefined) return rest as Column;
			const { label: _label, ...sort } = rest.sort;
			return { ...rest, sort } as Column;
		}
		const { visibleInDetail: _visibility, ...rest } = column;
		return rest as Column;
	});
}

/**
 * Take a definition hidden from Results off the list altogether: the case's
 * detail alone holds it, so the list neither searches nor sorts by it. The
 * field's **List search matches this** switch turned off. A definition shown
 * on Results is left as it is, since one shown is always on the list.
 */
export function takeColumnOffList(
	columns: readonly Column[],
	uuid: Column["uuid"],
): Column[] {
	return columns.map((column) =>
		column.uuid === uuid && column.visibleInList === false
			? ({ ...column, notOnList: true } as Column)
			: column,
	);
}

/**
 * Put a definition hidden from Results back on the list, hidden: the list's
 * search matches it again. The **List search matches this** switch turned
 * on.
 */
export function keepColumnOnList(
	columns: readonly Column[],
	uuid: Column["uuid"],
): Column[] {
	return columns.map((column) => {
		if (column.uuid !== uuid || needsVisibleProperty(column)) return column;
		const { notOnList: _notOnList, ...rest } = column;
		return rest as Column;
	});
}

/** The **List search matches this** switch's label and its lines. */
export const LIST_SEARCH_SWITCH_LABEL = "List search matches this";
export const LIST_SEARCH_ON_LINE =
	"People filtering the list can find a case by this, though the list doesn't show it.";
export const LIST_SEARCH_OFF_LINE =
	"Only Details shows this. The list doesn't search or sort by it.";
export const LIST_SEARCH_SORTED_REASON =
	"The list sorts by this, so its search matches it too. You can remove it from Default order to change that.";

/** What the **List search matches this** switch shows for one field. */
export interface ListSearchSwitchState {
	/** On is the field hidden from Results and still on the list. */
	readonly checked: boolean;
	/** The line under the switch, absent while it is disabled. */
	readonly description?: string;
	/** Why the switch can't change and how to make the field searchable. */
	readonly disabledReason?: string;
}

/**
 * The switch a field's inspector shows above Hide, or `undefined` where it
 * shows none: a field shown on Results is always on the list, and in a tile
 * list a hidden field is matched only through its sort row, which the tile's
 * own note says. While Default order uses the field it is on the list, and
 * the switch is on and disabled with its reason.
 */
export function listSearchSwitch(
	column: Column,
	tiled: boolean,
): ListSearchSwitchState | undefined {
	if (column.visibleInList !== false || tiled) return undefined;
	if (needsVisibleProperty(column)) {
		return {
			checked: false,
			disabledReason:
				"List search can match this information only when it’s visible in Results. You can add it back from Add information.",
		};
	}
	if (column.sort !== undefined) {
		return { checked: true, disabledReason: LIST_SEARCH_SORTED_REASON };
	}
	const on = column.notOnList !== true;
	return {
		checked: on,
		description: on ? LIST_SEARCH_ON_LINE : LIST_SEARCH_OFF_LINE,
	};
}
