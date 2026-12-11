// components/preview/shared/CaseTileGroup.tsx
//
// One GROUP drawn as a card: the tile's header rows once, from the first
// case the card holds, which under the list filter is the group's first
// match, then the tile's body rows once for every case the card holds.
// The geometry is `CaseTile`'s — this file owns only the stacking, so a
// grouped list and a flat list can never disagree about what a tile
// looks like.
//
// The shape is `commcare-hq/corehq/apps/cloudcare/templates/cloudcare/partials/case_list/tile_grouped_item.html`:
// a header grid, then a run of body grids, all sharing one grid style.
// The card is ONE target. That is not a simplification: Web Apps clones
// the group's models and removes every non-first one from the rendered
// collection
// (`…/formplayer/menus/views.js::CaseTileGroupedListView.initialize`),
// so only the first case's child view survives to carry the click, and
// the body rows the template draws have no id, no checkbox, and no
// handler of their own. A worker who taps anywhere in a group opens its
// first case, and Nova shows exactly that rather than inventing a
// per-row selection the device does not have. The heading is drawn from
// that same case, `rows[0]`, so a heading and a choice cannot name two
// cases: under the list's filter the card holds only the matches, and its
// first case is its first match, as the client's one model is.
//
// Running as Android the list is flat (`lib/preview/platform.ts`,
// `tileGrouping`): commcare-android reads no group, so every case is a
// group of its own with no header rows (`splitTileGridByGroupHeader`), and
// this card draws that one case's whole tile with no header above it.

"use client";

import {
	type CaseProperty,
	groupedTileHeaderForBodyColumn,
} from "@/lib/domain";
import type { GroupedTileProjection } from "@/lib/preview/caseTileGrouping";
import type { TileResultsColumn } from "@/lib/preview/caseTileRendering";
import type { ColumnDisplayContext } from "@/lib/preview/columnDisplay";
import type { CaseRowWithCalculated } from "@/lib/preview/engine/caseDataBindingTypes";
import { CaseTile } from "./CaseTile";

export function CaseTileGroup({
	projection,
	columns,
	rows,
	caseProperties,
	displayContext,
	groupCaseId,
	className,
}: {
	readonly projection: GroupedTileProjection;
	/** The columns the tile carries, in the order the projection placed them. */
	readonly columns: readonly TileResultsColumn[];
	/** The card's cases, in the order the list sorted them. The first draws
	 *  the header and is the case choosing the card chooses. */
	readonly rows: readonly [CaseRowWithCalculated, ...CaseRowWithCalculated[]];
	readonly caseProperties: readonly CaseProperty[];
	readonly displayContext: ColumnDisplayContext;
	readonly groupCaseId?: string;
	readonly className?: string;
}) {
	const action = displayContext.listIconAction;
	const headerAction = action && { ...action, groupCaseId: groupCaseId ?? "" };
	const bodyAction = headerAction && {
		...headerAction,
		// Web Apps tests for .group-rows, while the body template uses
		// .group-row. The event reads the header action at the body's physical
		// position and sends the group key, including for a later member.
		targetColumn: (
			column: Parameters<
				NonNullable<ColumnDisplayContext["listIconAction"]>["run"]
			>[0],
		) => {
			const header = groupedTileHeaderForBodyColumn(
				projection.header.cells.map(({ columnUuid }) => columnUuid),
				projection.body.cells.map(({ columnUuid }) => columnUuid),
				column.uuid,
			);
			const target = columns.find(
				(placed) => placed.column.uuid === header,
			)?.column;
			return target?.kind === "image-map" && target.entryPointUuid
				? target
				: undefined;
		},
	};
	return (
		/* The group is one box covering the whole row, so it carries
		 * `CaseTile`'s pass-through rule at ITS root for the same reason the
		 * tile carries it at the grid: the wrappers that stack a header over a
		 * run of body rows are hit-testable boxes, and a hit-testable box over
		 * the row's stretched action swallows every tap meant for it — a
		 * worker chooses a group and nothing happens. The authored cell
		 * controls each `CaseTile` re-enables (`[&_a]` / `[&_button]` at
		 * `pointer-events-auto`) still win, because a descendant opting back in
		 * overrides an ancestor opting out. */
		<div
			data-case-tile-group=""
			className={`pointer-events-none ${className ?? ""}`}
		>
			{projection.header.cells.length > 0 ? (
				<div data-case-tile-group-header="">
					<CaseTile
						projection={projection.header}
						columns={columns}
						row={rows[0]}
						caseProperties={caseProperties}
						displayContext={{ ...displayContext, listIconAction: headerAction }}
						surface="results"
					/>
				</div>
			) : null}
			{/* Every case in the group repeats the body rows, the first one
			 *  included: the surviving child view draws its own body row
			 *  alongside the header it also drew
			 *  (`views.js::CaseTileGroupedView.getIndexedRowDataList` walks the
			 *  whole `groupModelsList`). */}
			{projection.body.cells.length > 0 && (
				<div
					data-case-tile-group-rows=""
					className={`flex flex-col gap-1 ${projection.header.cells.length > 0 ? "mt-1" : ""}`}
				>
					{rows.map((row) => (
						<CaseTile
							key={row.case_id}
							projection={projection.body}
							groupedBody
							columns={columns}
							row={row}
							caseProperties={caseProperties}
							displayContext={{ ...displayContext, listIconAction: bodyAction }}
							surface="results"
						/>
					))}
				</div>
			)}
		</div>
	);
}
