/**
 * Resource-level case-list authoring: one coherent call can add known fields,
 * add known search inputs, set the available-case filter, compose the search
 * screen through the same root display fields as `setCaseSearchDisplay`, and
 * arrange all three visible sequences. The tool still emits only the existing
 * granular mutations and commits them as one guarded batch.
 */

import { z } from "zod";
import { calculatedSortMutations } from "@/lib/doc/calculatedSortMutations";
import { withWorkflowAfterInputChange } from "@/lib/doc/caseSearchConfigPatchMutations";
import { planSearchInputGroups } from "@/lib/doc/searchInputGroupMutations";
import { planSearchTakeawayDependents } from "@/lib/doc/searchReadDependents";
import { offerSearchNameMutations } from "@/lib/doc/searchResultsNaming";
import type { Mutation } from "@/lib/doc/types";
import {
	asUuid,
	type BlueprintDoc,
	CASE_LIST_EMPTY_TEXT_DEFAULT,
	CASE_LIST_SELECT_TEXT_DEFAULT,
	type CaseSearchConfig,
	calculatedSortSchema,
	caseListDeviceLookupSchema,
	caseListWordingSchema,
	caseListWordingUnitId,
	defaultSortBlanks,
	findAuthoredBlueprintIdentity,
	isOwnerOnlyCaseSearchConfig,
	type Module,
	otherRecordTypesSchema,
	searchOpensOnList,
	type TranslationUnitId,
	type Uuid,
} from "@/lib/domain";
import { caseNodeTestSchema } from "@/lib/domain/expression/types";
import {
	addColumnsMutation,
	addSearchInputsMutation,
	reorderColumnsMutation,
	reorderSearchInputsMutation,
	updateModuleMutations,
} from "../../blueprintHelpers";
import type { ToolInvocationContext } from "../../workspace/types";
import {
	applyClusterPatch,
	collapseUnauthoredCaseSearchConfig,
	DISPLAY_SLOT_NAMES,
	type DisplaySlotName,
	formsReadSearchInputSchema,
	pickAdvancedCluster,
	pickSearchActionIntent,
	searchWorkflowInputSchema,
	setCaseSearchDisplayBodySchema,
	snapshotCaseSearchConfig,
	storedSearchWorkflow,
} from "../case-search-config/shared";
import {
	applyToDoc,
	guardedMutate,
	type MutatingToolResult,
	toToolErrorResult,
} from "../common";
import {
	moduleAddressSchema,
	resolveModuleAddress,
} from "../shared/entityAddresses";
import type { ToolCallSummary } from "../shared/toolCallSummary";
import {
	CALCULATED_SEARCH_EXPRESSION_GUIDANCE,
	CASE_LIST_ORDER_GUIDANCE,
	columnInputSchema,
	columnListStateRefusal,
	newUuid,
	SEARCH_ANSWER_QUOTE_MARKS_GUIDANCE,
	searchInputDefInputSchema,
	stampColumnUuid,
	stampSearchInputUuid,
	uuidInputSchema,
} from "./shared";

const configureSearchDisplaySchema = setCaseSearchDisplayBodySchema.partial();

