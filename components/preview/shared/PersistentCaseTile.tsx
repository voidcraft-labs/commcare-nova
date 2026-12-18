// components/preview/shared/PersistentCaseTile.tsx
//
// The tile a running screen pins once its session holds a case whose list
// asked to keep it there (`caseListConfig.tile.persistOnForms`); which case
// and which screens is `PinnedCaseTile`'s rule. It is the same tile Results
// draws: same projection, same cells, same geometry:
// because both surfaces are driven by the one short detail, and a worker
// who picked a case from a tile must recognise the band above the form
// as that exact case.
//
// It is context, never a chooser: nothing here selects anything, so the
// cells stay ordinary content with no row action beneath them.

"use client";
import { Icon } from "@iconify/react/offline";
import tablerRefresh from "@iconify-icons/tabler/refresh";
import { useMemo, useState } from "react";
import { ContentFrame } from "@/components/builder/ContentFrame";
import {
	useBuilderLanguage,
	useLocalizedValues,
} from "@/components/builder/localization/BuilderLocalizationProvider";
import { Button } from "@/components/shadcn/button";
import { Skeleton } from "@/components/shadcn/skeleton";
import type {
	BlueprintDoc,
	CaseListConfig,
	CaseProperty,
	CaseType,
	Uuid,
} from "@/lib/domain";
import { orderedColumns } from "@/lib/domain";
import { projectTileGrid } from "@/lib/preview/caseTileLayout";
import { tileResultsColumns } from "@/lib/preview/caseTileRendering";
import { previewWorkerCaseListOrderPlan } from "@/lib/preview/engine/caseListOrder";
import { useCaseData } from "@/lib/preview/hooks/useCaseDataBinding";
import type { PinnedTileSearchReading } from "@/lib/preview/pinnedCaseTile";
import { projectWorkerColumn } from "@/lib/preview/workerModule";
import {
	usePreviewPlatformRules,
	usePreviewSessionId,
} from "@/lib/session/hooks";
import { CaseDetailFields } from "./CaseDetailFields";
import { CaseTile } from "./CaseTile";
import { PreviewDataRefusalPanel } from "./PreviewDataRefusal";
import { useColumnDisplayContext } from "./useColumnDisplayContext";
import { useWorkerMessage } from "./WorkerText";

interface PersistentCaseTileProps {
	readonly blueprint: BlueprintDoc;
	readonly inlineModuleUuid?: Uuid;
	readonly inlineConfig?: CaseListConfig;
	readonly selectionMenuUuid?: Uuid;
	readonly mode?: "tile" | "line";
	readonly moduleUuid: Uuid;
	readonly appId: string | undefined;
	readonly caseType: string | undefined;
	/** The case the screen's session holds; absent means no tile at all. */
	readonly caseId: string | undefined;
	readonly config: CaseListConfig;
	/** The live compiler catalog, paired with `config` for the projection. */
	readonly caseTypes: readonly CaseType[];
	readonly fallbackProperties: readonly CaseProperty[];
	/** The signature of everything this worker's restore is derived from,
	 * from `useRestoreScopeKey`. A PROP rather than a read of its own: the
	 * tile takes every input from its parent, and reading the document here
	 * would give a purely presentational component a provider it has never
	 * needed. `PinnedCaseTile` supplies it for every screen that pins the
	 * tile. */
	readonly restoreScopeKey: string;
	/** The search the list chose the case from, where the list reads its
	 *  cases from that search (`pinnedCaseTile.ts::pinnedTileSearchReading`);
	 *  absent where the case is the device's. */
	readonly searchReading?: PinnedTileSearchReading;
}

