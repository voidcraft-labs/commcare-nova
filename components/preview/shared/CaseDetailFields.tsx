"use client";

import { useState } from "react";
import {
	renderCalculatedDetailCell,
	renderColumnCell,
} from "@/components/builder/case-list-config/columnCellRenderer";
import { useLocalizedValues } from "@/components/builder/localization/BuilderLocalizationProvider";
import { Button } from "@/components/shadcn/button";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/shadcn/tabs";
import { useAuth } from "@/lib/auth/hooks/useAuth";
import type { BlueprintDoc, CaseListConfig, Column, Uuid } from "@/lib/domain";
import type { DetailTab } from "@/lib/domain/detailTabSchema";
import { availableDetailTabs } from "@/lib/domain/detailTabs";
import { caseColumnLabel } from "@/lib/preview/caseColumnLabel";
import { projectTileGrid } from "@/lib/preview/caseTileLayout";
import type { ColumnDisplayContext } from "@/lib/preview/columnDisplay";
import type { CaseRowWithCalculated } from "@/lib/preview/engine/caseDataBindingTypes";
import { useCaseData } from "@/lib/preview/hooks/useCaseDataBinding";
import { workerDetailTabTitle } from "@/lib/preview/workerModule";
import { usePreviewPlatformRules } from "@/lib/session/hooks";
import { CaseTile } from "./CaseTile";
import { PreviewDataRefusalPanel } from "./PreviewDataRefusal";
import { useColumnDisplayContext } from "./useColumnDisplayContext";
import { WorkerText } from "./WorkerText";

type DetailRead = Omit<
	Parameters<typeof useCaseData>[0],
	"caseId" | "detailPage"
> & {
	readonly blueprint: BlueprintDoc;
	readonly moduleUuid: Uuid;
};