export const configureCaseListInputSchema = z
	.strictObject({
		...moduleAddressSchema.shape,
		additionalCaseTypes: otherRecordTypesSchema
			.nullable()
			.optional()
			.describe(
				"Other record types workers can choose on this menu. Choose defined types. A list can keep types without menus when none of its additional types has a menu. Inspect existing choices before replacing them. Clear with null.",
			),
		columns: z
			.array(columnInputSchema)
			.min(1)
			.optional()
			.describe(
				`Columns to add, in their initial Results and Details order. ${CALCULATED_SEARCH_EXPRESSION_GUIDANCE} ${CASE_LIST_ORDER_GUIDANCE}`,
			),
		calculatedSorts: z
			.array(
				z.strictObject({
					sortUuid: uuidInputSchema
						.optional()
						.describe(
							"Use the existing order calculation’s ID to change it. Leave this out for a new calculation.",
						),
					expression: calculatedSortSchema.shape.expression,
					direction: calculatedSortSchema.shape.direction,
					priority: calculatedSortSchema.shape.priority,
					comparator: calculatedSortSchema.shape.comparator,
					blanks: calculatedSortSchema.shape.blanks,
					label: calculatedSortSchema.shape.label,
				}),
			)
			.min(1)
			.optional()
			.describe(
				"Add or replace these independent Default order calculations. Priority is shared with column ordering. The optional label makes the calculation available in the worker’s Sort by menu.",
			),
		removeCalculatedSorts: z
			.array(uuidInputSchema)
			.min(1)
			.optional()
			.describe("IDs of independent order calculations to remove."),
		searchInputs: z
			.array(searchInputDefInputSchema)
			.min(1)
			.optional()
			.describe(
				`Known search inputs to add. Supply searchInputUuid when searchInputOrder in this call references the new input. ${SEARCH_ANSWER_QUOTE_MARKS_GUIDANCE}`,
			),
		filter: caseNodeTestSchema
			.nullable()
			.optional()
			.describe(
				"Replace the case-list filter. A condition chooses which open records appear. A number chooses a one-based position before display sorting. Set a separate Search condition when Search is enabled. Use null to clear the list filter.",
			),
		deviceLookup: caseListDeviceLookupSchema
			.nullable()
			.optional()
			.describe(
				"Open a companion Android app to search the case list. Give its action and lookup name, the arguments to send in order, and ordered fallback response names. An argument can hold fixed text, a worker-account value, a sum of two whole numbers, or a formula with a stable uuid. The arguments run before the worker picks a case. evaluateExtras keeps evaluation enabled on installations that would otherwise send the saved argument text. Set icon to a Project image asset ID, or keep the existing icon reference returned for this setup. To show confidence in a row layout, set resultHeading. An empty string shows scores with a blank heading. Keys match record IDs unless resultProperty names case_name or a property on any of the list’s record types. Use resultKeyAffixes when the companion adds fixed text to a key. To compute the full key for each case, set resultFormula and leave the property and affixes empty. Use null to remove the lookup. Omit it to keep the existing setup.",
			),
		emptyText: caseListWordingSchema
			.nullable()
			.optional()
			.describe(
				"What Results says when it holds no case. null restores the ordinary “List is empty.”; omission keeps it. Web Apps shows it, Android keeps its own wording, and the project space needs its empty case list text setting.",
			),
		selectButtonText: caseListWordingSchema
			.nullable()
			.optional()
			.describe(
				"The label of Continue after a worker chooses several cases. null restores the ordinary “Continue”; omission keeps it. Web Apps shows it, Android keeps its own wording.",
			),
		optimizations: z
			.boolean()
			.optional()
			.describe(
				"Turn faster loading on phones on or off. On lets a calculated or link column choose its loadBehavior; off clears every column's choice. The project space needs CommCare HQ's case list optimizations setting.",
			),
		...configureSearchDisplaySchema.shape,
		searchWorkflow: searchWorkflowInputSchema
			.optional()
			.describe(
				"Same as setCaseSearchAdvanced.searchWorkflow; omission keeps it.",
			),
		formsReadSearch: formsReadSearchInputSchema
			.optional()
			.describe(
				"Same as setCaseSearchAdvanced.formsReadSearch; omission keeps it.",
			),
		resultsColumnOrder: z
			.array(uuidInputSchema)
			.optional()
			.describe("Complete visible Results-field order after additions."),
		detailsColumnOrder: z
			.array(uuidInputSchema)
			.optional()
			.describe("Complete visible Details-field order after additions."),
		searchGroups: z
			.array(
				z.strictObject({
					groupUuid: uuidInputSchema.optional(),
					label: z
						.string()
						.trim()
						.describe(
							"A blank label groups the fields without a worker heading.",
						),
					searchInputUuids: z.array(uuidInputSchema),
					sharedLabelWith: uuidInputSchema
						.nullable()
						.optional()
						.describe(
							"Search field UUID sharing the worker label. The later row supplies it. Omit to keep the current link, or pass null to separate the labels.",
						),
				}),
			)
			.optional()
			.describe(
				"Replace the Search headings and their fields, in display order. Use each field UUID exactly once. Keep an existing heading’s UUID to preserve its translations. Pass an empty array for a flat list.",
			),
		searchInputOrder: z
			.array(uuidInputSchema)
			.optional()
			.describe(
				"Complete search-input order after additions, using existing UUIDs and any declared searchInputUuid values from this call.",
			),
	})
	.superRefine((input, ctx) => {
		const displaySlots = displaySlotsPresent(input);
		if (
			displaySlots.length > 0 &&
			displaySlots.length < DISPLAY_SLOT_NAMES.length
		) {
			const missing = DISPLAY_SLOT_NAMES.filter(
				(slot) => !displaySlots.includes(slot),
			);
			ctx.addIssue({
				code: "custom",
				path: [missing[0]],
				message: `The search-screen display is one complete cluster. Provide all four root fields together; use null to clear a slot. Missing: ${missing.join(", ")}.`,
			});
		}
		if (
			input.additionalCaseTypes === undefined &&
			input.columns === undefined &&
			input.calculatedSorts === undefined &&
			input.removeCalculatedSorts === undefined &&
			input.searchInputs === undefined &&
			input.searchWorkflow === undefined &&
			input.formsReadSearch === undefined &&
			!("filter" in input) &&
			input.deviceLookup === undefined &&
			input.emptyText === undefined &&
			input.selectButtonText === undefined &&
			input.optimizations === undefined &&
			displaySlots.length === 0 &&
			input.resultsColumnOrder === undefined &&
			input.detailsColumnOrder === undefined &&
			input.searchInputOrder === undefined &&
			input.searchGroups === undefined
		) {
			ctx.addIssue({
				code: "custom",
				message:
					"Configure at least one case-list resource: columns, search inputs, filter, the list's own text, search display, what the menu opens on, whether its forms read the search, or an order.",
			});
		}
	});

