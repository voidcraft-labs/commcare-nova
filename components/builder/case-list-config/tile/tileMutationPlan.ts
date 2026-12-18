// components/builder/case-list-config/tile/tileMutationPlan.ts
//
// Every tile edit as a gated batch. Two rules shape all of them:
//
//   - **Turning the tile on lands a working layout.** The switch and
//     the placements for every field that needs one commit together, so
//     an author never lands on an empty grid to repair. Fields that
//     already hold a place keep it.
//   - **Turning the tile off keeps every cell.** A stored cell with no
//     layout is inert and valid, so switching back restores the drawing
//     the author made. Nothing here ever discards a placement the author
//     did not ask to discard.
//
// Placement writes go through `columnTileMutations`, the shared planner
// that makes a cell its own independently mergeable write: a peer
// relabelling the same column while this author drags it are edits to
// different things and must merge.

import type { DetailChoiceGuards } from "@/lib/doc/caseDetailTabMutations";
import {
	columnTileMutations,
	columnVisibilityMutations,
} from "@/lib/doc/caseListColumnMutations";
import type { Mutation, Uuid } from "@/lib/doc/types";
import {
	type CaseListConfig,
	type CaseTileGrouping,
	type CaseTileLayout,
	type Column,
	type TileCell,
	tileCell,
} from "@/lib/domain";
import {
	needsVisibleProperty,
	planStoredLinkPositions,
} from "../workspaceProjection";
import {
	nextFreeTilePlacement,
	resultsTileRows,
	savedSearchOnlyConflict,
	type TileGeometry,
	tileMembership,
	tileMemberUuids,
} from "./tileModel";
import {
	assignTileArrangement,
	seedTileArrangement,
	type TilePreset,
} from "./tilePresets";

export type TilePlanOutcome =
	| {
			readonly ok: true;
			readonly mutations: readonly Mutation[];
			readonly rowsConsequence?: string;
	  }
	| { readonly ok: false; readonly reason: string };

/** Write one column's placement, or clear it with `undefined`. */
export function tileCellMutations(
	moduleUuid: Uuid,
	column: Column,
	cell: TileCell | undefined,
): readonly Mutation[] {
	return columnTileMutations(
		column,
		cell === undefined
			? ({ ...column, tile: undefined } as Column)
			: ({ ...column, tile: cell } as Column),
		moduleUuid,
	);
}

/**
 * Turn the tile layout on, placing every field that needs a place in the
 * same batch.
 *
 * A tile with nothing on it yet is seeded whole, so it opens as a
 * readable arrangement rather than a pile in one corner. A tile that
 * already carries places keeps them and fills only the gaps.
 */
export function planTileLayoutEnable(args: {
	readonly moduleUuid: Uuid;
	readonly config: CaseListConfig;
}): TilePlanOutcome {
	const { moduleUuid, config } = args;
	const { placed, unplaced } = tileMembership(config);
	const memberCount = placed.length + unplaced.length;

	if (memberCount === 0) {
		return {
			ok: false,
			reason:
				"Add information to Results before turning on the tile: a tile needs at least one field to lay out.",
		};
	}

	const byUuid = new Map(config.columns.map((column) => [column.uuid, column]));
	// A hidden field keeps its saved format inactive.
	for (const { uuid, label } of placed) {
		const column = byUuid.get(uuid);
		if (column && savedSearchOnlyConflict(column)) {
			return {
				ok: false,
				reason: `Search Only format can’t use the property name for “${label}”. You can choose a compatible property under Information from, switch to Tile, then turn off Search Only format and choose the original property again.`,
			};
		}
	}
	const mutations: Mutation[] = [];

	if (placed.length === 0) {
		const arrangement = seedTileArrangement(memberCount);
		/* A tile has a row for each field, so every count of one or more
		 * has a seed; the guard keeps the type honest. */
		if (arrangement === null) {
			return {
				ok: false,
				reason:
					"Add information to Results before turning on the tile: a tile needs at least one field to lay out.",
			};
		}
		const assigned = assignTileArrangement(
			unplaced.map((entry) => entry.uuid),
			arrangement,
		);
		for (const [uuid, geometry] of assigned) {
			const column = byUuid.get(uuid);
			if (column === undefined) continue;
			mutations.push(
				...tileCellMutations(moduleUuid, column, cellOf(geometry)),
			);
		}
	} else {
		const occupied: TileCell[] = placed.map((entry) => entry.cell);
		const rows = resultsTileRows(config);
		for (const vacancy of unplaced) {
			const column = byUuid.get(vacancy.uuid);
			if (column === undefined) continue;
			const free = nextFreeTilePlacement(occupied, rows);
			if (free === null) {
				return {
					ok: false,
					reason: `There is no room left on the tile for ${vacancy.label}. Make another field smaller, or hide this one from Results.`,
				};
			}
			occupied.push(free);
			mutations.push(...tileCellMutations(moduleUuid, column, free));
		}
	}

	mutations.push({
		kind: "setCaseListMeta",
		uuid: moduleUuid,
		patch: { tile: {} },
	});
	return { ok: true, mutations };
}

/**
 * Every cell survives the return to rows. An unsorted field hidden on
 * a tile is already absent from List search. Keep it out if adding a
 * hidden row would require a property name the list can't store.
 */
