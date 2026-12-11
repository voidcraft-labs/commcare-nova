// components/builder/case-list-config/canvas/CaseAvailabilityComposer.tsx
//
// Results' direct-composition surface for deciding which cases may appear.
// The domain's complete recursive Expression AST is authored through the
// focus-and-context workbench: no root projection, flattening, or second model.

"use client";

import { Icon } from "@iconify/react/offline";
import tablerAlertCircle from "@iconify-icons/tabler/alert-circle";
import tablerFilter from "@iconify-icons/tabler/filter";
import tablerLoader2 from "@iconify-icons/tabler/loader-2";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useConsultEditGuard } from "@/components/builder/contexts/EditGuardContext";
import { editorAxesOf } from "@/components/builder/shared/editorAxes";
import {
	AddConditionMenu,
	PredicateWorkbench,
} from "@/components/builder/shared/PredicateWorkbench";
import type { EditorPath } from "@/components/builder/shared/path";
import type { EditorSearchInputDecl } from "@/components/builder/shared/searchInputPresentation";
import { XPathField } from "@/components/builder/XPathField";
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
import { Button } from "@/components/shadcn/button";
import { useBlueprintDocApi } from "@/lib/doc/hooks/useBlueprintDoc";
import { useExpressionSlotContext } from "@/lib/doc/hooks/useExpressionSlotContext";
import { useProseProjection } from "@/lib/doc/hooks/useProseProjection";
import {
	useExpressionEditorContext,
	useExpressionProjection,
	useParseFormExpression,
} from "@/lib/doc/hooks/useXPathSlots";
import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import type {
	CaseListConfig,
	CaseSearchConfig,
	CaseType,
	CommitOutcome,
	UserProperty,
	Uuid,
} from "@/lib/domain";
import { isOrdinaryCaseSearchConfig } from "@/lib/domain";
import {
	type Expression,
	effectiveFilterForEmission,
	literal,
	term,
} from "@/lib/domain/expression";
import { caseDatumTestAlwaysBoolean } from "@/lib/domain/expression/caseDatumNodeTest";
import {
	drawsPerCaseRowCheck,
	pausesPerCaseRow,
} from "@/lib/domain/expression/vocabulary/caseRowDraws";
import { requestedRecordTypes } from "@/lib/domain/modules";
import { searchConditionOf } from "@/lib/domain/searchConditions";
import { loadFilterPreviewAction } from "@/lib/preview/engine/caseDataBinding";
import {
	pickBlueprintDoc,
	viewerTimeZone,
} from "@/lib/preview/engine/caseDataBindingClient";
import { useCaseDataRevision } from "@/lib/preview/hooks/caseDataInvalidation";
import {
	useAccessPhase,
	useCanEdit,
	useProjectScopeEpoch,
} from "@/lib/session/hooks";
import { useDeferredFocus } from "@/lib/ui/hooks/useDeferredFocus";
import { summarizeFilter } from "../predicateSummary";
import { searchInputDecls } from "../searchInputResolution";
import {
	AssignedCasesSetting,
	assignedCasesMode,
} from "./AssignedCasesSetting";
import { type SearchFilterEdit, SearchFilters } from "./SearchFilters";

export interface CaseAvailabilityComposerProps {
	readonly config: CaseListConfig;
	readonly filterBroken: boolean;
	readonly excludedOwnerIdsBroken?: boolean;
	/** Granular `setCaseListMeta` edit owned by the workspace. */
	readonly onFilterChange: (
		next: Expression | undefined,
		surface?: "list" | "search",
	) => CommitOutcome;
	/** Clears only the authored availability predicate. */
	readonly onSearchFilterEdit?: (change: SearchFilterEdit) => void;
	readonly onClearFilter: (
		next: Expression | undefined,
		surface?: "list" | "search",
	) => CommitOutcome;
	/** Search-side state that also carries the one assigned-case rule. */
	readonly searchConfig: CaseSearchConfig | undefined;
	readonly onExcludedOwnerIdsChange: (next: Expression | undefined) => void;
	readonly caseTypes: readonly CaseType[];
	readonly userProperties?: readonly UserProperty[];
	readonly currentCaseType: string;
	readonly appId: string;
	/** The module whose list this is: the match count's sample follows its
	 * order. */
	readonly moduleUuid: Uuid;
	readonly dependencyReview?:
		| {
				readonly kind: "cases-available";
				readonly surface?: "search";
				readonly token: number;
				readonly path: EditorPath;
				readonly inputLabel: string;
		  }
		| {
				readonly kind: "assigned-cases" | "search-filter";
				readonly token: number;
				readonly inputLabel: string;
		  };
	readonly onReturnToSearchField?: () => void;
}