/** Whether some language other than the source holds its own text for `unit`. */
function hasTranslations(doc: BlueprintDoc, unit: TranslationUnitId): boolean {
	return Object.values(doc.localization?.translations ?? {}).some(
		(entries) => entries?.[unit] != null,
	);
}

export type ConfigureCaseListInput = z.infer<
	typeof configureCaseListInputSchema
>;

type SearchDisplayInput = z.infer<typeof setCaseSearchDisplayBodySchema>;

function displaySlotsPresent(
	input: Partial<Record<DisplaySlotName, unknown>>,
): DisplaySlotName[] {
	return DISPLAY_SLOT_NAMES.filter((slot) => slot in input);
}

function hasCompleteSearchDisplay(
	input: ConfigureCaseListInput,
): input is ConfigureCaseListInput & SearchDisplayInput {
	return DISPLAY_SLOT_NAMES.every(
		(slot) => slot in input && input[slot] !== undefined,
	);
}

export interface ConfigureCaseListSuccess {
	readonly ok: true;
	readonly columnUuids: readonly Uuid[];
	readonly calculatedSortUuids?: readonly Uuid[];
	readonly searchInputUuids: readonly Uuid[];
	readonly searchGroupUuids?: readonly Uuid[];
	readonly summary: ToolCallSummary;
}

export type ConfigureCaseListResult =
	| ConfigureCaseListSuccess
	| { readonly error: string };

function displayMutations(mod: Module, input: SearchDisplayInput): Mutation[] {
	const existing = snapshotCaseSearchConfig(mod);
	const displayPatch = applyClusterPatch(input, DISPLAY_SLOT_NAMES);
	const authoredDisplaySetting = Object.keys(displayPatch).length > 0;
	const candidate: CaseSearchConfig = {
		...pickAdvancedCluster(existing),
		...(!authoredDisplaySetting && pickSearchActionIntent(existing)),
		...displayPatch,
	};
	return updateModuleMutations(mod, {
		caseSearchConfig:
			collapseUnauthoredCaseSearchConfig(existing, candidate) ?? null,
	});
}

/**
 * Set what the menu opens on and whether its forms read the search, each
 * where the call states it, keeping every other Search setting. Search first
 * is the stored absence of `workflow`.
 */