export function planTileLayoutDisable(args: {
	readonly moduleUuid: Uuid;
	readonly config: CaseListConfig;
	readonly choices?: DetailChoiceGuards;
}): TilePlanOutcome {
	const { moduleUuid, config } = args;
	const mutations: Mutation[] = [];
	const leavingList: Column[] = [];
	for (const column of config.columns) {
		if (
			column.visibleInList === false &&
			!column.sort &&
			!column.notOnList &&
			needsVisibleProperty(column)
		) {
			leavingList.push(column);
			mutations.push(
				...columnVisibilityMutations(
					column,
					{ ...column, notOnList: true },
					moduleUuid,
				),
			);
		}
	}
	const positions = planStoredLinkPositions(
		moduleUuid,
		config,
		leavingList,
		args.choices,
	);
	if (positions.disabledReason)
		return { ok: false, reason: positions.disabledReason };
	mutations.push(...positions.mutations);
	mutations.push({
		kind: "setCaseListMeta",
		uuid: moduleUuid,
		patch: { tile: null },
	});
	const rowsConsequence = [
		config.tile?.persistOnForms
			? "Your tile arrangement is kept, and comes back whenever you choose Tile again. The tile will no longer stay on screen once a case is chosen."
			: undefined,
		positions.description,
	]
		.filter(Boolean)
		.join(" ");
	return { ok: true, mutations, rowsConsequence: rowsConsequence || undefined };
}

/**
 * Keep the tile on screen once its case is chosen, or stop doing so.
 *
 * `patch.tile` replaces the layout object wholesale, so this rebuilds it
 * from the current one rather than writing a bare `{ persistOnForms }`.
 * Grouping shares the same layout object and must survive this independent
 * switch, just as this switch survives a grouping edit.
 */
export function planTilePersistOnForms(
	moduleUuid: Uuid,
	persist: boolean,
	current: CaseTileLayout | undefined,
): readonly Mutation[] {
	const { persistOnForms: _cleared, ...rest } = current ?? {};
	return [
		{
			kind: "setCaseListMeta",
			uuid: moduleUuid,
			patch: {
				tile: persist ? { ...rest, persistOnForms: true } : rest,
			},
		},
	];
}

/**
 * Group the tile's cases under a connected case, or stop grouping them.
 *
 * Rebuilt from the current layout for the same reason
 * `planTilePersistOnForms` is: `patch.tile` replaces the layout object
 * wholesale, so a bare `{ grouping }` would silently drop the
 * keep-on-screen switch beside it.
 *
 * Turning grouping OFF removes the slot entirely rather than storing a
 * disabled shape. Grouping is not a setting with an off value on the
 * wire — `Module.has_grouped_tiles` reads the identifier's presence and
 * `<group>` is emitted or it is not — and an app document that carried a
 * dormant one would let an author's stored header depth reappear on a
 * later toggle without them choosing it again.
 */
export function planTileGrouping(
	moduleUuid: Uuid,
	grouping: CaseTileGrouping | undefined,
	current: CaseTileLayout | undefined,
): readonly Mutation[] {
	const { grouping: _cleared, ...rest } = current ?? {};
	return [
		{
			kind: "setCaseListMeta",
			uuid: moduleUuid,
			patch: {
				tile: grouping === undefined ? rest : { ...rest, grouping },
			},
		},
	];
}

/**
 * Rearrange every field on the tile into one preset shape, keeping each
 * cell's alignment, text size, border, and shading. A preset decides
 * where a field sits, never how it looks.
 */
export function planTilePreset(args: {
	readonly moduleUuid: Uuid;
	readonly config: CaseListConfig;
	readonly preset: TilePreset;
}): TilePlanOutcome {
	const { moduleUuid, config, preset } = args;
	const members = tileMemberUuids(config);
	const arrangement = preset.arrange(members.length);
	if (arrangement === null) {
		return {
			ok: false,
			reason: `${preset.label} has no room for ${members.length} ${members.length === 1 ? "field" : "fields"}.`,
		};
	}

	const byUuid = new Map(config.columns.map((column) => [column.uuid, column]));
	const mutations: Mutation[] = [];
	for (const [uuid, geometry] of assignTileArrangement(members, arrangement)) {
		const column = byUuid.get(uuid);
		if (column === undefined) continue;
		const next =
			column.tile === undefined
				? cellOf(geometry)
				: { ...column.tile, ...geometry };
		mutations.push(...tileCellMutations(moduleUuid, column, next));
	}
	return { ok: true, mutations };
}

/** Give one field a place on the tile, in the first free space. */
export function planTilePlaceField(args: {
	readonly moduleUuid: Uuid;
	readonly config: CaseListConfig;
	readonly uuid: Uuid;
}): TilePlanOutcome {
	const { moduleUuid, config, uuid } = args;
	const column = config.columns.find((candidate) => candidate.uuid === uuid);
	if (column === undefined) {
		return {
			ok: false,
			reason:
				"That field is no longer in this case list. Reopen Results to see what it shows now.",
		};
	}
	const occupied = tileMembership(config)
		.placed.filter((entry) => entry.uuid !== uuid)
		.map((entry) => entry.cell);
	const free = nextFreeTilePlacement(occupied, resultsTileRows(config));
	if (free === null) {
		return {
			ok: false,
			reason:
				"There is no room left on the tile. Make another field smaller first.",
		};
	}
	return { ok: true, mutations: tileCellMutations(moduleUuid, column, free) };
}

function cellOf(geometry: TileGeometry): TileCell {
	return tileCell(geometry.x, geometry.y, geometry.width, geometry.height);
}
