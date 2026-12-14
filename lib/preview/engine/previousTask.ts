import {
	type PreviousTaskProjection,
	previousTaskFrame,
	projectModuleTaskSelectionUuids,
	projectPreviousTask,
	projectTaskFormSelections,
} from "@/lib/commcare";
import {
	entryDatumIds,
	formLinkProjectionContext,
} from "@/lib/commcare/formLinkProjection";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import {
	CASE_LOADING_FORM_TYPES,
	type Form,
	moduleUuidOfForm,
	screenChoosesCaseFirst,
} from "@/lib/domain";
import {
	menuEntriesAreAdvanced,
	ownFormChoice,
} from "@/lib/domain/advancedEntryDatums";
import { otherwiseMayRun } from "@/lib/domain/afterSubmit";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import {
	formRouteUuids,
	menuWithInheritedCaseSettings,
	routeContainsForm,
} from "@/lib/domain/listedForms";
import {
	menuOffersRecordType,
	moduleOwnFormsReadSearch,
	standaloneSearchResultTypeScope,
} from "@/lib/domain/modules";
import type { Platform } from "@/lib/domain/platforms";
import { effectivePostSubmit } from "@/lib/domain/postSubmit";
import type {
	PreviewEntryChoice,
	PreviewMenuCaseSelection,
	PreviewTaskContinuation,
} from "@/lib/session/types";
import { previewMenuCaseContext } from "../menuProjection";
import { previewPlatformRules } from "../platform";
import { searchSelectionSource } from "../workerModule";
import { caseRowToFormPreload } from "./caseDataBindingClient";
import {
	formDisplayVisibility,
	formMenuFrame,
	navigationSelectedCase,
} from "./displayConditionEvaluation";
import { entrySelectionsById, entrySessionData } from "./entrySessionData";
import { previewExpressionContext } from "./expressionContext";
import type {
	AfterSubmitFrameChoice,
	SessionDatumValue,
} from "./formLinkEvaluation";
import type { FormOpeningProjection } from "./formOpeningSnapshot";
import {
	carriedFirstMenuSelection,
	moduleFirstMenuCases,
	screenOfFrame,
} from "./frameLanding";
import type { PreviewSearchSessionValues } from "./identity";
import type { PreviewLookupData } from "./lookupEvaluation";
import type { CaseDatabaseSnapshot } from "./xpathInstances";

export interface PreviousTask {
	readonly destination: PreviousTaskProjection["destination"];
	/** Present for a shared menu whose choice the submitting form supplied. */
	readonly sourceFormUuid?: Uuid;
	/** Android keeps the selection. Web Apps replays the original list. */
	readonly recheckMenuChoice?: "shared" | "implicit";
	readonly selections: Readonly<Record<string, PreviewMenuCaseSelection>>;
	/** The submitting entry's own choices the preceding frame keeps, in
	 *  frame order: the walk resumes from them at the next list. */
	readonly entryChoices: readonly PreviewEntryChoice[];
	readonly caseDatabase: CaseDatabaseSnapshot;
}

/** Rebuild up to a retained menu's first choice without running either
 * form's opening actions. Ordinary lists can include additional types. */
export function previousTaskMenuChoice(
	doc: BlueprintDoc,
	task: PreviousTask,
	session: PreviewSearchSessionValues,
	lookupData?: PreviewLookupData | null,
) {
	const { sourceFormUuid: formUuid, recheckMenuChoice } = task;
	if (!formUuid || !recheckMenuChoice || task.destination.kind !== "menu")
		return;
	const { moduleUuid } = task.destination;
	const step = entrySessionData(doc, formUuid, {
		appId: undefined,
		routeModuleUuid: moduleUuid,
		entryKey: "",
		boundCases: [],
		menuSelections: {},
		entryChoices: [],
		caseDatabase: task.caseDatabase,
		session,
		lookupData,
	}).nextSelection;
	const held = task.selections[moduleUuid]?.cases[0];
	if (
		!step ||
		!held ||
		(step.moduleUuid !== moduleUuid &&
			step.moduleUuid !== doc.modules[moduleUuid]?.formsFromMenu?.menuUuid) ||
		(recheckMenuChoice === "shared" &&
			(step.selectionUuid !== task.entryChoices[0]?.selectionUuid ||
				held.caseId !== task.entryChoices[0]?.caseId))
	)
		throw new Error("The preceding record selector is unavailable.");
	return {
		kind: recheckMenuChoice,
		moduleUuid,
		...(step.moduleUuid !== moduleUuid && { listModuleUuid: step.moduleUuid }),
		formUuid,
		selectionUuid: step.selectionUuid,
		caseId: held.caseId,
		chosenCaseIds: step.chosenCaseIds,
	};
}