function searchWorkflowMutations(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	mod: Module,
	input: Pick<ConfigureCaseListInput, "searchWorkflow" | "formsReadSearch">,
): { readonly mutations: Mutation[] } | { readonly error: string } {
	const existing = snapshotCaseSearchConfig(mod);
	if (existing !== undefined && isOwnerOnlyCaseSearchConfig(existing)) {
		if (
			(input.searchWorkflow === undefined ||
				input.searchWorkflow === "searchFirst") &&
			input.formsReadSearch !== true
		)
			return { mutations: [] };
		return {
			error: `Module "${mod.name}" only limits which cases are available and has no Search action, so there is no search for it to open on or for its forms to read. Add a search input first, then choose what the menu opens on.`,
		};
	}
	const workflow =
		input.searchWorkflow === undefined
			? existing?.workflow
			: storedSearchWorkflow(input.searchWorkflow);
	const keepsInline =
		input.formsReadSearch === undefined
			? existing?.formsReadSearch === true ||
				existing?.inactiveFormsReadSearch === true
			: input.formsReadSearch === true;
	const formsReadSearch = keepsInline && !searchOpensOnList(workflow);
	if (searchOpensOnList(workflow) && input.formsReadSearch === true) {
		return {
			error: searchOpensOnList(input.searchWorkflow)
				? `Module "${mod.name}" can't open on its case list while its forms read the search, because the search runs as a form opens only after the worker searched. Set formsReadSearch to null in the same call, or choose searchFirst or skipToResults.`
				: `Module "${mod.name}" opens on its case list (listFirst), where its forms can't read the search. Set searchWorkflow to searchFirst or skipToResults in the same call, then turn formsReadSearch on.`,
		};
	}
	if (existing?.formsReadSearch === true && !formsReadSearch) {
		const dependents = planSearchTakeawayDependents(
			doc,
			moduleUuid,
			"forms-read-search",
		);
		if (dependents.kind === "blocked") return { error: dependents.message };
	}
	const {
		workflow: _workflow,
		formsReadSearch: _formsReadSearch,
		inactiveFormsReadSearch: _inactiveFormsReadSearch,
		...rest
	} = existing ?? {};
	const candidate: CaseSearchConfig = {
		...rest,
		...(workflow !== undefined && { workflow }),
		...(formsReadSearch && { formsReadSearch: true as const }),
		...(keepsInline &&
			!formsReadSearch && { inactiveFormsReadSearch: true as const }),
	};
	return {
		mutations: [
			// Turning it on, or back on from a kept setting, gives the menu a
			// fresh search results name where a related menu already holds
			// its name, as every editor does (`formsReadSearchOnMutations`).
			...(formsReadSearch && existing?.formsReadSearch !== true
				? offerSearchNameMutations(doc, moduleUuid, { turnsInline: true })
				: []),
			...updateModuleMutations(mod, {
				caseSearchConfig:
					collapseUnauthoredCaseSearchConfig(existing, candidate) ?? null,
			}),
		],
	};
}

