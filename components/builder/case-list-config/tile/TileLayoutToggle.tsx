// components/builder/case-list-config/tile/TileLayoutToggle.tsx
//
// The Results arrangement switch. It sits beside the "Information shown"
// heading rather than in Module settings because it changes the
// composition surface directly underneath it: the same reason row order
// is dragged on the canvas and never set from a panel. Module settings
// stays the home for the module's menu appearance, and it isn't even
// reachable from this workspace on a module that has forms.

"use client";

import { Icon } from "@iconify/react/offline";
import tablerLayoutGrid from "@iconify-icons/tabler/layout-grid";
import tablerLayoutRows from "@iconify-icons/tabler/layout-rows";
import { useId, useRef, useState } from "react";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/shadcn/alert-dialog";
import { SimpleTooltip } from "@/components/shadcn/tooltip";
import { selectableSegmentCls } from "@/lib/styles";

export type CaseListArrangement = "rows" | "tile";

export function TileLayoutToggle({
	value,
	disabledReason,
	rowsConsequence,
	onChange,
}: {
	readonly value: CaseListArrangement;
	/** The unavailable alternative remains visible with its recovery. */
	readonly disabledReason: string | undefined;
	/** Confirm any change to a tile setting or a saved Details position. */
	readonly rowsConsequence: string | undefined;
	readonly onChange: (next: CaseListArrangement) => void;
}) {
	const legendId = useId();
	const reasonId = useId();
	const rowsRef = useRef<HTMLButtonElement>(null);
	const [confirmingRows, setConfirmingRows] = useState(false);
	const rowsBlocked = value === "tile" ? disabledReason : undefined;
	const tileBlocked = value === "rows" ? disabledReason : undefined;

	return (
		<div className="min-w-0">
			<fieldset
				className="m-0 flex gap-1 rounded-lg border border-white/[0.06] bg-nova-deep/50 p-1"
				aria-describedby={disabledReason === undefined ? undefined : reasonId}
			>
				<legend id={legendId} className="sr-only">
					How Results arranges its information
				</legend>
				<ArrangementOption
					ref={rowsRef}
					label="Rows"
					icon={tablerLayoutRows}
					active={value === "rows"}
					hint={
						rowsBlocked ?? "One line per field. Your tile arrangement is kept."
					}
					disabled={rowsBlocked !== undefined}
					onClick={() => {
						if (rowsConsequence !== undefined) {
							setConfirmingRows(true);
							return;
						}
						onChange("rows");
					}}
				/>
				<ArrangementOption
					label="Tile"
					icon={tablerLayoutGrid}
					active={value === "tile"}
					hint={
						tileBlocked ??
						"Lay the fields out on a grid, the way a worker sees them"
					}
					disabled={tileBlocked !== undefined}
					onClick={() => onChange("tile")}
				/>
			</fieldset>
			{disabledReason !== undefined && (
				<p
					id={reasonId}
					className="mt-2 max-w-xs text-[13px] leading-relaxed text-nova-text-muted"
				>
					{disabledReason}
				</p>
			)}
			<AlertDialog open={confirmingRows} onOpenChange={setConfirmingRows}>
				<AlertDialogContent finalFocus={rowsRef} className="text-left">
					<AlertDialogHeader>
						<AlertDialogTitle className="font-display tracking-tighter">
							Show Results as rows?
						</AlertDialogTitle>
						<AlertDialogDescription>
							{rowsBlocked ?? rowsConsequence}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							disabled={rowsBlocked !== undefined}
							onClick={() => {
								setConfirmingRows(false);
								onChange("rows");
							}}
						>
							Show rows
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}

function ArrangementOption({
	ref,
	label,
	icon,
	active,
	hint,
	disabled = false,
	onClick,
}: {
	readonly ref?: React.Ref<HTMLButtonElement>;
	readonly label: string;
	readonly icon: Parameters<typeof Icon>[0]["icon"];
	readonly active: boolean;
	readonly hint: string;
	readonly disabled?: boolean;
	readonly onClick: () => void;
}) {
	return (
		<SimpleTooltip content={hint}>
			<button
				ref={ref}
				type="button"
				onClick={onClick}
				disabled={disabled}
				aria-pressed={active}
				className={selectableSegmentCls(active)}
			>
				<Icon icon={icon} width="15" height="15" />
				{label}
			</button>
		</SimpleTooltip>
	);
}