/** Only reached choices belong to the running entry. The signed opening can
 * drop a link value, or accept several more after a single manual choice.
 * Names and earlier calculations come from that same opening's snapshot. */
export function openingEntryChoices(
	projection: Pick<FormOpeningProjection, "choices">,
): readonly PreviewEntryChoice[] {
	return projection.choices.map(({ selection, caseId }) => ({
		selectionUuid: selection,
		caseId,
	}));
}

/** HQ's built-in fallback uses the same frame as a direct Previous. A
 * conditional link may have failed, but an unguarded true condition makes
 * the fallback's negation false for every submission. */
export function mayReturnToPrevious(doc: BlueprintDoc, source: Form): boolean {
	if (!source.formLinks)
		return effectivePostSubmit(doc, source.uuid) === "previous";
	return (
		source.otherwise?.kind === "destination" &&
		source.otherwise.destination === "previous" &&
		otherwiseMayRun(doc, source)
	);
}

/** A Previous that reopens this form can resume a signed walk. For a
 * fallback the opening must also verify which destination won.
 * The frame must retain an exact prefix of scalar choices, with at least
 * one later choice to ask for again. Menu selections are a separate path. */
export function previousTaskRecordChoices(
	doc: BlueprintDoc,
	formUuid: Uuid,
	choices: FormOpeningProjection["choices"],
	plan?: PreviousTaskProjection,
	routeModuleUuid?: Uuid,
): FormOpeningProjection["choices"] | undefined {
	if (choices.length < 2 || !mayReturnToPrevious(doc, doc.forms[formUuid]))
		return;
	const { destination, retainedSelections } =
		plan ?? projectPreviousTask(doc, formUuid, routeModuleUuid);
	if (
		destination.kind !== "record-selection" ||
		destination.formUuid !== formUuid ||
		destination.moduleUuid !==
			(routeModuleUuid ?? moduleUuidOfForm(doc, formUuid)) ||
		!retainedSelections.length ||
		retainedSelections.length >= choices.length ||
		!retainedSelections.every(
			(row, index) =>
				row.cardinality === "one" &&
				row.selectionUuids?.length === 1 &&
				row.selectionUuids[0] === choices[index].selection &&
				choices[index].caseId !== "",
		)
	)
		return;
	return choices.slice(0, retainedSelections.length);
}

/** A link reaches a menu's common choice before its form command. A form
 * with more pickers after the command still shares that choice, even though
 * its own Previous would pop just the last picker. */