export const configureCaseListTool = {
	description:
		"Configure Results, Details and Search together: add columns or Search questions, set the filter and arrange each screen. Supply all four Search display settings together; omit other parts to keep them.",
	inputSchema: configureCaseListInputSchema,
	async execute(
		input: ConfigureCaseListInput,
		ctx: ToolInvocationContext,
	): Promise<MutatingToolResult<ConfigureCaseListResult>> {
		const doc = ctx.snapshot.doc;
		try {
			const address = resolveModuleAddress(doc, input);
			if (!address.ok) {
				return {
					kind: "mutate",
					mutations: [],
					result: { error: address.error },
				};
			}
			const { moduleUuid, module: originalModule } = address;
			const listStateRefusal = (input.columns ?? [])
				.map(columnListStateRefusal)
				.find((refusal) => refusal !== undefined);
			if (listStateRefusal !== undefined) {
				return {
					kind: "mutate",
					mutations: [],
					result: { error: listStateRefusal },
				};
			}
			const columnUuids = (input.columns ?? []).map((column) =>
				column.columnUuid === undefined ? newUuid() : asUuid(column.columnUuid),
			);
			const searchInputUuids = (input.searchInputs ?? []).map((searchInput) =>
				searchInput.searchInputUuid === undefined
					? newUuid()
					: asUuid(searchInput.searchInputUuid),
			);
			const createdUuids = [...columnUuids, ...searchInputUuids];
			const collision = createdUuids.find(
				(uuid, index) =>
					createdUuids.indexOf(uuid) !== index ||
					findAuthoredBlueprintIdentity(doc, uuid) !== undefined,
			);
			if (collision !== undefined) {
				return {
					kind: "mutate",
					mutations: [],
					result: {
						error: `UUID "${collision}" is duplicated in this call or already belongs to an authored object.`,
					},
				};
			}

			const mutations: Mutation[] = [];
			let workingModule = originalModule;
			const append = (next: readonly Mutation[]): void => {
				mutations.push(...next);
				workingModule = applyToDoc(doc, mutations).modules[moduleUuid];
			};

			if (input.columns !== undefined) {
				append(
					addColumnsMutation(
						workingModule,
						input.columns.map((column, index) =>
							stampColumnUuid(column, columnUuids[index], doc),
						),
					).mutations,
				);
			}
			const sortUuids = (input.calculatedSorts ?? []).map((rule) =>
				rule.sortUuid === undefined ? newUuid() : asUuid(rule.sortUuid),
			);
			if (input.calculatedSorts || input.removeCalculatedSorts) {
				const before = workingModule.caseListConfig?.calculatedSorts ?? [];
				const removals = new Set(
					(input.removeCalculatedSorts ?? []).map(asUuid),
				);
				if (
					removals.size !== (input.removeCalculatedSorts?.length ?? 0) ||
					[...removals].some(
						(uuid) => !before.some((rule) => rule.uuid === uuid),
					) ||
					new Set(sortUuids).size !== sortUuids.length ||
					sortUuids.some((uuid) => removals.has(uuid))
				) {
					return {
						kind: "mutate",
						mutations: [],
						result: {
							error:
								"Each order calculation can be changed once in a call. Remove a calculation that this menu already holds.",
						},
					};
				}
				const next = new Map(
					before
						.filter((rule) => !removals.has(rule.uuid))
						.map((rule) => [rule.uuid, rule]),
				);
				for (const [i, inputRule] of (input.calculatedSorts ?? []).entries()) {
					const { sortUuid: _id, blanks, ...values } = inputRule;
					const uuid = sortUuids[i];
					if (
						createdUuids.includes(uuid) ||
						(!next.has(uuid) && findAuthoredBlueprintIdentity(doc, uuid))
					) {
						return {
							kind: "mutate",
							mutations: [],
							result: {
								error:
									"This ID already belongs to another part of the app. Choose a calculation from this menu or add a new one.",
							},
						};
					}
					next.set(uuid, {
						uuid,
						...values,
						...(blanks !== undefined &&
							blanks !== defaultSortBlanks(values.direction) && { blanks }),
					});
				}
				append(calculatedSortMutations(moduleUuid, before, [...next.values()]));
			}
			if (input.searchInputs !== undefined) {
				append(
					addSearchInputsMutation(
						workingModule,
						input.searchInputs.map((searchInput, index) =>
							stampSearchInputUuid(searchInput, searchInputUuids[index]),
						),
					).mutations,
				);
			}
			if (
				input.additionalCaseTypes !== undefined &&
				(workingModule.caseListConfig || input.additionalCaseTypes !== null)
			) {
				if (!workingModule.caseListConfig)
					append([
						{
							kind: "updateModule",
							uuid: moduleUuid,
							patch: {},
							ensureCaseListConfig: true,
						},
					]);
				append([
					{
						kind: "setCaseListMeta",
						uuid: moduleUuid,
						patch: { additionalCaseTypes: input.additionalCaseTypes },
					},
				]);
			}
			if ("filter" in input) {
				append([
					{
						kind: "setCaseListMeta",
						uuid: moduleUuid,
						patch: { filter: input.filter ?? null },
					},
				]);
			}
			if (input.deviceLookup !== undefined)
				append([
					{
						kind: "setCaseListMeta",
						uuid: moduleUuid,
						patch: { deviceLookup: input.deviceLookup },
					},
				]);
			const wording: {
				emptyText?: string | null;
				selectButtonText?: string | null;
			} = {};
			for (const [key, fallback] of [
				["emptyText", CASE_LIST_EMPTY_TEXT_DEFAULT],
				["selectButtonText", CASE_LIST_SELECT_TEXT_DEFAULT],
			] as const) {
				const value = input[key];
				if (value === undefined) continue;
				// The ordinary text in the source language with no other language's
				// own is no text of the list's.
				const ordinary =
					value === null ||
					(value.trim() === fallback &&
						!hasTranslations(
							doc,
							caseListWordingUnitId(
								moduleUuid,
								key === "emptyText" ? "empty" : "select",
							),
						));
				wording[key] = ordinary ? null : value.trim();
			}
			if (input.optimizations === true)
				append([
					{
						kind: "setCaseListMeta",
						uuid: moduleUuid,
						patch: { optimizations: true },
					},
				]);
			if (input.optimizations === false) {
				// Every column's choice goes in the same batch as the switch.
				const columns = workingModule.caseListConfig?.columns ?? [];
				const cleared: Mutation[] = columns.flatMap((column) => {
					if (!("loadBehavior" in column) || column.loadBehavior === undefined)
						return [];
					const {
						loadBehavior: _cleared,
						uuid,
						sort: _sort,
						tile: _tile,
						visibleInList: _list,
						visibleInDetail: _detail,
						notOnList: _notOnList,
						...content
					} = column;
					return [
						{
							kind: "updateColumn" as const,
							moduleUuid,
							uuid,
							column: content,
						},
					];
				});
				append([
					...cleared,
					{
						kind: "setCaseListMeta",
						uuid: moduleUuid,
						patch: { optimizations: null },
					},
				]);
			}
			if (Object.keys(wording).length > 0)
				append([{ kind: "setCaseListMeta", uuid: moduleUuid, patch: wording }]);
			if (hasCompleteSearchDisplay(input)) {
				append(displayMutations(workingModule, input));
			}
			if (
				input.searchWorkflow !== undefined ||
				input.formsReadSearch !== undefined
			) {
				const workflow = searchWorkflowMutations(
					doc,
					moduleUuid,
					workingModule,
					input,
				);
				if ("error" in workflow) {
					return {
						kind: "mutate",
						mutations: [],
						result: { error: workflow.error },
					};
				}
				append(workflow.mutations);
			}

			for (const [order, surface] of [
				[input.resultsColumnOrder, "list"],
				[input.detailsColumnOrder, "detail"],
			] as const) {
				if (order === undefined) continue;
				const result = reorderColumnsMutation(
					workingModule,
					order.map(asUuid),
					surface,
				);
				if ("error" in result) {
					return {
						kind: "mutate",
						mutations: [],
						result: { error: result.error },
					};
				}
				append(result.mutations);
			}
			if (input.searchInputOrder !== undefined) {
				const result = reorderSearchInputsMutation(
					workingModule,
					input.searchInputOrder.map(asUuid),
				);
				if ("error" in result) {
					return {
						kind: "mutate",
						mutations: [],
						result: { error: result.error },
					};
				}
				append(result.mutations);
			}

			const groups = input.searchGroups?.map((group) => ({
				uuid:
					group.groupUuid === undefined ? newUuid() : asUuid(group.groupUuid),
				label: group.label,
				inputs: group.searchInputUuids.map(asUuid),
				...(group.sharedLabelWith !== undefined && {
					sharedLabelWith:
						group.sharedLabelWith === null
							? null
							: asUuid(group.sharedLabelWith),
				}),
			}));
			if (groups !== undefined) {
				const config = workingModule.caseListConfig;
				const result =
					config && planSearchInputGroups(moduleUuid, config, groups);

				if (!result || "error" in result)
					return {
						kind: "mutate",
						mutations: [],
						result: {
							error:
								result && "error" in result
									? result.error
									: "Add Search fields before grouping them.",
						},
					};
				append(result.mutations);
			}

			// A call that leaves a search with nothing to fill in and no chosen
			// workflow, where the menu had a Search field to fill in or no
			// search, opens the menu on its results; a call that states the
			// workflow keeps the one it states.
			const commit = await guardedMutate(
				ctx,
				input.searchWorkflow === undefined
					? withWorkflowAfterInputChange(doc, mutations)
					: mutations,
				`module:${moduleUuid}:caseList:configure`,
			);
			if (!commit.ok) {
				return {
					kind: "mutate",
					mutations: [],
					result: { error: commit.error },
				};
			}

			return {
				kind: "mutate",
				mutations: commit.mutations,
				result: {
					ok: true,
					columnUuids,
					...(input.calculatedSorts && { calculatedSortUuids: sortUuids }),
					searchInputUuids,
					...(groups && {
						searchGroupUuids: groups.map((group) => group.uuid),
					}),
					summary: { location: originalModule.name },
				},
			};
		} catch (error) {
			return toToolErrorResult(error);
		}
	},
};
