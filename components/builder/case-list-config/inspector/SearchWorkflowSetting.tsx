// components/builder/case-list-config/inspector/SearchWorkflowSetting.tsx
//
// When this menu opens: the Search panel's choice of what a worker sees
// first (`caseSearchConfig.workflow`), and, under Search first and Results
// first, whether the menu's forms read the search (`formsReadSearch`), and
// under Case list first a kept one (`inactiveFormsReadSearch`). Every
// choice is offered by where the app runs and by the gate, disabled with the
// reason rather than withheld; a stored choice shows as it is. The patches,
// the reasons and the words live in the pure `searchWorkflowModel.ts`.

"use client";

import { useCallback, useId } from "react";
import { ToggleRow } from "@/components/builder/inspector/inspectorChrome";
import { PlatformNoteRow } from "@/components/builder/shared/PlatformNoteRow";
import { useBlueprintDocApi } from "@/lib/doc/hooks/useBlueprintDoc";
import { useBlueprintMutations } from "@/lib/doc/hooks/useBlueprintMutations";
import { useDeclaredPlatforms } from "@/lib/doc/hooks/useDeclaredPlatforms";
import { useModule } from "@/lib/doc/hooks/useEntity";
import { useOfferedBatchRefusals } from "@/lib/doc/hooks/useOfferedBatchRefusals";
import type { BlueprintDoc, Mutation } from "@/lib/doc/types";
import {
	type OrdinaryCaseSearchConfig,
	type SearchWorkflow,
	searchOpensOnList,
	searchWorkflow,
	type Uuid,
} from "@/lib/domain";
import { platformRefusal } from "@/lib/domain/platforms";
import { useCanEdit } from "@/lib/session/hooks";
import { selectableSegmentCls } from "@/lib/styles";
import { cn } from "@/lib/utils";
import {
	FORMS_READ_SEARCH_LABEL,
	FORMS_READ_SEARCH_LINE,
	formsReadSearchMutations,
	formsReadSearchOffered,
	formsReadSearchRefusal,
	KEPT_FORMS_READ_SEARCH_LINE,
	keptFormsReadSearchOffered,
	keptFormsReadSearchOffMutations,
	SEARCH_WORKFLOW_CHOICES,
	SEARCH_WORKFLOW_LEGEND,
	searchWorkflowChoiceRefusal,
	searchWorkflowMutations,
	searchWorkflowNoteFeature,
} from "./searchWorkflowModel";

type OfferKey =
	| SearchWorkflow
	| "formsReadSearch"
	| "keptFormsReadSearch"
	| "searchOnClear"
	| "resultRecordTypes";

function searchOnClearMutations(moduleUuid: Uuid, on: boolean): Mutation[] {
	return [
		{
			kind: "updateModule",
			uuid: moduleUuid,
			patch: {},
			caseSearchConfigPatch: { searchOnClear: on ? true : null },
		},
	];
}

function searchResultRecordTypeMutations(
	moduleUuid: Uuid,
	primaryOnly: boolean,
): Mutation[] {
	return [
		{
			kind: "updateModule",
			uuid: moduleUuid,
			patch: {},
			caseSearchConfigPatch: {
				resultRecordTypes: primaryOnly ? "primary-only" : null,
			},
		},
	];
}

