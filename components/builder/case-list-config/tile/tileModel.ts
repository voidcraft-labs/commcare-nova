// components/builder/case-list-config/tile/tileModel.ts
//
// The pure placement model behind the tile layout editor. Every gesture:
// a pointer drag, an arrow key, a typed number, a preset, resolves to
// the same verdict here: one placement, or one refusal stated in the
// author's words. The editor never lands a refused placement, which is
// what keeps the `CASE_LIST_TILE_*` validator findings unreachable from
// the canvas.
//
// One rule the surrounding UI reads off this file: **the tile lays out
// exactly the fields Results shows.** A column hidden from Results needs
// no square whether or not it drives the default order. An ordering one
// still reaches the wire, as a sort row with no stored column, for which
// CommCare appends its reserved zero-width carrier, which draws nothing;
// a calculated one, or one over `case_id`, has no such spelling and the
// gate refuses it (`CASE_TILE_HIDDEN_CALCULATED_SORT`). A hidden column
// with no ordering role reaches the short detail not at all, so the
// list's search matches a hidden column only through that carrier.
// Either way its stored cell is inert, kept so that showing the column
// again restores the place the author drew. `tileShowsColumn` is the one
// place that decision lives.

import {
	type CaseListConfig,
	type CaseTileGrouping,
	type Column,
	columnOnList,
	orderedColumns,
	resultsTileFieldCount,
	TILE_GRID_COLUMNS,
	type TileCell,
	tileCell,
	tileCellBottomEdge,
	tileCellRightEdge,
	tileCellsOverlap,
	tileRowLimit,
	type Uuid,
} from "@/lib/domain";
import type { Platform } from "@/lib/domain/platforms";
import {
	firstFreeTilePlacement,
	nextFreeTilePlacement,
} from "@/lib/domain/tilePlacement";
import { columnLabel } from "../canvas/ColumnInventory";
import {
	LIST_SEARCH_OFF_LINE,
	needsVisibleProperty,
} from "../workspaceProjection";

/** One column the tile lays out, with the place it currently holds. */
export interface TilePlacement {
	readonly uuid: Uuid;
	readonly label: string;
	readonly cell: TileCell;
}

/** A column the tile must lay out that has no place yet. */
export interface TileVacancy {
	readonly uuid: Uuid;
	readonly label: string;
}

/** The tile's membership, split by whether each member has a place. */
export interface TileMembership {
	readonly placed: readonly TilePlacement[];
	readonly unplaced: readonly TileVacancy[];
}

/** Just the four coordinates: what a gesture changes. Presentation
 *  slots travel with the cell they already sit on. */