export function PersistentCaseTile(props: PersistentCaseTileProps) {
	const {
		blueprint,
		inlineModuleUuid,
		selectionMenuUuid,
		mode,
		moduleUuid,
		appId,
		caseType,
		caseId,
		config,
		caseTypes,
		fallbackProperties,
		restoreScopeKey,
		searchReading,
	} = props;
	const [expanded, setExpanded] = useState(false);
	const message = useWorkerMessage();
	/* A read of its own, with the display config attached, so calculated
	 * cells project exactly as they did in Results. The form's own case
	 * read deliberately carries no display config: it feeds the engine,
	 * not a screen, and widening it would put this band's concerns inside
	 * the engine's preload identity. */
	const language = useBuilderLanguage();
	const previewRun = usePreviewSessionId();
	const resultDetail = searchReading?.detailOpening && {
		...searchReading.detailOpening,
		previewRun,
	};
	const { state, reload } = useCaseData({
		language: language.language,
		appId,
		caseType,
		caseId,
		ancestorDepth: 0,
		caseListConfig: blueprint.modules[moduleUuid]?.caseListConfig,
		blueprint,
		moduleUuid,
		selectionMenuUuid,
		caseTypes,
		// The pinned tile draws the case the worker selected: on their device,
		// or as the search the list reads found it, with its answers.
		deviceScoped: true,
		scopeKey: restoreScopeKey,
		search: searchReading !== undefined,
		resultDetail,
		...(searchReading !== undefined && {
			searchAnswers: searchReading.answers,
		}),
		// Its cells are the list's tile, so a `here()` cell reads the latest
		// position the list's watch saw.
		positionScreen: "list",
	});
	const listDisplayContext = useColumnDisplayContext(
		config,
		caseType,
		fallbackProperties,
		// The tile reads the device's own copy of the case, or the search's.
		{
			doc: blueprint,
			moduleUuid,
			reading: searchReading === undefined ? "casedb" : "results",
			completedSearch:
				resultDetail !== undefined &&
				(selectionMenuUuid === undefined || selectionMenuUuid === moduleUuid),
		},
	);
	/* A tile reads a link column as the platform's list draws it. */
	const linkColumnInList = usePreviewPlatformRules().linkColumnInList;
	const displayContext = useMemo(
		() => ({ ...listDisplayContext, linkColumnInList }),
		[listDisplayContext, linkColumnInList],
	);
	const localizedValues = useLocalizedValues();
	const tileColumns = useMemo(() => {
		const columns = orderedColumns(config, "list");
		const owner = blueprint.modules[moduleUuid];
		if (!config.tile?.namedSlots || !owner || mode === "line")
			return tileResultsColumns(columns, config.tile);
		// The persistent tile is always the owner's case short detail,
		// even when an inline Search supplied the case.
		return tileResultsColumns(
			columns.map((column) =>
				projectWorkerColumn(column, false, false, localizedValues),
			),
			config.tile,
			previewWorkerCaseListOrderPlan(owner, blueprint, config),
		);
	}, [blueprint, config, localizedValues, mode, moduleUuid]);
	const projection = useMemo(
		() => projectTileGrid(tileColumns.map((entry) => entry.column)),
		[tileColumns],
	);

	/* A blank id is a case the navigation bound to nothing (a carried value
	 * that evaluated empty); there is no row to draw. */
	const line = mode === "line";
	if (!caseId || (!line && projection.cells.length === 0)) return null;
	const inlineConfig =
		props.inlineConfig ??
		(inlineModuleUuid && blueprint.modules[inlineModuleUuid]?.caseListConfig);

	return (
		<div
			data-persistent-case-tile
			className="sticky top-0 z-20 shrink-0 border-b border-pv-input-border bg-pv-bg"
		>
			<ContentFrame width="5xl" className="px-6 py-3">
				<div className="w-full min-w-[18rem] overflow-x-auto">
					{state.kind === "row" ? (
						line ? (
							<p className="text-center text-lg">
								{String(state.row.calculated[moduleUuid] ?? "")}
							</p>
						) : (
							<>
								<CaseTile
									projection={projection}
									columns={tileColumns}
									row={state.row}
									caseProperties={displayContext.caseProperties}
									displayContext={displayContext}
									surface="persistent"
								/>
								{inlineConfig && inlineModuleUuid && (
									<>
										<Button
											type="button"
											variant="ghost"
											aria-expanded={expanded}
											onClick={() => setExpanded(!expanded)}
										>
											{message(
												expanded ? "collapseCaseDetails" : "expandCaseDetails",
											)}
										</Button>
										{expanded &&
											(inlineModuleUuid === moduleUuid ? (
												<CaseDetailFields
													config={inlineConfig}
													columns={orderedColumns(
														inlineConfig,
														"detail",
													).filter((col) => col.visibleInDetail !== false)}
													row={state.row}
													displayContext={displayContext}
													recordRead={{
														appId,
														moduleUuid,
														blueprint,
														caseType,
														caseTypes,
														language: language.language,
														caseListConfig: inlineConfig,
														ancestorDepth: 0,
														selectionMenuUuid,
														deviceScoped: true,
														scopeKey: restoreScopeKey,
														search: !!searchReading,
														resultDetail,
														searchAnswers: searchReading?.answers,
														positionScreen: "detail",
													}}
												/>
											) : (
												<InlineCaseDetails
													{...props}
													moduleUuid={inlineModuleUuid}
													config={inlineConfig}
												/>
											))}
									</>
								)}
							</>
						)
					) : state.kind === "idle" || state.kind === "loading" ? (
						<Skeleton
							className="h-14 w-full max-w-3xl rounded-lg"
							aria-label={message("loadingCase")}
						/>
					) : state.kind === "data-refused" ? (
						/* A field of the tile reads data the worker's device lacks
						 * (a place key of a worker assigned nowhere), which a phone
						 * refuses as it draws the tile. */
						<PreviewDataRefusalPanel surface="list" reason={state.reason} />
					) : (
						<CaseUnavailableNotice
							kind={state.kind}
							onRetry={() => void reload()}
						/>
					)}
				</div>
			</ContentFrame>
		</div>
	);
}

