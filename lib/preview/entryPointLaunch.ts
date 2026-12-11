import { entryPointRequirements } from "@/lib/doc/entryPointProjection";
import {
	type BlueprintDoc,
	entrySelectionKey,
	matchSuppliedEntrySelections,
	moduleEntriesOffTheMenu,
	moduleFormsReadSearch,
	moduleHasOwnScreen,
	type SuppliedCaseCreation,
	suppliedCreationIssue,
	type Uuid,
} from "@/lib/domain";
import {
	formCaseSelections,
	ownFormSelectionIndex,
} from "@/lib/domain/advancedEntryDatums";
import { entryPointInventory } from "@/lib/domain/entryPoints";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { menuOffersRecordType } from "@/lib/domain/modules";
import { previewExpressionContext } from "@/lib/preview/engine/expressionContext";
import type {
	PreviewEntryChoice,
	PreviewMenuCaseSelection,
} from "@/lib/session/types";
import { parentCaseConstraint } from "./caseSelectionNavigation";
import { caseRowToFormPreload } from "./engine/caseDataBindingClient";
import { readPreviewScreen } from "./engine/dataRefusal";
import {
	formDisplayVisibility,
	moduleDisplayVisibility,
	type NavigationDeviceCases,
	navigationSelectedCase,
} from "./engine/displayConditionEvaluation";
import { caseListStepSession } from "./engine/entrySessionData";
import { carriedFirstMenuSelection } from "./engine/frameLanding";
import type { PreviewSearchSessionValues } from "./engine/identity";
import type { PreviewLookupStatus } from "./engine/useLookupPreviewData";
import type { CaseDatabaseSnapshot } from "./engine/xpathInstances";
import type {
	EntryPointSelection,
	PreparedEntryPointLaunch,
} from "./entryPointLaunchTypes";
import {
	previewContributorGatingModules,
	previewMenuCaseContext,
	previewScreenPath,
} from "./menuProjection";
import type { PreviewPlatformRules } from "./platform";

/** What Preview says when a form off the menu is launched from an entry point
 * that does not ignore display conditions. Only Web Apps reaches it: Android
 * ignores display conditions on an entry point. */
/** A condition on the way to the destination reads data the worker's device
 *  lacks, so Web Apps' navigation stops on the screen that reads it, as
 *  Formplayer's does when a menu it walks fails to load
 *  (`engine/dataRefusal.ts`). */
export const ENTRY_POINT_DATA_REFUSAL =
	"This destination reads worker information the selected Preview worker doesn't have, such as a place, so a phone stops on the way to it. You can give the worker a place under Users and personas in App setup, or preview as a persona who has one.";

export const FORM_OFF_THE_MENU_ENTRY_POINT_REFUSAL =
	"This form is off the menu, and in Web Apps an entry point opens it only when the entry point ignores display conditions. You can set it to ignore them.";

/** Pure admission over one authorized device snapshot. No selection can fall
 * through to ordinary Preview's first-case convenience behavior. */