export function SearchWorkflowSetting({
	moduleUuid,
	value,
}: {
	readonly moduleUuid: Uuid;
	/** The module's effective ordinary search; this setting shows only
	 *  while the Search action exists. */
	readonly value: OrdinaryCaseSearchConfig;
}) {
	const canEdit = useCanEdit();
	const platforms = useDeclaredPlatforms();
	const docApi = useBlueprintDocApi();
	const { commitMany } = useBlueprintMutations();
	const groupName = useId();
	const legendId = useId();
	const current = searchWorkflow(value);
	const landing = searchOpensOnList(current) ? "listFirst" : current;
	const defaultResultsChoice =
		current === "listFirstWithDefaultResults"
			? "listFirst"
			: "listFirstWithDefaultResults";
	const menu = useModule(moduleUuid);
	const formSource = useModule(menu?.formsFromMenu?.menuUuid ?? moduleUuid);
	const heldAdvanced = (formSource ?? menu)?.heldKind === "advanced";
	const formsOn = value.formsReadSearch === true;
	const formsKept = keptFormsReadSearchOffered(current, value);
	const searchOnClear = value.searchOnClear === true;
	const primaryResultsOnly = value.resultRecordTypes === "primary-only";
	const ordinarySelection = !formsOn && value.projectSearch === undefined;

	/* Each choice the declaration offers, and the switch, asks the gate
	 * about its exact batch; a choice a platform can't run already has its
	 * reason and costs the gate nothing. */
	const plan = useCallback(
		(doc: BlueprintDoc) => {
			const batches: Partial<Record<OfferKey, readonly Mutation[]>> = {};
			for (const choice of SEARCH_WORKFLOW_CHOICES) {
				if (choice.workflow === landing) continue;
				if (platformRefusal(choice.feature, platforms) !== undefined) continue;
				batches[choice.workflow] = searchWorkflowMutations(
					doc,
					moduleUuid,
					choice.workflow,
					value,
				);
			}
			if (
				formsReadSearchOffered(current) &&
				(formsOn ||
					heldAdvanced ||
					platformRefusal("forms-read-search", platforms) === undefined)
			)
				batches.formsReadSearch = formsReadSearchMutations(
					doc,
					moduleUuid,
					!formsOn,
				);
			if (searchOpensOnList(current))
				batches[defaultResultsChoice] = searchWorkflowMutations(
					doc,
					moduleUuid,
					defaultResultsChoice,
					value,
				);
			if (formsKept)
				batches.keptFormsReadSearch =
					keptFormsReadSearchOffMutations(moduleUuid);
			batches.searchOnClear = searchOnClearMutations(
				moduleUuid,
				!searchOnClear,
			);
			if (ordinarySelection)
				batches.resultRecordTypes = searchResultRecordTypeMutations(
					moduleUuid,
					!primaryResultsOnly,
				);
			return batches;
		},
		[
			current,
			defaultResultsChoice,
			formsKept,
			formsOn,
			heldAdvanced,
			landing,
			moduleUuid,
			ordinarySelection,
			platforms,
			primaryResultsOnly,
			searchOnClear,
			value,
		],
	);
	const gate = useOfferedBatchRefusals<OfferKey>(plan, canEdit);

	const choose = (workflow: SearchWorkflow) => {
		if (workflow === current) return;
		commitMany(
			searchWorkflowMutations(
				docApi.getState().doc,
				moduleUuid,
				workflow,
				value,
			),
		);
	};
	const setFormsReadSearch = (on: boolean) => {
		if (on === formsOn) return;
		const mutations = formsReadSearchMutations(
			docApi.getState().doc,
			moduleUuid,
			on,
		);
		if (mutations.length > 0) commitMany(mutations);
	};
	const noteFeature = searchWorkflowNoteFeature(current);
	const switchRefusal = heldAdvanced
		? gate.formsReadSearch
		: formsReadSearchRefusal(formsOn, platforms, gate.formsReadSearch);

	return (
		<div className="space-y-2" data-search-workflow-setting={current}>
			<fieldset aria-labelledby={legendId} className="min-w-0">
				<legend
					id={legendId}
					className="mb-1.5 block px-1 text-[13px] font-medium text-nova-text-secondary"
				>
					{SEARCH_WORKFLOW_LEGEND}
				</legend>
				<div className="grid gap-1 rounded-2xl bg-nova-deep/50 p-1">
					{SEARCH_WORKFLOW_CHOICES.map((choice) => {
						const selected = choice.workflow === landing;
						const refusal = searchWorkflowChoiceRefusal(
							choice,
							landing,
							platforms,
							gate[choice.workflow],
						);
						const disabled = !canEdit || refusal !== undefined;
						return (
							<label
								key={choice.workflow}
								data-search-workflow-choice={choice.workflow}
								className={cn(
									selectableSegmentCls(selected),
									"h-auto flex-col items-start justify-start gap-0.5 py-2 text-left whitespace-normal has-[input:focus-visible]:border-nova-ring has-[input:focus-visible]:shadow-(--focus-ring)",
									disabled && "cursor-not-allowed opacity-(--disabled-opacity)",
								)}
							>
								<input
									type="radio"
									name={groupName}
									value={choice.workflow}
									checked={selected}
									disabled={disabled}
									onChange={() => choose(choice.workflow)}
									className="sr-only"
								/>
								<span className="text-[14px] font-medium">{choice.label}</span>
								<span className="text-[13px] leading-snug text-nova-text-muted">
									{choice.line}
								</span>
								{refusal !== undefined && (
									<span className="text-[13px] leading-snug text-nova-text-muted">
										{refusal}
									</span>
								)}
							</label>
						);
					})}
				</div>
			</fieldset>

			{noteFeature !== undefined && (
				<PlatformNoteRow features={[noteFeature]} className="px-1" />
			)}

			{searchOpensOnList(current) && (
				<ToggleRow
					label="Request default search results"
					description="Keeps this preference when you publish. On Android, workers still enter their search and choose Search All Cases."
					checked={current === "listFirstWithDefaultResults"}
					onChange={() => choose(defaultResultsChoice)}
					disabledReason={
						canEdit
							? gate[defaultResultsChoice]
							: "Project editors can change this setting."
					}
				/>
			)}

			<ToggleRow
				label="Search again after clearing"
				description={
					value.searchOnClear === "inactive"
						? "CommCare HQ keeps this setting, but the project space currently clears the fields without running Search."
						: "On a desktop Web Apps screen, clearing the search fields also requests fresh results."
				}
				checked={searchOnClear}
				onChange={(on) => commitMany(searchOnClearMutations(moduleUuid, on))}
				disabledReason={
					canEdit
						? gate.searchOnClear
						: "Project editors can change this setting."
				}
			/>

			{ordinarySelection && (
				<ToggleRow
					label="Offer only the main record type in Search"
					description="Workers can still browse the other record types in the case list. Search still includes them in its request."
					checked={primaryResultsOnly}
					onChange={(primaryOnly) =>
						commitMany(searchResultRecordTypeMutations(moduleUuid, primaryOnly))
					}
					disabledReason={
						canEdit
							? gate.resultRecordTypes
							: "Project editors can change this setting."
					}
				/>
			)}

			{formsKept && (
				<div data-forms-read-search="kept">
					<ToggleRow
						label={FORMS_READ_SEARCH_LABEL}
						description={KEPT_FORMS_READ_SEARCH_LINE}
						checked
						onChange={(on) => {
							if (!on) commitMany(keptFormsReadSearchOffMutations(moduleUuid));
						}}
						disabledReason={
							canEdit
								? gate.keptFormsReadSearch
								: "Project editors can change this setting."
						}
					/>
				</div>
			)}

			{formsReadSearchOffered(current) && (
				<div data-forms-read-search={formsOn ? "true" : "false"}>
					<ToggleRow
						label={FORMS_READ_SEARCH_LABEL}
						description={
							heldAdvanced
								? "CommCare keeps this setting. Workers opening an advanced form still choose from the cases on their device, then CommCare checks whether that case needs to sync."
								: FORMS_READ_SEARCH_LINE
						}
						checked={formsOn}
						onChange={setFormsReadSearch}
						disabledReason={switchRefusal}
					/>
				</div>
			)}
		</div>
	);
}