export function sharedMenuChoice(
	doc: BlueprintDoc,
	formUuid: Uuid,
	routeModuleUuid?: Uuid,
) {
	const form = doc.forms[formUuid];
	if (!form) return;
	// Both named and implicit choices can precede the form command.
	// Core keys the common step by datum ID, even across different forms.
	const implicit = entrySelectionSettings(form) === undefined;
	const menu = routeModuleUuid ?? moduleUuidOfForm(doc, formUuid);
	if (!menu || !routeContainsForm(doc, menu, formUuid)) return;
	const ctx = formLinkProjectionContext(doc, { entryMetadataOnly: true });
	const frame = formMenuFrame(doc, ctx, menu, formUuid);
	if (!frame) return;
	const { prefix, choices } = frame;
	const { screen } = screenOfFrame(ctx, prefix);
	if (screen.kind !== "menu" || screen.moduleUuid !== menu) return;
	// HQ groups form entries when it builds the link frame. Core asks
	// every entry on the screen, including a separate Browse command,
	// whether it needs this case before choosing a command.
	if (!screenChoosesCaseFirst(doc, screen)) return;
	const [choice] = choices;
	if (
		choices.length !== 1 ||
		choice.maximum !== undefined ||
		(choice.selectionSourceModuleUuid !== menu &&
			choice.selectionSourceModuleUuid !==
				doc.modules[menu]?.formsFromMenu?.menuUuid)
	)
		return;
	// The primary may be a later choice of exactly the same type.
	const datum = entryDatumIds(doc, ctx, menu, formUuid).find(
		(row) => row.id === choice.id && row.scalar,
	);
	const ref = datum?.refs.find((row) => row.kind === "form-selection");
	const selection =
		ref && entrySelectionsById(doc, formUuid, menu).get(ref.selection);
	if (
		selection?.source.kind === "choose" &&
		!selection.source.under &&
		selection.source.module === choice.selectionSourceModuleUuid &&
		selection.caseType === choice.caseType
	)
		return {
			menu,
			datumId: choice.id,
			selection: selection.uuid,
			...(implicit && { implicit: true as const }),
		};
}

/** Only a Previous that ended on the menu can retain its common picker
 * there. A retained form command keeps its choices on the entry instead. */
function previousMenuChoice(
	doc: BlueprintDoc,
	formUuid: Uuid,
	{ destination, retainedSelections }: PreviousTaskProjection,
	routeModuleUuid?: Uuid,
) {
	if (destination.kind !== "menu" || retainedSelections.length !== 1) return;
	const menu = destination.moduleUuid;
	if (menu !== (routeModuleUuid ?? moduleUuidOfForm(doc, formUuid))) return;
	const [kept] = retainedSelections;
	if (
		(kept.moduleUuid !== menu &&
			kept.moduleUuid !== doc.modules[menu]?.formsFromMenu?.menuUuid) ||
		kept.cardinality !== "one" ||
		kept.selectionUuids?.length !== 1
	)
		return;
	const choice = entrySelectionsById(doc, formUuid, menu).get(
		kept.selectionUuids[0],
	);
	if (
		choice?.source.kind === "choose" &&
		!choice.source.under &&
		choice.source.module === kept.moduleUuid &&
		kept.caseType === choice.caseType
	)
		return {
			menu,
			selection: choice.uuid,
			primary:
				CASE_LOADING_FORM_TYPES.has(doc.forms[formUuid].type) &&
				ownFormChoice(doc, formUuid)?.uuid === choice.uuid,
		};
}

export interface PreviousTaskMenuData {
	readonly firstMenuSupplier?: Uuid;
	readonly session: PreviewSearchSessionValues;
	readonly caseDatabase: CaseDatabaseSnapshot;
	readonly lookupData: PreviewLookupData;
}

/** The journal proves the submitting route and its selected records. A
 * survey or registration can share a picker without submitting that ID as
 * its primary. Only that picker's signed opening can supply it. */
export function previousTaskCaseCarry(
	doc: BlueprintDoc,
	source: Uuid,
	module: Uuid,
	form: Uuid,
	primaryId: string | undefined,
	data?: PreviousTaskMenuData,
	fallback?: Extract<AfterSubmitFrameChoice, { kind: "otherwise" }>,
	openingChoices?: ReadonlyMap<Uuid, string>,
): { bound?: string; choices: ReadonlyMap<Uuid, string> } | undefined {
	if (fallback) {
		if (
			fallback.destination !== "previous" ||
			!mayReturnToPrevious(doc, doc.forms[source])
		)
			return;
	} else if (effectivePostSubmit(doc, source) !== "previous") return;
	const target = doc.forms[form];
	if (
		!target ||
		target.hiddenFromMenu ||
		!routeContainsForm(doc, module, source) ||
		!routeContainsForm(doc, module, form)
	)
		return;
	const kept = previousMenuChoice(
		doc,
		source,
		projectPreviousTask(doc, source, module),
		module,
	);
	if (kept?.menu !== module) return;
	const opened = openingChoices?.get(kept.selection);
	if (kept.primary && opened && opened !== primaryId) return;
	const caseId = kept.primary ? primaryId : opened;
	if (!caseId) return;
	const implicit = entrySelectionSettings(target) === undefined;
	const selection = sharedFormMenuSelection(
		doc,
		source,
		module,
		form,
		kept.selection,
	);
	if (!selection) return;
	return menuChoiceCarry(doc, module, form, selection, caseId, data, implicit);
}