function CaseListFormula({
	moduleUuid,
	value,
	onChange,
}: {
	readonly moduleUuid: Uuid;
	readonly value: Expression;
	readonly onChange: (value: Expression) => CommitOutcome;
}) {
	const slot = useMemo(
		() =>
			({
				entity: "module",
				uuid: moduleUuid,
				slot: "case_list_filter",
			}) as const,
		[moduleUuid],
	);
	const projection = useExpressionProjection(value, slot);
	const parse = useParseFormExpression(slot);
	const context = useExpressionEditorContext(slot);
	return (
		<fieldset aria-label="Case list formula" className="min-w-0">
			<XPathField
				value={projection.text}
				getEditorContext={context}
				placeholder="Case list formula"
				onSave={(text) => onChange(parse(text))}
				autoEdit
			/>
		</fieldset>
	);
}

/** What a list whose filter draws a new value on each check does on each
 *  platform (`caseRowDraws.ts`), which Preview plays
 *  (`platform.ts::PreviewPlatformRules.chosenCaseFilter`). */
function DrawingFilterNote() {
	return (
		<p className="mt-2 text-[13px] leading-relaxed text-nova-text-muted">
			This filter uses random() or uuid(), which draw a new value on every
			check, so each time the list loads it can show different records. When a
			record is chosen, Web Apps checks it again and may answer “Could not
			select case”, while Android opens the record the list showed. Preview
			follows the platform you choose. To keep the list steady, you can filter
			on a property instead.
		</p>
	);
}

/** What a list whose filter calls `sleep()` does on each platform
 *  (`caseRowDraws.ts`): a phone waits for each case it checks, and Preview,
 *  whose lists run in the case store, gives the value at once. */
function PreviewDoesNotPauseFilterNote() {
	return (
		<p className="mt-2 text-[13px] leading-relaxed text-nova-text-muted">
			This filter uses sleep(), so a phone waits before it checks each record,
			and the list takes longer to open. Preview doesn't pause here: it shows
			the same records without waiting.
		</p>
	);
}