export interface TileGeometry {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export type TilePlacementVerdict =
	| { readonly ok: true; readonly cell: TileCell }
	| { readonly ok: false; readonly reason: string };

/**
 * Whether the tile lays this column out: that is, whether a worker sees
 * it. A column hidden from Results draws nothing on a tile whether or
 * not it still orders the list, so it needs no square.
 */
export function tileShowsColumn(column: Column): boolean {
	return column.visibleInList !== false;
}

/** What a column hidden from Results is, in a list with no tile: still a
 *  field of the list, so its search matches the column's value. */
export const HIDDEN_FROM_RESULTS_LINE =
	"Hidden from Results. The list's search still matches it.";

/** What a column hidden from Results with no order rule is, in a tile
 *  list: no field of the tile, so its search can't match the value yet. */
export const NOT_ON_TILE_LINE =
	"Not on the tile. The list's search doesn't match it yet.";

/**
 * The line that says what hiding a column from Results means for the
 * list's search, or `undefined` for a column on Results and for an
 * ordering column in a tile list, whose search matches it through its
 * carrier like any shown field.
 */
export function hiddenFromResultsLine(
	column: Column,
	tiled: boolean,
): string | undefined {
	if (column.visibleInList !== false) return undefined;
	if (!tiled) {
		/* A column that is not on the list says what its List search matches
		 * this switch says when it is off. */
		if (columnOnList(column)) return HIDDEN_FROM_RESULTS_LINE;
		return column.visibleInDetail === false
			? "Hidden from Results and Details. List search doesn't match it."
			: LIST_SEARCH_OFF_LINE;
	}
	return column.sort === undefined ? NOT_ON_TILE_LINE : undefined;
}

/**
 * The line under a tile's grouping that says what a worker meets on
 * Android, naming the connection it groups by, or `null` where the list
 * groups nothing or the app doesn't run on Android. HQ's build gives every form that loads a case in a
 * grouped list a datum of the case's connected case ids; for a case with
 * no such connection its value is empty, and CommCare's reader of a form
 * left incomplete splits the saved session on spaces and reads one token
 * past the end of it
 * (`commcare-core/src/main/java/org/commcare/session/SessionDescriptorUtil.java::loadSessionFromDescriptor`,
 * as `commcare-android/app/src/org/commcare/models/AndroidSessionWrapper.java::loadFromStateDescription`
 * calls it). An app made in CommCare HQ with grouped tiles stops the same
 * way.
 */
export function groupingReopenNotice(
	grouping: CaseTileGrouping | undefined,
	platforms: readonly Platform[],
): string | null {
	if (grouping === undefined || !platforms.includes("android")) return null;
	return `On Android, a form left unfinished for a case with no ${grouping.identifier} connection can't be opened again: CommCare stops when the worker picks it from incomplete forms. Apps built in CommCare HQ with grouped tiles do the same.`;
}

/**
 * The rows a Results tile has: one for each field it shows, at least six
 * (`lib/domain/modules.ts::tileRowLimit`, the rows CommCare HQ's Case
 * List page keeps). Every gesture is held to it, and the canvas draws it.
 */
export function resultsTileRows(
	config: Pick<CaseListConfig, "columns">,
): number {
	return tileRowLimit(resultsTileFieldCount(config));
}

/** The rows the tile has once `column` shows on it: a field joining the
 *  tile adds a row to a tile of six fields or more. */
export function resultsTileRowsWith(
	config: Pick<CaseListConfig, "columns">,
	column: Column,
): number {
	const joined = { ...column, visibleInList: true } as Column;
	const present = config.columns.some((each) => each.uuid === column.uuid);
	return resultsTileRows({
		columns: present
			? config.columns.map((each) =>
					each.uuid === column.uuid ? joined : each,
				)
			: [...config.columns, joined],
	});
}

/**
 * The tile's membership in Results order: the same sequence the short
 * detail emits its fields in.
 */
export function tileMembership(config: CaseListConfig): TileMembership {
	const placed: TilePlacement[] = [];
	const unplaced: TileVacancy[] = [];
	for (const column of orderedColumns(config, "list")) {
		if (!tileShowsColumn(column)) continue;
		const label = columnLabel(column);
		if (column.tile === undefined) {
			unplaced.push({ uuid: column.uuid, label });
			continue;
		}
		placed.push({ uuid: column.uuid, label, cell: column.tile });
	}
	return { placed, unplaced };
}

/**
 * Every member of the tile, placed or not, in Results order, the
 * sequence a preset arranges against.
 */
export function tileMemberUuids(config: CaseListConfig): readonly Uuid[] {
	return orderedColumns(config, "list")
		.filter(tileShowsColumn)
		.map((column) => column.uuid);
}

/**
 * The accessible name of one cell: the field and the squares it holds,
 * so a screen reader announces a move as a change of place rather than
 * an unexplained focus event.
 */
export function describeTileCell(label: string, cell: TileCell): string {
	const firstColumn = cell.x + 1;
	const firstRow = cell.y + 1;
	const columns =
		cell.width === 1
			? `column ${firstColumn}`
			: `columns ${firstColumn} to ${firstColumn + cell.width - 1}`;
	const rows =
		cell.height === 1
			? `row ${firstRow}`
			: `rows ${firstRow} to ${firstRow + cell.height - 1}`;
	return `${label}, ${columns}, ${rows}`;
}

/** The place a cell holds, in the words the inspector and canvas use. */
export function describeTilePlace(cell: TileCell): string {
	const firstColumn = cell.x + 1;
	const firstRow = cell.y + 1;
	const columns =
		cell.width === 1
			? `column ${firstColumn}`
			: `columns ${firstColumn} to ${firstColumn + cell.width - 1}`;
	const rows =
		cell.height === 1
			? `row ${firstRow}`
			: `rows ${firstRow} to ${firstRow + cell.height - 1}`;
	return `${columns}, ${rows}`;
}

/**
 * Adjudicate one candidate placement against the rest of the tile.
 *
 * `others` is every OTHER member's placement; the moving field is never
 * compared against itself. The refusal is the whole explanation a
 * gesture surfaces: the canvas and the numeric inputs both show it
 * verbatim rather than composing their own.
 */
export function evaluateTilePlacement(args: {
	readonly label: string;
	readonly candidate: TileGeometry;
	readonly others: readonly TilePlacement[];
	/** The tile's rows (`resultsTileRows`). */
	readonly rows: number;
}): TilePlacementVerdict {
	const { label, candidate, others, rows } = args;

	if (candidate.width < 1) {
		return {
			ok: false,
			reason: `${label} has to be at least one column wide.`,
		};
	}
	if (candidate.height < 1) {
		return {
			ok: false,
			reason: `${label} has to be at least one row tall.`,
		};
	}
	if (candidate.x < 0) {
		return {
			ok: false,
			reason: `${label} would start before column 1. A tile starts at column 1.`,
		};
	}
	if (candidate.y < 0) {
		return {
			ok: false,
			reason: `${label} would start before row 1. A tile starts at row 1.`,
		};
	}

	const cell = tileCell(
		candidate.x,
		candidate.y,
		candidate.width,
		candidate.height,
	);
	const right = tileCellRightEdge(cell);
	if (right > TILE_GRID_COLUMNS) {
		return {
			ok: false,
			reason: `${label} would reach column ${right}, past the right edge. A tile is ${TILE_GRID_COLUMNS} columns wide, so a field has to end by column ${TILE_GRID_COLUMNS}.`,
		};
	}
	const bottom = tileCellBottomEdge(cell);
	if (bottom > rows) {
		return {
			ok: false,
			reason: `${label} would reach row ${bottom}, past the bottom edge. This tile has ${rows} rows, one for each field it shows and at least six, so a field has to end by row ${rows}.`,
		};
	}

	for (const other of others) {
		if (!tileCellsOverlap(cell, other.cell)) continue;
		return {
			ok: false,
			reason: `${label} would sit on top of ${other.label}. Two fields can't share a square on a tile: one would be drawn over the other.`,
		};
	}

	return { ok: true, cell };
}

/**
 * A cell at a new geometry. The presentation slots a cell already carries
 * travel with it; a column with no cell yet takes `tileCell()`'s.
 */
function withGeometry(
	base: TileCell | undefined,
	geometry: TileGeometry,
): TileCell {
	const { x, y, width, height } = geometry;
	return base === undefined
		? tileCell(x, y, width, height)
		: { ...base, x, y, width, height };
}

/**
 * Move or resize one member to an absolute geometry, keeping every
 * presentation slot the cell already carries. Presentation is not a
 * placement decision, so no gesture on the grid may drop it.
 */
export function planTilePlacement(
	placed: readonly TilePlacement[],
	uuid: Uuid,
	geometry: TileGeometry,
	rows: number,
): TilePlacementVerdict {
	const target = placed.find((entry) => entry.uuid === uuid);
	if (target === undefined) {
		return {
			ok: false,
			reason:
				"That field is no longer on this tile. Reopen the case list to see its current layout.",
		};
	}
	const verdict = evaluateTilePlacement({
		label: target.label,
		candidate: geometry,
		others: placed.filter((entry) => entry.uuid !== uuid),
		rows,
	});
	if (!verdict.ok) return verdict;
	return { ok: true, cell: withGeometry(target.cell, verdict.cell) };
}

/**
 * Adjudicate a placement for ANY column, member or not.
 *
 * The numeric controls reach cells the grid cannot draw: a saved place
 * on a field currently hidden from Results, or on any field while the
 * case list is showing rows, so they cannot go through the member list
 * the way a drag does. Everything else is identical: the same bounds,
 * the same overlap check against the tile's members, the same words.
 */
export function planColumnTilePlacement(args: {
	readonly config: CaseListConfig;
	readonly column: Column;
	readonly geometry: TileGeometry;
	/** The tile's rows where `config` is a slice of a larger screen. */
	readonly rows?: number;
}): TilePlacementVerdict {
	const { config, column, geometry } = args;
	const verdict = evaluateTilePlacement({
		label: columnLabel(column),
		candidate: geometry,
		others: tileMembership(config).placed.filter(
			(entry) => entry.uuid !== column.uuid,
		),
		rows: args.rows ?? resultsTileRows(config),
	});
	if (!verdict.ok) return verdict;
	return { ok: true, cell: withGeometry(column.tile, verdict.cell) };
}

/** Shift one member by whole squares. */
export function planTileMove(
	placed: readonly TilePlacement[],
	uuid: Uuid,
	deltaColumns: number,
	deltaRows: number,
	rows: number,
): TilePlacementVerdict {
	const target = placed.find((entry) => entry.uuid === uuid);
	if (target === undefined)
		return planTilePlacement(placed, uuid, ZERO_GEOMETRY, rows);
	return planTilePlacement(
		placed,
		uuid,
		{
			x: target.cell.x + deltaColumns,
			y: target.cell.y + deltaRows,
			width: target.cell.width,
			height: target.cell.height,
		},
		rows,
	);
}

/** Grow or shrink one member at its right and bottom edges. */
export function planTileResize(
	placed: readonly TilePlacement[],
	uuid: Uuid,
	deltaWidth: number,
	deltaHeight: number,
	rows: number,
): TilePlacementVerdict {
	const target = placed.find((entry) => entry.uuid === uuid);
	if (target === undefined)
		return planTilePlacement(placed, uuid, ZERO_GEOMETRY, rows);
	return planTilePlacement(
		placed,
		uuid,
		{
			x: target.cell.x,
			y: target.cell.y,
			width: target.cell.width + deltaWidth,
			height: target.cell.height + deltaHeight,
		},
		rows,
	);
}

const ZERO_GEOMETRY: TileGeometry = { x: 0, y: 0, width: 1, height: 1 };

// ── Keyboard ──────────────────────────────────────────────────────

export type TileKeyboardGesture =
	| {
			readonly kind: "move";
			readonly deltaColumns: number;
			readonly deltaRows: number;
	  }
	| {
			readonly kind: "resize";
			readonly deltaWidth: number;
			readonly deltaHeight: number;
	  };

/**
 * The keyboard equivalent of dragging a cell: an arrow key moves it one
 * square, and Shift with an arrow key moves the edge the arrow points
 * at: right and down grow the field, left and up shrink it.
 *
 * Returns `null` for every other key so the grid never swallows Tab,
 * Escape, or activation keys.
 */
export function tileKeyboardGesture(
	key: string,
	shiftKey: boolean,
): TileKeyboardGesture | null {
	switch (key) {
		case "ArrowLeft":
			return shiftKey
				? { kind: "resize", deltaWidth: -1, deltaHeight: 0 }
				: { kind: "move", deltaColumns: -1, deltaRows: 0 };
		case "ArrowRight":
			return shiftKey
				? { kind: "resize", deltaWidth: 1, deltaHeight: 0 }
				: { kind: "move", deltaColumns: 1, deltaRows: 0 };
		case "ArrowUp":
			return shiftKey
				? { kind: "resize", deltaWidth: 0, deltaHeight: -1 }
				: { kind: "move", deltaColumns: 0, deltaRows: -1 };
		case "ArrowDown":
			return shiftKey
				? { kind: "resize", deltaWidth: 0, deltaHeight: 1 }
				: { kind: "move", deltaColumns: 0, deltaRows: 1 };
		default:
			return null;
	}
}

/** Apply one keyboard gesture through the same adjudication a drag uses. */
export function planTileKeyboardGesture(
	placed: readonly TilePlacement[],
	uuid: Uuid,
	gesture: TileKeyboardGesture,
	rows: number,
): TilePlacementVerdict {
	return gesture.kind === "move"
		? planTileMove(placed, uuid, gesture.deltaColumns, gesture.deltaRows, rows)
		: planTileResize(
				placed,
				uuid,
				gesture.deltaWidth,
				gesture.deltaHeight,
				rows,
			);
}

// ── Free space ────────────────────────────────────────────────────

export {
	firstFreeTilePlacement,
	nextFreeTilePlacement,
} from "@/lib/domain/tilePlacement";

/** A field can change its source while its saved grid cell is inactive.
 * Search Only needs the stored property, even for a link or choice label. */
export function savedSearchOnlyConflict(column: Column): boolean {
	return column.tile?.androidOnly === true && needsVisibleProperty(column);
}

/** Image and text pairs use their own format settings, not the saved grid. */
export function tileRevealDisabledReason(
	column: Column,
	tile: CaseListConfig["tile"],
): string | undefined {
	if (tile && !tile.namedSlots && savedSearchOnlyConflict(column))
		return "Search Only format can’t use this property name. You can switch to Rows and add this field back there.";
}

/**
 * The place a column takes when it joins the tile: showing a field the
 * tile had hidden, or adding a new one.
 *
 * A saved cell is honored only while it still WORKS. A column hidden
 * from Results leaves the tile's membership, so its square is free for
 * anything else to take; handing that cell straight back would land the
 * column on top of whatever moved in and refuse the author's own reveal
 * at the commit gate, with no way to repair it from the panel the
 * refusal opens. So a saved cell that no longer fits falls back to free
 * space: at the size the author chose, if that size fits anywhere.
 *
 * A full tile or an incompatible saved format leaves no placement. Keep
 * the saved cell intact and explain the refusal where the field is added.
 */
export function placementForJoiningTile(
	config: CaseListConfig,
	column: Column,
): TileCell | null {
	if (tileRevealDisabledReason(column, config.tile)) return null;
	const others = tileMembership(config).placed.filter(
		(entry) => entry.uuid !== column.uuid,
	);
	const rows = resultsTileRowsWith(config, column);
	const saved = column.tile;
	if (
		saved !== undefined &&
		evaluateTilePlacement({
			label: columnLabel(column),
			candidate: saved,
			others,
			rows,
		}).ok
	) {
		return saved;
	}
	const occupied = others.map((entry) => entry.cell);
	const atSavedSize =
		saved === undefined
			? null
			: firstFreeTilePlacement(occupied, saved.width, saved.height, rows);
	// A smaller gap changes the geometry, never the saved Search Only format.
	const free = atSavedSize ?? nextFreeTilePlacement(occupied, rows);
	return saved && free ? withGeometry(saved, free) : free;
}

// ── Findings ──────────────────────────────────────────────────────

export type TileIssueKind = "out-of-grid" | "overlap" | "not-placed";

/** One tile problem, addressed to the field it belongs to. */
export interface TileIssue {
	readonly uuid: Uuid;
	readonly kind: TileIssueKind;
	readonly message: string;
}

/**
 * Every tile problem in one config, in the workspace's voice.
 *
 * This mirrors `lib/commcare/validator/rules/case-list/caseTileLayout.ts`
 * exactly: geometry is checked on every stored cell whether or not the
 * layout is on (so switching the tile back on is always accepted), while
 * coverage is checked only while it is on (it is a statement about what
 * the Results detail emits).
 */
export function tileLayoutIssues(config: CaseListConfig): readonly TileIssue[] {
	const issues: TileIssue[] = [];
	const columns = orderedColumns(config, "list");
	const rows = resultsTileRows(config);

	for (const column of columns) {
		const cell = column.tile;
		if (cell === undefined) continue;
		const right = tileCellRightEdge(cell);
		const bottom = tileCellBottomEdge(cell);
		if (right <= TILE_GRID_COLUMNS && bottom <= rows) continue;
		const overflow =
			right > TILE_GRID_COLUMNS && bottom > rows
				? `column ${right} and row ${bottom}`
				: right > TILE_GRID_COLUMNS
					? `column ${right}`
					: `row ${bottom}`;
		issues.push({
			uuid: column.uuid,
			kind: "out-of-grid",
			message: `${columnLabel(column)} runs past the edge of the tile: it reaches ${overflow}, and this tile is ${TILE_GRID_COLUMNS} columns wide and ${rows} rows tall: a row for each field it shows, and at least six. Move it back, or make it smaller.`,
		});
	}

	// Overlap is a Results-visible question, exactly as the validator has
	// it: a hidden field's stored cell draws nothing, so two of them on one
	// square is not something a worker can see. Showing one of them is the
	// moment the conflict becomes the author's to fix.
	// Scanned in the Results sequence, like the geometry pass above: the pair in
	// the message reads left-to-right the way the author sees them, and the
	// issue list comes back in the order the fields are laid out.
	const visible = columns.filter(
		(column) => column.tile !== undefined && tileShowsColumn(column),
	);
	for (let a = 0; a < visible.length; a++) {
		for (let b = a + 1; b < visible.length; b++) {
			const first = visible[a];
			const second = visible[b];
			if (first === undefined || second === undefined) continue;
			const firstCell = first.tile;
			const secondCell = second.tile;
			if (firstCell === undefined || secondCell === undefined) continue;
			if (!tileCellsOverlap(firstCell, secondCell)) continue;
			const message = `${columnLabel(first)} and ${columnLabel(second)} cover the same squares. Move or resize one of them.`;
			issues.push({ uuid: first.uuid, kind: "overlap", message });
			issues.push({ uuid: second.uuid, kind: "overlap", message });
		}
	}

	if (config.tile === undefined) return issues;

	for (const column of columns) {
		if (column.tile !== undefined) continue;
		if (!tileShowsColumn(column)) continue;
		issues.push({
			uuid: column.uuid,
			kind: "not-placed",
			message: `${columnLabel(column)} is shown in Results but has no place on the tile. Give it a place, or hide it from Results.`,
		});
	}

	return issues;
}

/** The per-column index the canvas and inspector read. */
export function tileIssuesByColumn(
	issues: readonly TileIssue[],
): ReadonlyMap<Uuid, readonly string[]> {
	const byColumn = new Map<Uuid, string[]>();
	for (const issue of issues) {
		const existing = byColumn.get(issue.uuid);
		if (existing === undefined) byColumn.set(issue.uuid, [issue.message]);
		else if (!existing.includes(issue.message)) existing.push(issue.message);
	}
	return byColumn;
}