/** A selection can reach several visible commands on one menu or on
 * Home. A hidden command cannot be chosen on that screen. */
export function menuChoiceCarry(
	doc: BlueprintDoc,
	module: Uuid,
	form: Uuid,
	selection: Uuid,
	caseId: string,
	data: PreviousTaskMenuData | undefined,
	implicit: boolean,
) {
	const target = doc.forms[form];
	if (!target || target.hiddenFromMenu || !routeContainsForm(doc, module, form))
		return;
	const condition = target.displayCondition;
	if (condition && condition.kind !== "match-all") {
		if (!data) return;
		// Core lists the form commands again after the write. A later
		// picker can have the same type, but its datum is not on this menu.
		const selectedCase = navigationSelectedCase(doc, module, form, caseId);
		if (!selectedCase) return;
		const supplies = (id: Uuid) =>
			selectedCase.datumIds?.({ kind: "form-selection", selection: id }) ===
			selectedCase.datumId;
		if (
			!supplies(selection) &&
			!(
				implicit &&
				doc.modules[module]?.formsFromMenu &&
				[...entrySelectionsById(doc, form, module)].some(
					([id, choice]) => choice.uuid === selection && supplies(id),
				)
			)
		)
			return;
		const visibility = formDisplayVisibility({
			condition,
			selectedCase,
			session: data.session,
			types: previewExpressionContext(
				doc,
				{ entity: "form", uuid: form, slot: "form_display_condition" },
				data.lookupData,
			),
			deviceCases: {
				snapshot: data.caseDatabase,
				caseTypes: doc.caseTypes ?? [],
			},
			lookup: { kind: "data", data: data.lookupData },
		});
		if (visibility !== "shown") return;
	}
	return implicit
		? { bound: caseId, choices: new Map() }
		: { choices: new Map([[selection, caseId]]) };
}

/** A fresh choice made on the common list also supplies the next command
 * when the worker reached that list through a link. Only a signed Previous
 * can reuse a submitted ID without checking the list again. */
function sharedFormMenuSelection(
	doc: BlueprintDoc,
	source: Uuid,
	module: Uuid,
	form: Uuid,
	supplier?: Uuid,
): Uuid | undefined {
	const target = doc.forms[form];
	if (!target || target.hiddenFromMenu) return;
	const kept = sharedMenuChoice(doc, source, module);
	if (
		!kept ||
		kept.menu !== module ||
		(supplier && kept.selection !== supplier)
	)
		return;
	const next = sharedMenuChoice(doc, form, module);
	if (next?.menu !== module || next.datumId !== kept.datumId) return;
	return next.selection;
}

/** A worker choosing a form from the retained menu resumes its common
 * choice. The next opening still checks that ID against its own evidence. */
export function previousTaskFormChoices(
	doc: BlueprintDoc,
	formUuid: Uuid,
	selections: Readonly<Record<string, PreviewMenuCaseSelection>>,
	sourceFormUuid?: Uuid,
	routeModuleUuid?: Uuid,
): readonly PreviewEntryChoice[] {
	if (!sourceFormUuid) return [];
	const menu = routeModuleUuid ?? moduleUuidOfForm(doc, formUuid);
	if (!menu) return [];
	const held = selections[menu];
	if (
		held?.cases.length !== 1 ||
		held.caseType !== menuWithInheritedCaseSettings(doc, menu)?.caseType
	)
		return [];
	if (held.sharedChoice && held.sharedChoice.formUuid !== sourceFormUuid)
		return [];
	const selectionUuid = sharedFormMenuSelection(
		doc,
		sourceFormUuid,
		menu,
		formUuid,
		held.sharedChoice?.selectionUuid,
	);
	return selectionUuid ? [{ selectionUuid, caseId: held.cases[0].caseId }] : [];
}