export function CaseDetailFields({
	config,
	columns: detailColumns,
	row: displayedOpenCase,
	displayContext: columnDisplayContext,
	search = false,
	recordRead,
}: {
	config: CaseListConfig | undefined;
	columns: readonly Column[];
	row: CaseRowWithCalculated;
	displayContext: ColumnDisplayContext;
	search?: boolean;
	recordRead?: DetailRead;
}) {
	const platformRules = usePreviewPlatformRules();
	const localizedValues = useLocalizedValues();
	const detailSpans = availableDetailTabs(
		config,
		detailColumns,
		displayedOpenCase.calculated,
	);
	const [selection, setSelection] = useState<{ caseId: string; tab: string }>();
	const selected =
		detailSpans?.find(
			(span) =>
				selection?.caseId === displayedOpenCase.case_id &&
				span.tab.uuid === selection.tab,
		) ?? detailSpans?.[0];
	const renderDetailFields = (
		columns: typeof detailColumns,
		openCase: NonNullable<typeof displayedOpenCase>,
	) => {
		const tile = config?.detailTile;
		if (tile && platformRules.detailTile === "laid-out") {
			const placed = columns.map((column) => ({
				...column,
				tile: tile.cells[column.uuid],
			}));
			return (
				<CaseTile
					surface="detail"
					columns={placed.map((column) => ({ column, valueHidden: false }))}
					projection={projectTileGrid(placed)}
					row={openCase}
					caseProperties={columnDisplayContext.caseProperties}
					displayContext={columnDisplayContext}
				/>
			);
		}
		return (
			<dl
				data-case-detail="responsive"
				className="@container/detail overflow-hidden rounded-lg border border-pv-input-border bg-pv-surface"
			>
				{columns.map((col, i) => {
					const label = caseColumnLabel(
						col,
						columnDisplayContext.caseProperties,
						columnDisplayContext.projectProse,
					);
					return (
						<div
							key={col.uuid}
							data-case-detail-field={col.uuid}
							className={`grid grid-cols-1 items-start gap-1 px-4 py-3 @sm/detail:grid-cols-[minmax(110px,0.38fr)_minmax(0,1fr)] @sm/detail:gap-3 ${i > 0 ? "border-t border-nova-violet/[0.08]" : ""}`}
						>
							<dt className="break-words text-xs font-medium text-nova-text-muted">
								{label}
							</dt>
							<dd
								data-case-detail-value
								className="min-w-0 break-words text-[14px] leading-relaxed text-nova-text-secondary [overflow-wrap:anywhere]"
							>
								{renderColumnCell(col, openCase, columnDisplayContext)}
							</dd>
						</div>
					);
				})}
			</dl>
		);
	};
	return detailSpans ? (
		detailSpans.length ? (
			<Tabs
				key={displayedOpenCase.case_id}
				value={selected?.tab.uuid}
				onValueChange={(value) => {
					if (typeof value === "string")
						setSelection({ caseId: displayedOpenCase.case_id, tab: value });
				}}
			>
				<TabsList variant="line" className="max-w-full flex-wrap">
					{detailSpans.map(({ tab }) => (
						<TabsTrigger key={tab.uuid} value={tab.uuid}>
							{workerDetailTabTitle(tab, search, localizedValues)}
						</TabsTrigger>
					))}
				</TabsList>
				{detailSpans.map(({ tab, start, end }) => (
					<TabsContent key={tab.uuid} value={tab.uuid}>
						{tab.rowSource ? (
							recordRead && (!recordRead.search || recordRead.resultDetail) ? (
								selected?.tab.uuid === tab.uuid && (
									<DetailRecordTable
										key={`${displayedOpenCase.case_id}:${tab.uuid}`}
										caseId={displayedOpenCase.case_id}
										tab={tab}
										tile={
											platformRules.detailTile === "laid-out"
												? config?.detailTile
												: undefined
										}
										columns={detailColumns
											.slice(start, end)
											.filter(
												(column) =>
													config?.detailTile ||
													!tab.orderFields?.includes(column.uuid),
											)}
										read={recordRead}
									/>
								)
							) : (
								<p
									data-case-detail-records-unshown
									className="rounded-lg border border-pv-input-border bg-pv-surface px-4 py-3 text-[13px] text-nova-text-muted"
								>
									{recordRead?.search
										? "Run Search again to open the records in this tab."
										: "Reopen the case to load the records in this tab."}
								</p>
							)
						) : (
							renderDetailFields(
								detailColumns.slice(start, end),
								displayedOpenCase,
							)
						)}
					</TabsContent>
				))}
			</Tabs>
		) : null
	) : (
		renderDetailFields(detailColumns, displayedOpenCase)
	);
}

/** Why a records tab has no page to show, as the case's own pane says it
 *  (`CaseListScreen`'s route case fallback): the reason a read refused, the
 *  case gone, the session ended, or the failure with a retry. */
function DetailRecordFallback({
	state,
	reload,
}: {
	readonly state: Exclude<
		ReturnType<typeof useCaseData>["state"],
		{ kind: "idle" } | { kind: "loading" }
	>;
	readonly reload: () => Promise<void>;
}) {
	const { signIn } = useAuth();
	if (state.kind === "data-refused")
		return <PreviewDataRefusalPanel surface="list" reason={state.reason} />;
	if (state.kind === "missing")
		return (
			<p role="status" className="text-sm text-nova-text-muted">
				<WorkerText message="caseUnavailable" />.{" "}
				<WorkerText message="chooseAnotherCase" />.
			</p>
		);
	if (state.kind === "unauthenticated")
		return (
			<div role="status" className="space-y-2 text-sm">
				<p className="text-nova-text-muted">
					<WorkerText message="signedOut" />.{" "}
					<WorkerText message="signInCase" />.
				</p>
				<Button type="button" variant="ghost" onClick={() => void signIn()}>
					<WorkerText message="signIn" />
				</Button>
			</div>
		);
	return (
		<div role="alert" className="space-y-2 text-sm">
			{"message" in state && (
				<p className="text-nova-text-muted">{state.message}</p>
			)}
			{(state.kind === "row" ||
				(state.kind === "error" && state.timeZone === undefined)) && (
				<Button type="button" variant="ghost" onClick={() => void reload()}>
					<WorkerText message="retryCases" />
				</Button>
			)}
		</div>
	);
}

