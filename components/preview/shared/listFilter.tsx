// components/preview/shared/listFilter.tsx
//
// The case list's own filter box, and the rule it runs: Core's entity
// filter (`lib/preview/listFilterMatch.ts`), the one CommCare runs when a
// worker types into a list's search box. Every typed term has to match
// somewhere in the row. With the project space's fuzzy search on, a near
// miss also matches a word of a field's sort text. Core reads every field,
// including hidden ones, the carriers and independent order calculations.
// How typed text splits into terms, what closeness does to the order and what an
// emptied box does are the platform's (`PreviewPlatformRules.listFilter`). It
// runs entirely client-side over the rows already on screen: the authored
// search fields query the case store, this narrows what came back.

"use client";
import { Icon } from "@iconify/react/offline";
import tablerSearch from "@iconify-icons/tabler/search";
import tablerX from "@iconify-icons/tabler/x";
import { useId, useRef } from "react";
import { Button } from "@/components/shadcn/button";
import { Input } from "@/components/shadcn/input";
import type { CaseListOrderPlan, Column } from "@/lib/domain";
import type { CaseListSortChoice } from "@/lib/preview/caseListSortMenu";
import type { ColumnDisplayContext } from "@/lib/preview/columnDisplay";
import type { CaseRowWithCalculated } from "@/lib/preview/engine/caseDataBindingTypes";
import {
	caseListFilterContext,
	caseListFilterFields,
	caseListFilterLoading,
	caseListOrderTermsForChoice,
	type DeferredSortFailure,
	deferredSortFailures,
	type ImageReference,
	orderTermsTie,
} from "@/lib/preview/engine/caseListFilterFields";
import {
	PreviewDataRefusal,
	readPreviewScreen,
} from "@/lib/preview/engine/dataRefusal";
import { filterTerms, rowFilterScore } from "@/lib/preview/listFilterMatch";
import type { PreviewPlatformRules } from "@/lib/preview/platform";
import { useDeferredFocus } from "@/lib/ui/hooks/useDeferredFocus";
import { useWorkerMessage } from "./WorkerText";

/** What the filter needs besides the text: the project space's fuzzy search,
 *  the platform's rule, whether the worker has changed the box since the list
 *  opened, and the path a device holds for each image a mapping shows. */
export interface ListFilterOptions {
	readonly fuzzy: boolean;
	readonly rules: Pick<PreviewPlatformRules, "listFilter" | "dayNumberEpoch">;
	/** Faster loading on the list enables the individual column choices. */
	readonly optimizations?: true;
	readonly edited: boolean;
	readonly imageReference: ImageReference;
	/** The worker's picks in the list's Sort by, which ordered the rows;
	 *  absent is the list's own order. */
	readonly sortChoice?: CaseListSortChoice;
}

/**
 * The rows that survive the filter text, as the platform shows them.
 *
 * A row's fields are what a device's filter reads
 * (`lib/preview/engine/caseListFilterFields.ts::caseListFilterFields`): the
 * template on ordinary lists or the sort value on optimized lists.
 *
 * The matches keep the given order with `fuzzy` off. With `fuzzy` on they
 * are stably re-sorted by ascending score: over the whole list under
 * `closest-first`, and under `closest-among-ties` within each run of matches
 * the rows' order ties on every term (`caseListOrderTermsForChoice`, `orderTermsTie`),
 * as Formplayer sorts the filter's closest-first matches again with a stable
 * sort by the order it shows: the worker's pick alone where there is one,
 * else the list's own (`EntityScreenHelper.initEntities`: `filterEntities`,
 * then `sortEntities` by `sortIndex` or the detail's sort fields). An empty text returns every row under `skipped`
 * and before the worker has edited the box or picked a sort. Android's
 * EntitySelectActivity calls filterByString after every pick, including
 * the one empty term an untouched box splits into. Text of separators alone
 * gives no terms, which every row passes.
 */
export function rowsMatchingFilterText<Row extends CaseRowWithCalculated>(
	columns: readonly Column[],
	rows: readonly Row[],
	filterText: string,
	display: ColumnDisplayContext,
	plan: CaseListOrderPlan | undefined,
	options: ListFilterOptions,
): readonly Row[] {
	const { listFilter, dayNumberEpoch } = options.rules;
	if (
		filterText === "" &&
		(listFilter.emptyText === "skipped" ||
			(!options.edited && !options.sortChoice?.picks.length))
	)
		return rows;
	const terms = filterTerms(filterText, listFilter.terms);
	if (terms.length === 0) return rows;
	const context = caseListFilterContext(columns, display);
	const loading = caseListFilterLoading(plan, options, listFilter.sortTextWhen);
	const matches = rows.flatMap((row) => {
		const verdict = rowFilterScore(
			terms,
			caseListFilterFields(
				row,
				context,
				plan,
				options.imageReference,
				loading,
				listFilter.failedSortStopsFuzzyMatch,
			),
			options.fuzzy,
		);
		return verdict.matches ? [{ row, score: verdict.score }] : [];
	});
	if (!options.fuzzy) return matches.map((match) => match.row);
	const byScore = (a: { score: number }, b: { score: number }) =>
		a.score - b.score;
	if (listFilter.fuzzyOrder === "closest-first")
		return matches.sort(byScore).map((match) => match.row);
	const ordered: Row[] = [];
	let run: { row: Row; score: number }[] = [];
	const orderTerms = caseListOrderTermsForChoice(
		plan,
		context,
		options.sortChoice,
		loading,
	);
	let runTerms: ReturnType<typeof orderTerms> = [];
	for (const match of matches) {
		const matchTerms = orderTerms(match.row);
		if (
			run.length > 0 &&
			!orderTermsTie(runTerms, matchTerms, dayNumberEpoch)
		) {
			for (const tied of run.sort(byScore)) ordered.push(tied.row);
			run = [];
		}
		if (run.length === 0) runTerms = matchTerms;
		run.push(match);
	}
	for (const tied of run.sort(byScore)) ordered.push(tied.row);
	return ordered;
}