/** Retire a destination's leaf selection when the new module frame omits it.
 * Separately owned parent selections and explicit frame selections survive. */
export function selectionsForModuleTask(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	selections: Readonly<Record<string, PreviewMenuCaseSelection>>,
): Readonly<Record<string, PreviewMenuCaseSelection>> {
	if (
		selections[moduleUuid] === undefined ||
		projectModuleTaskSelectionUuids(doc, moduleUuid).includes(moduleUuid)
	)
		return selections;
	const next = { ...selections };
	delete next[moduleUuid];
	return next;
}

/** A static return to this menu takes the shared first-menu datum from the
 * submitting entry. Root and leaf can be two distinct menus of the same type. */
export function selectionsForStaticModuleTask(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	selections: Readonly<Record<string, PreviewMenuCaseSelection>>,
	datums: ReadonlyMap<string, SessionDatumValue> | undefined,
	cases: CaseDatabaseSnapshot,
): Readonly<Record<string, PreviewMenuCaseSelection>> {
	const prefix = moduleFirstMenuCases(doc, moduleUuid);
	if (prefix.length === 0)
		return selectionsForModuleTask(doc, moduleUuid, selections);
	const next = { ...selections };
	for (const binding of prefix) {
		const held = datums?.get(binding.datumId);
		if (!held?.value) {
			delete next[binding.moduleUuid];
			continue;
		}
		const row = cases.rows.find((item) => item.case_id === held.value);
		next[binding.moduleUuid] = {
			caseType: binding.caseType,
			cases: [
				{
					caseId: held.value,
					...(row &&
						row.case_type !== binding.caseType && { caseType: row.case_type }),
					caseName: row?.case_name || held.caseName,
					...(row && {
						caseProperties: Object.fromEntries(caseRowToFormPreload(row)),
					}),
				},
			],
		};
	}
	const landed = { ...selectionsForModuleTask(doc, moduleUuid, next) };
	for (const binding of prefix) {
		for (const recipient of binding.destinationConsumers) {
			if (next[binding.moduleUuid])
				landed[recipient] = carriedFirstMenuSelection(
					next[binding.moduleUuid],
					binding.moduleUuid,
				);
			else delete landed[recipient];
		}
	}
	return landed;
}

/** The implicit picker a retained command can walk on another menu.
 * A Basic shortcut uses its own list even when the form lives elsewhere. */
export function previousTaskShortcutPicker(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	formUuid: Uuid,
) {
	const list = doc.modules[moduleUuid]?.formsFromMenu?.menuUuid;
	if (
		!list ||
		!menuEntriesAreAdvanced(doc, moduleUuid) ||
		entrySelectionSettings(doc.forms[formUuid]) !== undefined
	)
		return;
	const own = ownFormChoice(doc, formUuid);
	if (own?.source.kind === "choose" && own.source.module === list)
		return { moduleUuid: list, selectionUuid: own.uuid };
}

/** The displayed case stays on the form through Clear form. On a fresh
 * opening a shortcut binds that ID directly. A link or Previous that
 * used the owner's picker must keep using it on every new opening. */
export function shortcutOpeningChoice(
	doc: BlueprintDoc,
	menu: Uuid,
	form: Uuid,
	caseId: string,
	choices: readonly PreviewEntryChoice[] | undefined,
	task: PreviewTaskContinuation | undefined,
	platform: Platform,
) {
	const picker = previousTaskShortcutPicker(doc, menu, form);
	if (!picker) return;
	if (choices?.length)
		return choices.length === 1 &&
			choices[0].selectionUuid === picker.selectionUuid &&
			choices[0].caseId === caseId
			? picker
			: undefined;
	if (task?.moduleUuid !== menu || task.formUuid !== form) return;
	if (
		task.selectingModuleUuids.includes(picker.moduleUuid) ||
		(task.previousFormUuid &&
			previewPlatformRules(platform).automaticChoiceRewind === "recheck-list")
	)
		return picker;
}

/** An Advanced shortcut can use the owning menu's list for its final
 * choice. The command reads that choice on the shortcut. Parent choices
 * continue to belong to their own menus. */