function DetailRecordTable({
	caseId,
	tab,
	tile,
	columns,
	read,
}: {
	readonly caseId: string;
	readonly tab: DetailTab;
	readonly tile?: CaseListConfig["detailTile"];
	readonly columns: readonly Column[];
	readonly read: DetailRead;
}) {
	const pageSize = 40;
	const [offset, setOffset] = useState(0);
	const { state, reload } = useCaseData({
		...read,
		caseId,
		detailPage: { tabId: tab.uuid, offset },
	});
	const page = state.kind === "row" ? state.recordPage : undefined;
	const display = useColumnDisplayContext(
		read.caseListConfig,
		page?.kind === "cases" ? page.caseType : undefined,
		[],
		{
			doc: read.blueprint,
			moduleUuid: read.moduleUuid,
			reading: page?.kind === "cases" ? page.reading : "casedb",
		},
	);
	// This tab uses the detail locale, but Android binds each record with
	// EntityView, the same image and visibility rules as an ordinary row.
	const cellContext = {
		...display,
		...display.detailWording,
		...(display.detailWording.caseImagePresentation !== undefined && {
			caseImagePresentation: "row" as const,
		}),
	};
	if (state.kind === "idle" || state.kind === "loading")
		return (
			<p role="status">
				<WorkerText message="loadingCases" />
			</p>
		);
	if (!page) return <DetailRecordFallback state={state} reload={reload} />;
	const placed =
		tile &&
		columns.map((column) => ({ ...column, tile: tile.cells[column.uuid] }));
	const tileRows = placed && {
		projection: projectTileGrid(placed),
		columns: placed.map((column) => ({ column, valueHidden: false })),
	};
	return (
		<div className="overflow-x-auto rounded-lg border border-pv-input-border bg-pv-surface">
			{tileRows && page.rows.length ? (
				<div className="grid gap-2 p-2">
					{page.rows.map((row) => (
						<CaseTile
							key={"case_id" in row ? row.case_id : row.id}
							{...("case_id" in row ? { row } : { fixture: row.calculated })}
							{...tileRows}
							caseProperties={cellContext.caseProperties}
							displayContext={cellContext}
							surface="detail"
						/>
					))}
				</div>
			) : (
				<table className="w-full text-left text-sm" aria-label={tab.title}>
					<thead>
						<tr>
							{columns.map((column) => (
								<th scope="col" key={column.uuid} className="px-4 py-2">
									{caseColumnLabel(
										column,
										cellContext.caseProperties,
										cellContext.projectProse,
									)}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{page.rows.length === 0 && (
							<tr>
								<td colSpan={columns.length} className="px-4 py-2">
									<WorkerText message="noCasesToShow" />
								</td>
							</tr>
						)}
						{page.kind === "cases"
							? page.rows.map((row) => (
									<tr
										key={row.case_id}
										className="border-t border-pv-input-border"
									>
										{columns.map((column) => (
											<td key={column.uuid} className="px-4 py-2">
												{renderColumnCell(column, row, cellContext)}
											</td>
										))}
									</tr>
								))
							: page.rows.map((row) => (
									<tr key={row.id} className="border-t border-pv-input-border">
										{columns.map((column) => (
											<td key={column.uuid} className="px-4 py-2">
												{column.kind === "calculated" &&
													renderCalculatedDetailCell(
														column,
														row.calculated[column.uuid],
														cellContext,
													)}
											</td>
										))}
									</tr>
								))}
					</tbody>
				</table>
			)}
			{(offset > 0 || page.hasMore) && (
				<div className="flex justify-end gap-2 border-t border-pv-input-border px-2 py-1">
					<Button
						type="button"
						variant="ghost"
						disabled={offset === 0}
						onClick={() => setOffset(offset - pageSize)}
					>
						<WorkerText message="previous" />
					</Button>
					<Button
						type="button"
						variant="ghost"
						disabled={!page.hasMore}
						onClick={() => setOffset(offset + pageSize)}
					>
						<WorkerText message="next" />
					</Button>
				</div>
			)}
		</div>
	);
}