/** EntityScreenHelper sorts after filtering. A failure in a sort
 * key matters only when two matches tie on every preceding key. Use the
 * store's exact prefix groups, including for a picked key with no prefix. */
function checkComparisons(rows: readonly CaseRowWithCalculated[]) {
	const failed = new Map<string, Map<string, DeferredSortFailure>>();
	for (const row of rows) {
		if (!row.sortPeers) continue;
		for (const [uuid, reason] of deferredSortFailures(row) ?? []) {
			const peer = row.sortPeers[uuid];
			if (peer === undefined) continue;
			const peers = failed.get(uuid) ?? new Map<string, DeferredSortFailure>();
			if (!peers.has(peer)) peers.set(peer, reason);
			failed.set(uuid, peers);
		}
	}
	if (!failed.size) return;
	// Every row carries the same UUIDs in active comparison order. A null
	// from a failed key can look like a tie to later speculative keys.
	// Report the first comparison the worker would actually need.
	for (const uuid of Object.keys(rows[0]?.sortPeers ?? {})) {
		const peers = failed.get(uuid);
		if (!peers) continue;
		const seen = new Set<string>();
		for (const row of rows) {
			const peer = row.sortPeers?.[uuid];
			if (peer === undefined) continue;
			const kind = peers.get(peer);
			if (kind === undefined) continue;
			if (seen.has(peer)) throw new PreviewDataRefusal({ kind });
			seen.add(peer);
		}
	}
}

/** Keep the original page for edits and Clear. A stopped filter has no
 * rows to count, group, map or choose, even on a partial match. */
export function readFilteredPage(
	...args: Parameters<typeof rowsMatchingFilterText>
) {
	const read = readPreviewScreen(() => {
		const rows = rowsMatchingFilterText(...args);
		checkComparisons(rows);
		return rows;
	});
	return read.kind === "read"
		? { rows: read.value, refusal: undefined }
		: { rows: [], refusal: read.refusal };
}

/**
 * The filter box itself. Fully controlled; the clear affordance only
 * appears once there's something to clear.
 */
export function ListFilterBox({
	value,
	onChange,
	onSubmit,
	resultCount,
	scope = "results",
}: {
	readonly value: string;
	readonly onChange: (next: string) => void;
	/** Web Apps can request the list even with an untouched empty box. */
	readonly onSubmit?: () => void;
	/** Rows surviving the filter: read out under the box only while
	 *  a filter is active, so the narrowing is never silent. */
	readonly resultCount?: number;
	/** A paged case list can only apply this CommCare-style client filter to
	 * the bounded rows on screen. Naming that scope prevents a zero result from
	 * pretending no matching case exists on another server page. */
	readonly scope?: "results" | "page";
}) {
	const message = useWorkerMessage();
	const id = useId();
	const inputRef = useRef<HTMLInputElement>(null);
	const deferFocus = useDeferredFocus();
	return (
		<div>
			<label
				htmlFor={id}
				className="mb-1.5 block text-[13px] font-medium text-nova-text-secondary"
			>
				{message(scope === "page" ? "filterPage" : "filterResults")}
			</label>
			<div className="relative">
				<Icon
					icon={tablerSearch}
					width="16"
					height="16"
					className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-nova-text-muted"
				/>
				<Input
					ref={inputRef}
					id={id}
					type="text"
					value={value}
					onChange={(e) => onChange(e.target.value)}
					onKeyDown={(event) => {
						if (
							onSubmit &&
							event.key === "Enter" &&
							!event.nativeEvent.isComposing
						) {
							event.preventDefault();
							onSubmit();
						}
					}}
					autoComplete="off"
					data-1p-ignore
					className="nova-focusable min-h-11 w-full rounded-lg border-pv-input-border bg-pv-surface pr-11 pl-9 text-[14px] text-nova-text dark:bg-pv-surface"
				/>
				{value !== "" && (
					<Button
						type="button"
						variant="ghost"
						onClick={() => {
							onChange("");
							deferFocus(() => inputRef.current?.focus());
						}}
						aria-label={message("clearFilter")}
						className="absolute inset-y-0 right-0 h-full w-11 rounded-lg text-nova-text-muted not-disabled:hover:bg-transparent"
					>
						<Icon icon={tablerX} width="14" height="14" />
					</Button>
				)}
			</div>
			{value !== "" && resultCount !== undefined && resultCount > 0 && (
				<p className="mt-2 text-xs text-nova-text-secondary" role="status">
					{message(scope === "page" ? "onThisPage" : "countShown", {
						count: message(
							resultCount === 1 ? "caseCountOne" : "caseCountMany",
							{ count: resultCount.toLocaleString() },
						),
					})}
				</p>
			)}
		</div>
	);
}