export function previousTaskSelectionMenu(
	doc: BlueprintDoc,
	listModuleUuid: Uuid,
	routeModuleUuid?: Uuid,
): Uuid {
	return routeModuleUuid &&
		doc.modules[routeModuleUuid]?.formsFromMenu?.menuUuid === listModuleUuid
		? routeModuleUuid
		: listModuleUuid;
}

/** Selecting a fresh form on a retained menu preserves its device world,
 * while the form's actual entry decides which selectors remain missing. */
export function previousTaskFormSelectors(
	doc: BlueprintDoc,
	formUuid: Uuid,
	selections: Readonly<Record<string, PreviewMenuCaseSelection>>,
	routeModuleUuid?: Uuid,
): readonly Uuid[] {
	if (!moduleUuidOfForm(doc, formUuid))
		throw new Error("The next task's form is unavailable.");
	// Explicit choices are walked by the signed entry. A second choice can
	// even use the same list as the first without sharing its selected ID.
	if (entrySelectionSettings(doc.forms[formUuid]) !== undefined) return [];
	const source = { ...doc, caseTypes: doc.caseTypes ?? [] };
	return projectTaskFormSelections(doc, formUuid, routeModuleUuid).flatMap(
		(required) => {
			const menu = previousTaskSelectionMenu(
				doc,
				required.moduleUuid,
				routeModuleUuid,
			);
			const held = previewMenuCaseContext(
				source,
				menu,
				selections,
				routeModuleUuid,
			).selectedCase;
			if (held === undefined) return [required.moduleUuid];
			if (
				held.caseType !== required.caseType ||
				held.cases.length > required.maximum
			)
				throw new Error("The next task's selected records are unavailable.");
			return [];
		},
	);
}

/** Resolve against the submitting entry plus its transaction receipt. No
 * visited-screen history or later restore is involved. Only the selections
 * the owner's preceding frame retains survive, with exact collection order. */