export function CaseAvailabilityComposer({
	config,
	filterBroken,
	excludedOwnerIdsBroken = false,
	onFilterChange,
	onClearFilter,
	onSearchFilterEdit,
	searchConfig,
	onExcludedOwnerIdsChange,
	caseTypes,
	userProperties = [],
	currentCaseType,
	appId,
	moduleUuid,
	dependencyReview,
	onReturnToSearchField,
}: CaseAvailabilityComposerProps) {
	const canEdit = useCanEdit();
	const [chosenSurface, setChosenSurface] = useState<"list" | "search">("list");
	// Search filters keep Search on without a field
	// (`modules.ts::effectiveCaseSearchConfig`), so their surface stays here.
	const hasSearch =
		config.searchInputs.length > 0 ||
		(config.searchFilters?.length ?? 0) > 0 ||
		isOrdinaryCaseSearchConfig(searchConfig);
	const surface =
		dependencyReview?.kind === "cases-available"
			? (dependencyReview.surface ?? "list")
			: dependencyReview?.kind === "search-filter"
				? "search"
				: hasSearch
					? chosenSurface
					: undefined;
	const condition =
		surface === "search"
			? effectiveFilterForEmission(searchConditionOf(config))
			: config.filter;
	const expressionContext = useExpressionSlotContext({
		entity: "module",
		uuid: moduleUuid,
		slot: surface === "search" ? "case_search_filter" : "case_list_filter",
	});
	const canUsePosition =
		surface !== "search" && expressionContext !== undefined;
	const listValue =
		surface !== "search" &&
		condition !== undefined &&
		!caseDatumTestAlwaysBoolean(condition);
	const drawsAgain =
		surface !== "search" &&
		condition !== undefined &&
		drawsPerCaseRowCheck(condition);
	const pauses =
		surface !== "search" &&
		condition !== undefined &&
		pausesPerCaseRow(condition);
	const [pendingShutdown, setPendingShutdown] = useState(false);
	const [showListFormula, setShowListFormula] = useState(false);
	const consultEditGuard = useConsultEditGuard();
	const deferFocus = useDeferredFocus();
	const addConditionRegionRef = useRef<HTMLDivElement>(null);
	const focusAddConditionAfterClearRef = useRef(false);

	useEffect(() => {
		if (!focusAddConditionAfterClearRef.current || condition !== undefined) {
			return;
		}
		focusAddConditionAfterClearRef.current = false;
		const cancelFocus = deferFocus(() => {
			addConditionRegionRef.current
				?.querySelector<HTMLButtonElement>("button")
				?.focus();
		});
		return cancelFocus;
	}, [condition, deferFocus]);

	const proposeFilter = (next: Expression | undefined) => {
		if (
			condition !== undefined &&
			effectiveFilterForEmission(next) === undefined
		) {
			setPendingShutdown(true);
			return;
		}
		onFilterChange(next, surface);
	};

	const inputDecls = useMemo(
		() => searchInputDecls(config.searchInputs),
		[config.searchInputs],
	);
	const editContext =
		expressionContext === undefined
			? undefined
			: ({
					expressionContext,
					caseTypes,
					currentCaseType,
					knownInputs: inputDecls,
					...editorAxesOf(expressionContext),
				} as const);
	const ownerMode = assignedCasesMode(searchConfig?.excludedOwnerIds);
	const hasAssignedCaseRule = surface !== "search" && ownerMode !== "all";

	return (
		<>
			{dependencyReview !== undefined ? (
				<div
					data-dependency-review-navigation
					className="mb-3 flex flex-col gap-3 rounded-xl border border-nova-violet/20 bg-nova-violet/[0.05] p-3 @sm:flex-row @sm:items-center @sm:justify-between"
				>
					<p className="text-[13px] leading-relaxed text-nova-text-secondary">
						<strong className="font-semibold text-nova-text">
							{dependencyReview.inputLabel}
						</strong>{" "}
						is used in{" "}
						{dependencyReview.kind === "assigned-cases"
							? "Assigned cases"
							: dependencyReview.kind === "search-filter"
								? "Search filters"
								: "Cases available"}
					</p>
					<Button
						type="button"
						variant="outline"
						onClick={onReturnToSearchField}
						aria-label={`Back to ${dependencyReview.inputLabel} search field`}
						className="shrink-0"
					>
						Back to field
					</Button>
				</div>
			) : null}
			<section
				data-case-availability-composer
				aria-label="Case availability"
				tabIndex={-1}
				className={`nova-focusable overflow-hidden rounded-2xl border bg-nova-surface/20 outline-none ${
					filterBroken || excludedOwnerIdsBroken
						? "border-nova-rose/35"
						: "border-white/[0.08]"
				}`}
			>
				{hasSearch && (
					<fieldset
						className="flex gap-1 border-b border-white/[0.07] p-2"
						aria-label="Where the condition applies"
					>
						{(["list", "search"] as const).map((value) => (
							<Button
								key={value}
								type="button"
								variant={surface === value ? "secondary" : "ghost"}
								aria-pressed={surface === value}
								onClick={() => setChosenSurface(value)}
							>
								{value === "list" ? "Device list" : "Online search"}
							</Button>
						))}
					</fieldset>
				)}
				{condition === undefined ? (
					<div className="flex min-h-24 items-center gap-3 px-4 py-4">
						<span className="grid size-10 shrink-0 place-items-center rounded-xl bg-white/[0.04] text-nova-text-secondary">
							<Icon icon={tablerFilter} width="17" height="17" />
						</span>
						<div className="min-w-0 flex-1">
							<p className="text-[14px] font-semibold text-nova-text">
								{hasAssignedCaseRule
									? "Some assigned cases are hidden"
									: "All cases are available"}
							</p>
							<p className="mt-1 text-[13px] leading-relaxed text-nova-text-muted">
								{hasAssignedCaseRule
									? ownerMode === "current-user"
										? "Cases assigned to the person using the app are hidden from Results"
										: "Your saved setting decides which assigned cases can appear in Results"
									: canEdit
										? surface === "search"
											? "A condition narrows the records an online search can return"
											: "Add a condition only when Results should show a smaller set"
										: "Results can include every available case"}
							</p>
						</div>
					</div>
				) : canEdit && expressionContext !== undefined ? (
					<div className="p-3 @sm:p-4">
						{filterBroken && (
							<div className="mb-3 inline-flex items-center gap-1.5 text-[12px] font-medium text-nova-rose">
								<Icon icon={tablerAlertCircle} width="14" height="14" />
								Some conditions need attention
							</div>
						)}
						{canUsePosition && (
							<Button
								type="button"
								variant="ghost"
								onClick={() => {
									if (!showListFormula || consultEditGuard())
										setShowListFormula((shown) => !shown);
								}}
							>
								{showListFormula ? "Use visual editor" : "Edit formula"}
							</Button>
						)}
						{canUsePosition && showListFormula ? (
							<CaseListFormula
								moduleUuid={moduleUuid}
								value={condition}
								onChange={(next) => onFilterChange(next, surface)}
							/>
						) : (
							<PredicateWorkbench
								expressionContext={expressionContext}
								value={condition}
								rootFamily={listValue ? "expression" : "predicate"}
								rootLabel={listValue ? "Case list formula" : undefined}
								onChange={proposeFilter}
								onRemoveRoot={() => proposeFilter(undefined)}
								removeRootLabel={
									surface === "search"
										? "Search all cases"
										: hasAssignedCaseRule
											? "Remove these conditions"
											: "Show all cases"
								}
								caseTypes={caseTypes}
								currentCaseType={currentCaseType}
								knownInputs={inputDecls}
								userProperties={userProperties}
								focusRequest={
									dependencyReview?.kind === "cases-available"
										? dependencyReview
										: undefined
								}
							/>
						)}
						{listValue && (
							<p className="mt-2 text-[13px] text-nova-text-muted">
								A number chooses a case by its position before sorting. The
								first position is 1.
							</p>
						)}
						{drawsAgain && <DrawingFilterNote />}
						{pauses && <PreviewDoesNotPauseFilterNote />}
					</div>
				) : (
					<div className="p-3 @sm:p-4">
						{filterBroken && (
							<div className="mb-3 flex items-start gap-2 rounded-xl border border-nova-rose/30 bg-nova-rose/[0.04] px-3 py-2.5 text-[13px] leading-relaxed text-nova-rose">
								<Icon
									icon={tablerAlertCircle}
									width="15"
									height="15"
									className="mt-0.5 shrink-0"
								/>
								<p>
									Results may not show the intended cases because this rule
									needs attention. Ask someone who can edit the app to fix it.
								</p>
							</div>
						)}
						<ReadOnlyCondition
							value={condition}
							caseTypes={caseTypes}
							currentCaseType={currentCaseType}
							knownInputs={inputDecls}
						/>
						{drawsAgain && <DrawingFilterNote />}
						{pauses && <PreviewDoesNotPauseFilterNote />}
					</div>
				)}

				{canEdit && editContext !== undefined && condition === undefined && (
					<div
						ref={addConditionRegionRef}
						className="border-t border-white/[0.07] p-3"
					>
						<AddConditionMenu
							ctx={editContext}
							onAdd={(next) => proposeFilter(next)}
							className="w-full"
						/>
						{canUsePosition && (
							<Button
								type="button"
								variant="ghost"
								className="mt-2 w-full"
								onClick={() => proposeFilter(term(literal(1)))}
							>
								Choose by list position
							</Button>
						)}
					</div>
				)}

				{surface === "search" &&
					onSearchFilterEdit &&
					moduleUuid &&
					currentCaseType && (
						<SearchFilters
							moduleUuid={moduleUuid}
							requestedTypes={requestedRecordTypes(currentCaseType, config)}
							filters={config.searchFilters ?? []}
							caseTypes={caseTypes}
							currentCaseType={currentCaseType}
							knownInputs={inputDecls}
							userProperties={userProperties}
							canEdit={canEdit}
							onEdit={onSearchFilterEdit}
						/>
					)}
				{surface !== "search" && (
					<div className="border-t border-white/[0.07]">
						<AssignedCasesSetting
							value={searchConfig?.excludedOwnerIds}
							onChange={onExcludedOwnerIdsChange}
							canEdit={canEdit}
							hasError={excludedOwnerIdsBroken}
							reviewRequest={
								dependencyReview?.kind === "assigned-cases"
									? dependencyReview
									: undefined
							}
						/>
					</div>
				)}

				{surface !== "search" &&
					(condition !== undefined || hasAssignedCaseRule) && (
						<MatchCount
							appId={appId}
							moduleUuid={moduleUuid}
							config={config}
							currentCaseType={currentCaseType}
							filterValid={!filterBroken && !excludedOwnerIdsBroken}
							excludedOwnerIdsExpression={searchConfig?.excludedOwnerIds}
						/>
					)}
			</section>

			<AlertDialog
				open={pendingShutdown}
				onOpenChange={(open) => {
					if (!open) setPendingShutdown(false);
				}}
			>
				<AlertDialogContent className="text-left">
					<AlertDialogHeader>
						<AlertDialogTitle className="font-display tracking-tighter">
							{surface === "search"
								? "Let online search find every case?"
								: hasAssignedCaseRule
									? "Remove these conditions?"
									: "Show all cases in Results?"}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{surface === "search"
								? "Your online search conditions will be removed. Your device list conditions won't change. You can undo this change."
								: hasAssignedCaseRule
									? "Cases hidden by these conditions can appear in Results. Your assigned cases setting won't change. You can undo this change."
									: "Your current conditions will be removed. You can undo this change."}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							onClick={() => {
								if (!pendingShutdown) return;
								const outcome = onClearFilter(undefined, surface);
								if (outcome.ok) {
									focusAddConditionAfterClearRef.current = true;
									setPendingShutdown(false);
								}
							}}
						>
							{surface === "search"
								? "Search all cases"
								: hasAssignedCaseRule
									? "Remove"
									: "Show all cases"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}

function ReadOnlyCondition({
	value,
	caseTypes,
	currentCaseType,
	knownInputs,
}: {
	readonly value: Expression;
	readonly caseTypes: readonly CaseType[];
	readonly currentCaseType: string;
	readonly knownInputs: readonly EditorSearchInputDecl[];
}) {
	const projectProse = useProseProjection();
	const summary = summarizeFilter(value, {
		caseTypes,
		currentCaseType,
		knownInputs,
		projectProse,
	});
	return (
		<div className="rounded-xl border border-white/[0.07] bg-nova-deep/30 px-4 py-3">
			<p className="text-[14px] leading-relaxed text-nova-text-secondary first-letter:uppercase">
				{summary ??
					(caseDatumTestAlwaysBoolean(value)
						? "All cases"
						: "Case list formula")}
			</p>
		</div>
	);
}

type CountState =
	| { kind: "loading"; lastCount: number | null }
	| { kind: "count"; matching: number }
	| { kind: "invalid" }
	| { kind: "unavailable" };

interface ScopedCountState {
	readonly scopeEpoch: number;
	readonly value: CountState;
}

/** Quiet aggregate feedback over the complete composed predicate. */
function MatchCount({
	appId,
	moduleUuid,
	config,
	currentCaseType,
	filterValid,
	excludedOwnerIdsExpression,
}: {
	readonly appId: string;
	readonly moduleUuid: Uuid;
	readonly config: CaseListConfig;
	readonly currentCaseType: string;
	readonly filterValid: boolean;
	readonly excludedOwnerIdsExpression: Expression | undefined;
}) {
	const docApi = useBlueprintDocApi();
	const scopeEpoch = useProjectScopeEpoch();
	const accessPhase = useAccessPhase();
	const caseDataRevision = useCaseDataRevision(appId, currentCaseType);
	const [scopedState, setScopedState] = useState<ScopedCountState>({
		scopeEpoch,
		value: { kind: "loading", lastCount: null },
	});
	/* Mask in render, before the effect cleanup/setup pass: a same-app Project
	 * move may keep every ordinary prop equal, but its aggregate count belongs
	 * to the old tenant and cannot remain as `lastCount`. */
	const state: CountState =
		scopedState.scopeEpoch === scopeEpoch
			? scopedState.value
			: { kind: "loading", lastCount: null };
	const [retryKey, setRetryKey] = useState(0);
	const statusRef = useRef<HTMLDivElement>(null);
	const retryButtonRef = useRef<HTMLButtonElement>(null);
	const retryFocusPhaseRef = useRef<"idle" | "requested" | "loading">("idle");

	useEffect(() => {
		// These values exist only to request another load: retryKey after an
		// unavailable response, and caseDataRevision after a create/replace/update.
		// Reading them here makes that scheduling role explicit.
		void retryKey;
		void caseDataRevision;
		if (accessPhase !== "authorized") {
			setScopedState({
				scopeEpoch,
				value: { kind: "loading", lastCount: null },
			});
			return;
		}
		if (!filterValid) {
			setScopedState({ scopeEpoch, value: { kind: "invalid" } });
			return;
		}
		let cancelled = false;
		setScopedState((previous) => ({
			scopeEpoch,
			value: {
				kind: "loading",
				lastCount:
					previous.scopeEpoch === scopeEpoch && previous.value.kind === "count"
						? previous.value.matching
						: null,
			},
		}));
		const blueprint = toRscSerializableDoc(pickBlueprintDoc(docApi.getState()));
		loadFilterPreviewAction({
			appId,
			caseType: currentCaseType,
			blueprint,
			caseListConfig: config,
			moduleUuid,
			excludedOwnerIdsExpression,
			limit: 1,
			viewerTimeZone: viewerTimeZone(),
		})
			.then((result) => {
				if (cancelled) return;
				setScopedState({
					scopeEpoch,
					value:
						result.kind === "rows"
							? { kind: "count", matching: result.totalCount }
							: { kind: "unavailable" },
				});
			})
			.catch(() => {
				if (!cancelled)
					setScopedState({
						scopeEpoch,
						value: { kind: "unavailable" },
					});
			});
		return () => {
			cancelled = true;
		};
	}, [
		appId,
		accessPhase,
		caseDataRevision,
		config,
		currentCaseType,
		excludedOwnerIdsExpression,
		filterValid,
		moduleUuid,
		retryKey,
		scopeEpoch,
		docApi.getState,
	]);

	useEffect(() => {
		if (
			state.kind === "unavailable" &&
			retryFocusPhaseRef.current === "loading"
		) {
			retryButtonRef.current?.focus({ preventScroll: true });
			retryFocusPhaseRef.current = "idle";
		} else if (state.kind === "count" || state.kind === "invalid") {
			retryFocusPhaseRef.current = "idle";
		}
	}, [state.kind]);
	useLayoutEffect(() => {
		if (retryFocusPhaseRef.current !== "idle" && state.kind === "loading") {
			statusRef.current?.focus({ preventScroll: true });
			retryFocusPhaseRef.current = "loading";
		}
	}, [state.kind]);

	if (state.kind === "invalid") return null;
	const unavailable = state.kind === "unavailable";
	const settled =
		state.kind === "count"
			? state.matching
			: state.kind === "loading"
				? state.lastCount
				: null;

	/* One persistent status element spans unavailable → loading → settled.
	 * Retry can therefore move focus to a target that survives the state
	 * transition instead of letting the removed button strand focus on body. */
	return (
		<div
			ref={statusRef}
			role="status"
			aria-live="polite"
			aria-atomic="true"
			aria-busy={state.kind === "loading"}
			tabIndex={-1}
			className={
				unavailable
					? "flex min-h-[65px] flex-wrap items-center gap-2 border-t border-white/[0.07] px-4 py-2.5"
					: "flex min-h-[65px] items-center gap-2.5 border-t border-white/[0.07] px-4 py-3 text-[13px] text-nova-text-muted"
			}
		>
			{unavailable ? (
				<>
					<p className="min-w-0 flex-1 text-[13px] leading-relaxed text-nova-text-muted">
						The number of matching cases isn't available
					</p>
					<Button
						ref={retryButtonRef}
						type="button"
						variant="ghost"
						onClick={() => {
							retryFocusPhaseRef.current = "requested";
							// The status container survives unavailable -> loading. Move
							// focus before scheduling the retry so a busy render cannot
							// briefly strand keyboard focus on the button being removed.
							statusRef.current?.focus({ preventScroll: true });
							setRetryKey((current) => current + 1);
						}}
						className="shrink-0 px-3 text-[14px] text-nova-violet-bright not-disabled:hover:bg-nova-violet/[0.08] dark:not-disabled:hover:bg-nova-violet/[0.08]"
					>
						Try again
					</Button>
				</>
			) : (
				<>
					<span>
						{settled === null
							? "Counting matches…"
							: `${settled.toLocaleString()} ${settled === 1 ? "case matches" : "cases match"}`}
					</span>
					{state.kind === "loading" && (
						<Icon
							icon={tablerLoader2}
							width="12"
							height="12"
							className="animate-spin"
							aria-label="Updating"
						/>
					)}
				</>
			)}
		</div>
	);
}
