// components/builder/case-list-config/canvas/DetailCanvas.tsx
//
// Details is composed directly in the center. It owns an order independent
// from Results, matching CommCare's separate short/long detail arrays while
// keeping that wire vocabulary out of Nova's UI.

"use client";

import { ContentFrame } from "@/components/builder/ContentFrame";
import type { DetailTabGroup } from "@/lib/doc/caseDetailTabMutations";
import { useDeclaredPlatforms } from "@/lib/doc/hooks/useDeclaredPlatforms";
import type {
	CaseListConfig,
	CaseProperty,
	CaseType,
	Column,
	UserProperty,
	Uuid,
} from "@/lib/domain";
import type { CaseFormContextChoice } from "@/lib/domain/caseFormContext";
import { useCanEdit } from "@/lib/session/hooks";
import {
	representedColumnProperties,
	unrepresentedColumnProperties,
} from "../seeds";
import { projectCaseWorkspaceColumns } from "../workspaceProjection";
import type { WorkspaceSelection } from "../workspaceSelection";
import { CaseFormContextEditor } from "./CaseFormContextEditor";
import { CanvasNotice } from "./canvasChrome";
import { DetailTabEditor } from "./DetailTabEditor";
import { DetailTileEditor } from "./DetailTileEditor";
import {
	AddInformationControl,
	DisplayFieldComposer,
} from "./DisplayFieldComposer";

export interface DetailCanvasProps {
	readonly config: CaseListConfig;
	readonly moduleUuid: Uuid;
	readonly caseTypes: readonly CaseType[];
	readonly userProperties: readonly UserProperty[];
	readonly onSaveContext: (
		choice: CaseFormContextChoice | null,
	) => string | undefined;
	readonly onSaveTile: (
		tile: NonNullable<CaseListConfig["detailTile"]> | null,
	) => string | undefined;
	readonly onSaveTabs: (tabs: readonly DetailTabGroup[]) => string | undefined;
	readonly caseType: CaseType | undefined;
	readonly brokenColumns: ReadonlySet<string>;
	readonly selection: WorkspaceSelection | null;
	readonly onSelect: (next: WorkspaceSelection) => void;
	readonly onAddDetailField: (property: CaseProperty) => void;
	readonly onAddCalculated: () => void;
	readonly addDisabledReason: string | undefined;
	readonly onMoveColumn: (uuid: Column["uuid"], toIndex: number) => void;
	readonly onShowColumn: (column: Column) => void;
}

export function DetailCanvas({
	config,
	onSaveContext,
	onSaveTile,
	onSaveTabs,
	moduleUuid,
	caseTypes,
	userProperties,
	caseType,
	brokenColumns,
	selection,
	onSelect,
	onAddDetailField,
	onAddCalculated,
	addDisabledReason,
	onMoveColumn,
	onShowColumn,
}: DetailCanvasProps) {
	const canEdit = useCanEdit();
	const projection = projectCaseWorkspaceColumns(config);
	// A new Details-only field is carried as a hidden raw field on a list
	// without a tile.
	const context = {
		platforms: useDeclaredPlatforms(),
		needsRawField: config.tile === undefined,
	};
	const availableProperties = unrepresentedColumnProperties(
		config,
		caseType,
		context,
	);
	const repeatableProperties = representedColumnProperties(
		config,
		caseType,
		context,
	);
	const selectedColumnUuid =
		selection?.type === "column" ? selection.uuid : null;

	return (
		<ContentFrame width="3xl" className="px-6 pb-24 pt-8">
			<div data-case-detail-layout>
				<header className="mb-9">
					<h1 className="font-display text-2xl font-semibold tracking-tighter text-nova-text">
						Details
					</h1>
					<p className="mt-2 max-w-2xl text-[14px] leading-relaxed text-nova-text-muted">
						{canEdit
							? "Choose what people see after opening a case"
							: "People can review more information here after opening a case"}
					</p>
				</header>

				<CaseFormContextEditor
					moduleUuid={moduleUuid}
					config={config}
					currentCaseType={caseType?.name ?? ""}
					caseTypes={caseTypes}
					userProperties={userProperties}
					canEdit={canEdit}
					onSave={onSaveContext}
				/>
				<DetailTabEditor
					moduleUuid={moduleUuid}
					caseTypes={caseTypes}
					currentCaseType={caseType?.name ?? ""}
					userProperties={userProperties}
					config={config}
					columns={projection.detailVisible}
					canEdit={canEdit}
					onSave={onSaveTabs}
				/>
				<DetailTileEditor
					moduleUuid={moduleUuid}
					config={config}
					canEdit={canEdit}
					columns={projection.detailVisible}
					onSave={onSaveTile}
				/>
				<section aria-labelledby="details-information-heading">
					<div className="mb-4">
						<h2
							id="details-information-heading"
							className="font-display tracking-tighter text-[17px] font-semibold text-nova-text"
						>
							Information shown
						</h2>
						<p className="mt-1 text-[13px] leading-relaxed text-nova-text-muted">
							{canEdit
								? "Drag to reorder. Select an item to change its label or appearance."
								: "People see this information after opening a case"}
						</p>
					</div>

					{projection.detailVisible.length === 0 ? (
						<div className="overflow-hidden rounded-xl border border-dashed border-nova-border-bright">
							<CanvasNotice tone="muted" title="Details are optional">
								{canEdit
									? "Add information when people need more context after choosing a case"
									: "People see no extra information after choosing a case"}
							</CanvasNotice>
						</div>
					) : (
						<DisplayFieldComposer
							columns={projection.detailVisible}
							surface="detail"
							selectedUuid={selectedColumnUuid}
							brokenColumns={brokenColumns}
							onSelect={(column) =>
								onSelect({ type: "column", uuid: column.uuid })
							}
							onMove={onMoveColumn}
						/>
					)}

					<div className="pt-3">
						<AddInformationControl
							surface="detail"
							columns={projection.detailHidden}
							properties={availableProperties}
							repeatableProperties={repeatableProperties}
							brokenColumns={brokenColumns}
							onShow={onShowColumn}
							onCreate={onAddDetailField}
							onCreateCalculated={onAddCalculated}
							createDisabledReason={addDisabledReason}
						/>
					</div>
				</section>
			</div>
		</ContentFrame>
	);
}