export function resolvePreviousTask(args: {
	readonly doc: BlueprintDoc;
	readonly formUuid: Uuid;
	readonly routeModuleUuid?: Uuid;
	readonly submittedCaseIds: readonly string[];
	/** Android can keep an earlier choice through successive submissions.
	 * Its type may have changed either on this save or before this entry. */
	readonly openingRows?: CaseDatabaseSnapshot["rows"];
	readonly submittedRows?: readonly {
		readonly case_id: string;
		readonly case_type: string;
	}[];
	readonly platform: Platform;
	readonly selections: Readonly<Record<string, PreviewMenuCaseSelection>>;
	/** The choices the submitting entry walked, when it walked its own. */
	readonly entryChoices?: readonly PreviewEntryChoice[];
	readonly caseDatabase: CaseDatabaseSnapshot;
}): PreviousTask {
	const plan = projectPreviousTask(
		args.doc,
		args.formUuid,
		args.routeModuleUuid,
	);
	const selections: Record<string, PreviewMenuCaseSelection> = {};
	const entryChoices: PreviewEntryChoice[] = [];
	const rowById = new Map(
		args.caseDatabase.rows.map((row) => [row.case_id, row]),
	);
	const form = args.doc.forms[args.formUuid];
	const kept = previousMenuChoice(
		args.doc,
		args.formUuid,
		plan,
		args.routeModuleUuid,
	);
	const shared =
		kept && entrySelectionSettings(form) !== undefined
			? sharedMenuChoice(args.doc, args.formUuid, args.routeModuleUuid)
			: undefined;
	const keepsSession =
		previewPlatformRules(args.platform).poppedEntrySelections === "session";
	// A link can walk an implicit choice (for example, a list that
	// automatically opens its only match). It still belongs to the menu.
	// Android keeps the submitted ID. Only Web Apps rechecks the list.
	// Inline Search and a choice from the first menu have their own source.
	const implicitMenu =
		kept &&
		entrySelectionSettings(form) === undefined &&
		!moduleOwnFormsReadSearch(args.doc.modules[kept.menu]) &&
		!args.selections[kept.menu]?.firstMenuSupplier &&
		args.submittedCaseIds.length === 1;
	const beforeCommand =
		!keepsSession && plan.destination.kind === "record-selection"
			? sharedMenuChoice(args.doc, args.formUuid, args.routeModuleUuid)
			: undefined;
	const priorChoices =
		plan.destination.kind === "record-selection" && args.entryChoices
			? previousTaskRecordChoices(
					args.doc,
					args.formUuid,
					args.entryChoices.map(({ selectionUuid, caseId }) => ({
						selection: selectionUuid,
						caseId,
					})),
					plan,
					args.routeModuleUuid,
				)
			: undefined;
	// Formplayer resets and replays choices from the first menu. Without a
	// command on the frame it stays there and never consumes a case datum.
	const retainedSelections =
		plan.destination.kind === "home" && !keepsSession
			? []
			: plan.retainedSelections;
	for (const retained of retainedSelections) {
		// A choice the entry walked is the entry's, held by its identity:
		// two choices from one list are two records, never one menu's.
		const walked = implicitMenu
			? undefined
			: args.entryChoices?.find((choice) =>
					retained.selectionUuids?.includes(choice.selectionUuid),
				);
		if (walked !== undefined) {
			const row = rowById.get(walked.caseId);
			// Android keeps the submitted primary. Web Apps rechecks that
			// same ID even if the form command came before both pickers.
			// An earlier, independent Search choice has its own datum.
			const common = shared?.selection === walked.selectionUuid;
			const rechecksBeforeCommand =
				beforeCommand?.selection === walked.selectionUuid;
			const menu = args.doc.modules[retained.moduleUuid];
			const retainedChoice = priorChoices?.some(
				(choice) =>
					choice.selection === walked.selectionUuid &&
					choice.caseId === walked.caseId,
			);
			const changedChoice =
				retainedChoice &&
				row &&
				(args.submittedRows?.some(
					(saved) =>
						saved.case_id === walked.caseId &&
						saved.case_type === row.case_type,
				) ||
					(keepsSession &&
						args.openingRows?.some(
							(opened) =>
								opened.case_id === walked.caseId &&
								opened.case_type === row.case_type,
						)));
			// Only the form's own loaded choice must match the submitted
			// primary. A survey can also ask for the menu's case type.
			const own = ownFormChoice(args.doc, args.formUuid);
			const primary =
				(common && kept?.primary) ||
				(CASE_LOADING_FORM_TYPES.has(form.type) &&
					(rechecksBeforeCommand || retainedChoice) &&
					own?.uuid === walked.selectionUuid);
			const rechecksAfterCommand =
				!keepsSession &&
				primary &&
				retainedChoice &&
				own?.source.kind === "choose" &&
				!own.source.under &&
				plan.destination.kind === "record-selection" &&
				formRouteUuids(args.doc, plan.destination.moduleUuid, args.formUuid)
					.length === 1;
			const priorSearch =
				keepsSession &&
				row &&
				row.case_type !== retained.caseType &&
				retainedChoice &&
				!primary &&
				menuOffersRecordType(menu, row.case_type) &&
				standaloneSearchResultTypeScope(menu) === "all";
			if (
				!row ||
				(primary &&
					(args.submittedCaseIds.length !== 1 ||
						args.submittedCaseIds[0] !== walked.caseId)) ||
				(row.case_type !== retained.caseType &&
					// The Web Apps menu rechecks this ID against its list
					// before offering a command, even after a type change.
					!common &&
					!rechecksBeforeCommand &&
					!rechecksAfterCommand &&
					!changedChoice &&
					!(primary && keepsSession) &&
					!priorSearch)
			)
				throw new Error(
					"The preceding task requires a record absent from the saved device state.",
				);
			entryChoices.push({
				selectionUuid: walked.selectionUuid,
				caseId: walked.caseId,
				caseName: row.case_name || "Case",
			});
			// The picker can read the original menu's list while the form
			// command and retained choice belong to the listing menu.
			if (common)
				selections[shared.menu] = {
					caseType: retained.caseType,
					...(!keepsSession && {
						sharedChoice: {
							formUuid: args.formUuid,
							selectionUuid: walked.selectionUuid,
						},
					}),
					cases: [
						{
							caseId: row.case_id,
							caseType: row.case_type,
							caseName: row.case_name || "Case",
							caseProperties: Object.fromEntries(caseRowToFormPreload(row)),
						},
					],
				};
			continue;
		}
		// A missing named choice cannot be reconstructed from the case
		// a registration created or from an unrelated submitted primary.
		if (shared && !kept?.primary)
			throw new Error("The preceding task's selected records are unavailable.");
		const formMenu =
			args.routeModuleUuid ?? moduleUuidOfForm(args.doc, args.formUuid);
		const suppliedBy = formMenu && args.selections[formMenu]?.firstMenuSupplier;
		const current: PreviewMenuCaseSelection | undefined =
			retained.source === "form-records"
				? {
						caseType: retained.caseType,
						...(suppliedBy && { firstMenuSupplier: suppliedBy }),
						cases: args.submittedCaseIds.map((caseId) => ({ caseId })),
					}
				: previewMenuCaseContext(
						{ ...args.doc, caseTypes: args.doc.caseTypes ?? [] },
						retained.moduleUuid,
						args.selections,
						formMenu,
					).selectedCase;
		if (
			current === undefined ||
			current.caseType !== retained.caseType ||
			current.cases.length > retained.maximum
		)
			throw new Error("The preceding task's selected records are unavailable.");
		// An Advanced shortcut loads from the owner's list but returns
		// to the shortcut. The next command reads the choice on that menu.
		const menu = implicitMenu ? kept.menu : retained.moduleUuid;
		const supplier =
			current.firstMenuSupplier ??
			searchSelectionSource(args.doc, menu, formMenu) ??
			menu;
		selections[menu] = {
			...(current.firstMenuSupplier && {
				firstMenuSupplier: current.firstMenuSupplier,
			}),
			caseType: retained.caseType,
			cases: current.cases.map((choice) => {
				const row = rowById.get(choice.caseId);
				if (
					!row ||
					(!implicitMenu &&
						!menuOffersRecordType(
							menuWithInheritedCaseSettings(args.doc, supplier),
							row.case_type,
						))
				)
					throw new Error(
						"The preceding task requires a record absent from the saved device state.",
					);
				return {
					caseId: choice.caseId,
					caseType: row.case_type,
					caseName: row.case_name || "Case",
					caseProperties: Object.fromEntries(caseRowToFormPreload(row)),
				};
			}),
		};
		for (const recipient of retained.alsoSupplies ?? [])
			selections[recipient] = carriedFirstMenuSelection(selections[menu], menu);
	}
	return {
		destination: previousTaskDestination(
			args.doc,
			args.formUuid,
			plan,
			args.routeModuleUuid,
		),
		...((implicitMenu || (shared && entryChoices.length > 0)) && {
			sourceFormUuid: args.formUuid,
			...(!keepsSession && {
				recheckMenuChoice: implicitMenu
					? ("implicit" as const)
					: ("shared" as const),
			}),
		}),
		selections,
		entryChoices,
		caseDatabase: args.caseDatabase,
	};
}

/** Where the preceding task lands, read as every frame lands
 * (`screenOfFrame`): the screen of the frame's last menu command, Home where
 * it holds none, or the form its form command names, reopened at the
 * selectors the projection names. */
export function previousTaskDestination(
	doc: BlueprintDoc,
	formUuid: Uuid,
	plan: PreviousTaskProjection,
	routeModuleUuid?: Uuid,
): PreviousTaskProjection["destination"] {
	const { context, children } = previousTaskFrame(
		doc,
		formUuid,
		routeModuleUuid,
	);
	const landing = screenOfFrame(context, children);
	if (landing.formUuid !== undefined) {
		if (
			plan.destination.kind !== "record-selection" ||
			plan.destination.formUuid !== landing.formUuid
		)
			throw new Error("The preceding task's destination is unavailable.");
		return plan.destination;
	}
	return landing.screen.kind === "first-menu"
		? { kind: "home" }
		: { kind: "menu", moduleUuid: landing.screen.moduleUuid };
}