export function prepareEntryPointLaunch(args: {
	readonly doc: BlueprintDoc;
	readonly entryPointUuid: Uuid;
	readonly expectedSeq: number;
	readonly personaUuid?: string;
	readonly selections: readonly EntryPointSelection[];
	readonly creations?: readonly SuppliedCaseCreation[];
	/** Web Apps checks visibility on its restore after the claim posts. */
	readonly waitForClaimBeforeVisibility?: true;
	/** Web Apps checks the complete list predicate, including the parent, on
	 * the server as it rebuilds a plain scalar datum. */
	readonly verifyParentInBrowseDatum?: true;
	readonly database: CaseDatabaseSnapshot;
	/** The chosen cases this worker's device does not hold, read from the
	 *  Project past the worker's restore (`onlyOutsideRestore`). */
	readonly notHeld: CaseDatabaseSnapshot;
	readonly session: PreviewSearchSessionValues;
	readonly lookup: PreviewLookupStatus;
	/** The platform Preview plays: whether display conditions hold, whether
	 *  the launch claims its cases, what a case the phone lacks does, and
	 *  whether a case chosen before the first menu stays in the session. */
	readonly rules: Pick<
		PreviewPlatformRules,
		| "entryPointDisplayConditions"
		| "entryPointClaims"
		| "entryPointCaseNotHeld"
		| "poppedEntrySelections"
		| "severalCaseSelection"
	>;
}): PreparedEntryPointLaunch {
	const refuse = (message: string): PreparedEntryPointLaunch => ({
		kind: "refused",
		message,
	});
	const item = entryPointInventory(args.doc).find(
		(item) => item.entryPoint.uuid === args.entryPointUuid,
	);
	if (!item)
		return refuse("This entry point changed. Reload the app and try again.");
	const projection = entryPointRequirements(args.doc, item.target);
	if (!projection.available) return refuse(projection.message);
	const required = projection.requiredSelections;
	const creations = args.creations ?? [];
	const creationIssue = suppliedCreationIssue(
		projection.requiredCreations,
		creations,
	);
	if (creationIssue) return refuse(creationIssue);
	const supplied = matchSuppliedEntrySelections(required, args.selections);
	if (!supplied)
		return refuse("Choose cases for each required selection and try again.");
	const rows = new Map(args.database.rows.map((row) => [row.case_id, row]));
	const unavailableIds = new Set([
		...rows.keys(),
		...args.notHeld.rows.map((row) => row.case_id),
	]);
	if (creations.some((row) => unavailableIds.has(row.caseId)))
		return refuse(
			"A new case ID is already in use. Choose a different ID before opening the link.",
		);
	const outsideRows = new Map(
		args.notHeld.rows
			.filter((row) => !rows.has(row.case_id))
			.map((row) => [row.case_id, row]),
	);
	/* A case the worker's device lacks: Web Apps claims it, so the form reads
	 * it with its saved values; Android opens the form with blank preloads,
	 * as Core checks only the datum's key. */
	const blankCaseIds: string[] = [];
	// This plan crosses a Server Action boundary; React requires plain objects.
	const menuSelections: Record<string, PreviewMenuCaseSelection> = {};
	const firstMenuSelections: Record<string, PreviewMenuCaseSelection> = {};
	const entryChoices: PreviewEntryChoice[] = [];
	for (const [index, requirement] of required.entries()) {
		const selection = supplied[index];
		// Formplayer instantiates every argument value in its supplied
		// order. The limit on the list only governs the worker's checks.
		if (
			requirement.cardinality === "multiple" &&
			!args.rules.severalCaseSelection
		)
			return refuse("Open this link in Web Apps to supply several cases.");
		if (
			!selection ||
			selection.caseIds.length === 0 ||
			(requirement.cardinality === "one" && selection.caseIds.length !== 1) ||
			selection.caseIds.some((id) => !id)
		)
			return refuse("Choose the required cases and try again.");
		if (
			requirement.cardinality === "multiple" &&
			selection.caseIds.some((id) => id.includes(","))
		)
			return refuse(
				"Choose case IDs with no commas for a link that takes several cases.",
			);
		const selectedRows = selection.caseIds.map(
			(id) => rows.get(id) ?? outsideRows.get(id),
		);
		if (
			selectedRows.some(
				(row) =>
					!row ||
					!menuOffersRecordType(
						menuWithInheritedCaseSettings(args.doc, requirement.moduleUuid),
						row.case_type,
					),
			)
		)
			return refuse(
				"One or more cases are unavailable to this Preview worker. Choose cases this worker has. Preview uses this worker’s cases, including ones they chose from a search.",
			);
		const menuChoice = {
			caseType: requirement.caseType,
			cases: selectedRows.map((row) => {
				if (!row)
					throw new Error("Selected case disappeared from immutable snapshot.");
				const blank =
					!rows.has(row.case_id) &&
					args.rules.entryPointCaseNotHeld === "opens-blank";
				if (blank) blankCaseIds.push(row.case_id);
				return {
					caseId: row.case_id,
					...(row.case_type !== requirement.caseType && {
						caseType: row.case_type,
					}),
					caseName: blank ? "" : row.case_name,
					caseProperties: blank
						? {}
						: Object.fromEntries(caseRowToFormPreload(row)),
				};
			}),
		};
		menuSelections[entrySelectionKey(requirement)] = menuChoice;
		menuSelections[requirement.moduleUuid] ??= menuChoice;
		if (requirement.selectionUuid) {
			const [choice] = menuChoice.cases;
			if (choice)
				entryChoices.push({
					...choice,
					selectionUuid: requirement.selectionUuid,
				});
		}
		for (const recipient of requirement.destinationConsumers ?? [])
			menuSelections[recipient] = carriedFirstMenuSelection(
				menuChoice,
				requirement.moduleUuid,
			);
		for (const recipient of requirement.firstMenuConsumers ?? []) {
			if (args.rules.poppedEntrySelections === "session")
				firstMenuSelections[recipient] =
					recipient === requirement.moduleUuid
						? menuChoice
						: carriedFirstMenuSelection(menuChoice, requirement.moduleUuid);
		}
	}
	for (const requirement of required) {
		if (
			requirement.selectionUuid !== undefined ||
			(args.verifyParentInBrowseDatum && requirement.cardinality === "one") ||
			args.doc.modules[requirement.moduleUuid]?.parentCaseModuleUuid ===
				undefined
		)
			continue;
		const { parentCase } = previewMenuCaseContext(
			{ ...args.doc, caseTypes: args.doc.caseTypes ?? [] },
			requirement.moduleUuid,
			menuSelections,
		);
		const constraint = parentCaseConstraint(
			args.doc,
			requirement.moduleUuid,
			parentCase,
		);
		if (!constraint)
			return refuse(
				"This entry point needs a parent case selection. Reload the app and try again.",
			);
		for (const choice of menuSelections[requirement.moduleUuid].cases) {
			const indices = rows.has(choice.caseId)
				? args.database.indices
				: args.notHeld.indices;
			const linked = indices.some(
				(edge) =>
					edge.case_id === choice.caseId &&
					edge.depth === 1 &&
					constraint.caseIds.includes(edge.ancestor_id) &&
					(constraint.index === undefined
						? edge.relationship !== "extension"
						: edge.identifier === constraint.index),
			);
			if (!linked)
				return refuse(
					"Choose child cases that belong to the selected parent cases.",
				);
		}
	}

	const target = item.target;
	const ownIndex =
		target.kind === "form" && entryChoices.length > 0
			? ownFormSelectionIndex(args.doc, target.formUuid)
			: undefined;
	const ownSelection =
		target.kind === "form" && ownIndex !== undefined
			? formCaseSelections(args.doc, target.formUuid)[ownIndex]?.uuid
			: undefined;
	const ownEntryChoice = entryChoices.find(
		({ selectionUuid }) => selectionUuid === ownSelection,
	);
	const deviceCases: NavigationDeviceCases = {
		snapshot: args.database,
		caseTypes: args.doc.caseTypes ?? [],
	};
	/* Android ignores display conditions on an entry point (commcare-android
	 * holds no reader of `Endpoint.isRespectRelevancy`); Web Apps keeps them
	 * unless the entry point ignores them. */
	const bypass =
		args.rules.entryPointDisplayConditions === "ignored" ||
		(item.target.kind === "form" &&
			item.entryPoint.ignoreDisplayConditions === true);
	if (!bypass && !args.waitForClaimBeforeVisibility) {
		/* A form off the menu, or inside a module off the menu or under one,
		 * opens from an entry point only when it ignores display conditions. */
		if (
			item.target.kind === "form" &&
			(args.doc.forms[item.target.formUuid]?.hiddenFromMenu === true ||
				moduleEntriesOffTheMenu(args.doc, item.target.moduleUuid))
		)
			return refuse(FORM_OFF_THE_MENU_ENTRY_POINT_REFUSAL);
		/* The menus a worker passes to reach the destination: for a form or a
		 * case list, those on the way to the screen that lists it and those
		 * whose condition its row carries; for a menu, those on the way to its
		 * own screen. */
		const gatingModules =
			item.target.kind === "module" &&
			moduleHasOwnScreen(args.doc, item.target.moduleUuid)
				? previewScreenPath(args.doc, {
						kind: "menu",
						moduleUuid: item.target.moduleUuid,
					})
				: previewContributorGatingModules(args.doc, item.target.moduleUuid);
		for (const moduleUuid of gatingModules) {
			const mod = args.doc.modules[moduleUuid];
			if (mod === undefined) continue;
			const read = readPreviewScreen(() =>
				moduleDisplayVisibility({
					condition: mod.displayCondition,
					hiddenFromMenu: mod.hiddenFromMenu === true,
					session: args.session,
					types: previewExpressionContext(
						args.doc,
						{
							entity: "module",
							uuid: moduleUuid,
							slot: "module_display_condition",
						},
						args.lookup.kind === "data" ? args.lookup.data : undefined,
					),
					lookup: args.lookup,
					deviceCases,
				}),
			);
			if (read.kind === "refused") return refuse(ENTRY_POINT_DATA_REFUSAL);
			if (read.value !== "shown")
				return refuse(
					"This destination is hidden for the selected Preview worker.",
				);
		}
		if (item.target.kind === "form") {
			const { formUuid } = item.target;
			const selection = previewMenuCaseContext(
				{ ...args.doc, caseTypes: args.doc.caseTypes ?? [] },
				item.target.moduleUuid,
				menuSelections,
			).selectedCase;
			const caseId =
				entryChoices.length > 0
					? ownEntryChoice?.caseId
					: selection?.cases.length === 1
						? selection.cases[0].caseId
						: undefined;
			const selectedCase =
				caseId !== undefined
					? navigationSelectedCase(
							args.doc,
							item.target.moduleUuid,
							item.target.formUuid,
							caseId,
							caseListStepSession(args.doc, item.target.moduleUuid, {
								menuSelections,
								caseDatabase: args.database,
								session: args.session,
							}).data,
						)
					: undefined;
			const read = readPreviewScreen(() =>
				formDisplayVisibility({
					condition: args.doc.forms[formUuid].displayCondition,
					hiddenFromMenu: args.doc.forms[formUuid].hiddenFromMenu === true,
					session: args.session,
					types: previewExpressionContext(
						args.doc,
						{
							entity: "form",
							uuid: formUuid,
							slot: "form_display_condition",
						},
						args.lookup.kind === "data" ? args.lookup.data : undefined,
					),
					selectedCase,
					deviceCases,
					lookup: args.lookup,
				}),
			);
			if (read.kind === "refused") return refuse(ENTRY_POINT_DATA_REFUSAL);
			if (read.value !== "shown")
				return refuse(
					"This form is hidden for the selected cases or Preview worker.",
				);
		}
	}
	/* Web Apps' claim frame posts a claim for each chosen case missing from its restore before it
	 * navigates, except in a menu whose forms read the search; Android keeps
	 * only the last command and never reaches the claim. */
	const claimCaseIds =
		args.rules.entryPointClaims === "posted" &&
		!moduleFormsReadSearch(args.doc.modules[target.moduleUuid])
			? [
					...new Set(
						required.flatMap(
							(requirement) =>
								menuSelections[entrySelectionKey(requirement)]?.cases
									.map((choice) => choice.caseId)
									.filter((caseId) => !rows.has(caseId)) ?? [],
						),
					),
				]
			: [];
	return {
		kind: "ready",
		claimCaseIds,
		blankCaseIds,
		launch: {
			entryPointUuid: args.entryPointUuid,
			expectedSeq: args.expectedSeq,
			personaUuid: args.personaUuid,
			ignoreDisplayConditions: bypass,
			menuSelections,
			...(required.some(
				(selection) => selection.firstMenuConsumers !== undefined,
			) && { firstMenuSelections }),
			location:
				target.kind === "form"
					? {
							kind: "form",
							moduleUuid: target.moduleUuid,
							formUuid: target.formUuid,
						}
					: target.kind === "case-list"
						? { kind: "cases", moduleUuid: target.moduleUuid }
						: { kind: "module", moduleUuid: target.moduleUuid },
			...(target.kind === "form"
				? {
						formTarget: {
							formUuid: target.formUuid,
							...(entryChoices.length > 0 && { entryChoices }),
							...(creations.length > 0 && {
								entrySupplies: {
									entryPointUuid: args.entryPointUuid,
									creations,
								},
							}),
							cases: entryChoices.length
								? ownEntryChoice
									? [ownEntryChoice]
									: []
								: (previewMenuCaseContext(
										{ ...args.doc, caseTypes: args.doc.caseTypes ?? [] },
										target.moduleUuid,
										menuSelections,
									).selectedCase?.cases ?? []),
						},
					}
				: {}),
		},
	};
}