/** A local long detail can supply the expanded view when the pinned tile's
 * own menu has no Details. Its expressions belong to that local menu. */
function InlineCaseDetails({
	blueprint,
	moduleUuid,
	caseTypes,
	caseType,
	caseId,
	appId,
	config,
	restoreScopeKey,
	searchReading,
	selectionMenuUuid,
	fallbackProperties,
}: PersistentCaseTileProps) {
	const message = useWorkerMessage();
	const previewRun = usePreviewSessionId();
	const resultDetail = searchReading?.detailOpening && {
		...searchReading.detailOpening,
		previewRun,
	};
	const { state, reload } = useCaseData({
		blueprint,
		moduleUuid,
		selectionMenuUuid,
		caseTypes,
		caseType,
		caseId,
		appId,
		caseListConfig: blueprint.modules[moduleUuid]?.caseListConfig,
		scopeKey: restoreScopeKey,
		ancestorDepth: 0,
		deviceScoped: true,
		search: !!searchReading,
		resultDetail,
		searchAnswers: searchReading?.answers,
		positionScreen: "detail",
	});
	const display = useColumnDisplayContext(
		config,
		caseType,
		fallbackProperties,
		{
			doc: blueprint,
			moduleUuid,
			reading: searchReading ? "results" : "casedb",
			completedSearch:
				resultDetail !== undefined &&
				(selectionMenuUuid === undefined || selectionMenuUuid === moduleUuid),
		},
	);
	if (state.kind === "idle" || state.kind === "loading")
		return (
			<Skeleton className="h-14 w-full" aria-label={message("loadingCase")} />
		);
	if (state.kind === "data-refused")
		return <PreviewDataRefusalPanel surface="list" reason={state.reason} />;
	if (state.kind !== "row")
		return (
			<CaseUnavailableNotice kind={state.kind} onRetry={() => void reload()} />
		);
	return (
		<CaseDetailFields
			config={config}
			columns={orderedColumns(config, "detail").filter(
				(col) => col.visibleInDetail !== false,
			)}
			row={state.row}
			displayContext={display}
			recordRead={{
				appId,
				moduleUuid,
				blueprint,
				caseType,
				caseTypes,
				caseListConfig: config,
				ancestorDepth: 0,
				selectionMenuUuid,
				deviceScoped: true,
				scopeKey: restoreScopeKey,
				search: !!searchReading,
				resultDetail,
				searchAnswers: searchReading?.answers,
				positionScreen: "detail",
			}}
		/>
	);
}
/**
 * The band still says something when the case behind it can't be shown:
 * a silently empty strip above a form reads as a rendering bug. Retry is
 * offered only where retrying can change the answer.
 */
function CaseUnavailableNotice({
	kind,
	onRetry,
}: {
	readonly kind:
		| "missing"
		| "error"
		| "unauthenticated"
		| "persona-unavailable"
		| "platform-unavailable"
		| "language-unavailable";
	readonly onRetry: () => void;
}) {
	const message = useWorkerMessage();
	return (
		<div role="status" className="flex flex-wrap items-center gap-3">
			<p className="text-[13px] leading-relaxed text-nova-text-secondary">
				{kind === "missing"
					? message("caseUnavailable")
					: kind === "unauthenticated"
						? message("caseSignedOut")
						: kind === "persona-unavailable"
							? "Choose another worker to show this case's information."
							: kind === "platform-unavailable"
								? "Choose another platform under Runs on to show this case's information."
								: kind === "language-unavailable"
									? "Choose another language to show this case's information."
									: message("caseInformationFailed")}
			</p>
			{kind === "error" && (
				<Button
					type="button"
					variant="ghost"
					onClick={onRetry}
					className="gap-1.5 rounded-md px-2 text-[13px] text-nova-violet-bright not-disabled:hover:bg-nova-violet/[0.08] not-disabled:hover:text-nova-violet-bright"
				>
					<Icon icon={tablerRefresh} width="14" height="14" />
					{message("tryAgain")}
				</Button>
			)}
		</div>
	);
}
