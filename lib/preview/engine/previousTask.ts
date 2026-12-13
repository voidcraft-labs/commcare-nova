import {
	type PreviousTaskProjection,
	previousTaskFrame,
	projectModuleTaskSelectionUuids,
	projectPreviousTask,
	projectTaskFormSelections,
} from "@/lib/commcare";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { CASE_LOADING_FORM_TYPES, moduleUuidOfForm } from "@/lib/domain";
import { ownFormChoice } from "@/lib/domain/advancedEntryDatums";
import {
	menuOffersRecordType,
	standaloneSearchResultTypeScope,
} from "@/lib/domain/modules";
import { effectivePostSubmit } from "@/lib/domain/postSubmit";
import type {
	PreviewEntryChoice,
	PreviewMenuCaseSelection,
} from "@/lib/session/types";
import { previewMenuCaseContext } from "../menuProjection";
import { previewPlatformRules } from "../platform";
import { caseRowToFormPreload } from "./caseDataBindingClient";
import type { SessionDatumValue } from "./formLinkEvaluation";
import type { FormOpeningProjection } from "./formOpeningSnapshot";
import {
	carriedFirstMenuSelection,
	moduleFirstMenuCases,
	screenOfFrame,
} from "./frameLanding";
import type { CaseDatabaseSnapshot } from "./xpathInstances";

export interface PreviousTask {
	readonly destination: PreviousTaskProjection["destination"];
	/** Present for a shared menu whose choice the submitting form supplied. */
	readonly sourceFormUuid?: Uuid;
	readonly selections: Readonly<Record<string, PreviewMenuCaseSelection>>;
	/** The submitting entry's own choices the preceding frame keeps, in
	 *  frame order: the walk resumes from them at the next list. */
	readonly entryChoices: readonly PreviewEntryChoice[];
	readonly caseDatabase: CaseDatabaseSnapshot;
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

/** Only a direct Previous that reopens this form can resume a signed walk.
 * The frame must retain an exact prefix of scalar choices, with at least
 * one later choice to ask for again. Menu selections are a separate path. */
export function previousTaskRecordChoices(
	doc: BlueprintDoc,
	formUuid: Uuid,
	choices: FormOpeningProjection["choices"],
	plan?: PreviousTaskProjection,
): FormOpeningProjection["choices"] | undefined {
	if (choices.length < 2 || effectivePostSubmit(doc, formUuid) !== "previous")
		return;
	const { destination, retainedSelections } =
		plan ?? projectPreviousTask(doc, formUuid);
	if (
		destination.kind !== "record-selection" ||
		destination.formUuid !== formUuid ||
		destination.moduleUuid !== moduleUuidOfForm(doc, formUuid) ||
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

/** A menu can stand for a shared entry's own choice when that one scalar
 * is the common prefix retained before its form command. Two independent
 * choices from the same list must stay separate on the entry. */
export function sharedMenuChoice(
	doc: BlueprintDoc,
	formUuid: Uuid,
	plan?: PreviousTaskProjection,
) {
	if (!doc.forms[formUuid]?.shadowOf) return;
	const own = ownFormChoice(doc, formUuid);
	if (own?.source.kind !== "choose" || own.source.under) return;
	const menu = own.source.module;
	if (menu !== moduleUuidOfForm(doc, formUuid)) return;
	const { destination, retainedSelections } =
		plan ?? projectPreviousTask(doc, formUuid);
	const [kept] = retainedSelections;
	if (
		destination.kind === "menu" &&
		destination.moduleUuid === menu &&
		retainedSelections.length === 1 &&
		kept.moduleUuid === menu &&
		kept.cardinality === "one" &&
		kept.caseType === own.caseType &&
		kept.selectionUuids?.length === 1 &&
		kept.selectionUuids[0] === own.uuid
	)
		return { menu, selection: own.uuid };
}

/** Reuse a submitted primary ID only on the same shared menu and supplying
 * identity. The caller proves the submission, source route and worker from
 * the device journal. A menu selection alone never grants this exception. */
export function previousTaskCaseCarry(
	doc: BlueprintDoc,
	source: Uuid,
	module: Uuid,
	form: Uuid,
	caseId: string,
): { choices: ReadonlyMap<Uuid, string> } | undefined {
	if (effectivePostSubmit(doc, source) !== "previous") return;
	const condition = doc.forms[form]?.displayCondition;
	if (condition && condition.kind !== "match-all") return;
	const selection = sharedFormMenuSelection(doc, source, module, form);
	if (!selection) return;
	return { choices: new Map([[selection, caseId]]) };
}

/** A fresh choice made on the common list also supplies the next command
 * when the worker reached that list through a link. Only a signed Previous
 * can reuse a submitted ID without checking the list again. */
function sharedFormMenuSelection(
	doc: BlueprintDoc,
	source: Uuid,
	module: Uuid,
	form: Uuid,
): Uuid | undefined {
	const target = doc.forms[form];
	if (
		!target?.shadowOf ||
		target.hiddenFromMenu ||
		target.shadowOf.form !== doc.forms[source]?.shadowOf?.form
	)
		return;
	const kept = sharedMenuChoice(doc, source);
	if (!kept || kept.menu !== module) return;
	const next = sharedMenuChoice(doc, form);
	if (next?.menu !== module || next.selection !== kept.selection) return;
	return kept.selection;
}

/** A worker choosing a form from the retained menu resumes its common
 * choice. The next opening still checks that ID against its own evidence. */
export function previousTaskFormChoices(
	doc: BlueprintDoc,
	formUuid: Uuid,
	selections: Readonly<Record<string, PreviewMenuCaseSelection>>,
	sourceFormUuid?: Uuid,
): readonly PreviewEntryChoice[] {
	if (!sourceFormUuid) return [];
	const menu = moduleUuidOfForm(doc, formUuid);
	if (!menu) return [];
	const held = selections[menu];
	if (held?.cases.length !== 1 || held.caseType !== doc.modules[menu]?.caseType)
		return [];
	const selectionUuid = sharedFormMenuSelection(
		doc,
		sourceFormUuid,
		menu,
		formUuid,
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

/** Selecting a fresh form on a retained menu preserves its device world,
 * while the form's actual entry decides which selectors remain missing. */
export function previousTaskFormSelectors(
	doc: BlueprintDoc,
	formUuid: Uuid,
	selections: Readonly<Record<string, PreviewMenuCaseSelection>>,
): readonly Uuid[] {
	if (!moduleUuidOfForm(doc, formUuid))
		throw new Error("The next task's form is unavailable.");
	const source = { ...doc, caseTypes: doc.caseTypes ?? [] };
	return projectTaskFormSelections(doc, formUuid).flatMap((required) => {
		const held = previewMenuCaseContext(
			source,
			required.moduleUuid,
			selections,
		).selectedCase;
		if (held === undefined) return [required.moduleUuid];
		if (
			held.caseType !== required.caseType ||
			held.cases.length > required.maximum
		)
			throw new Error("The next task's selected records are unavailable.");
		return [];
	});
}

/** Resolve against the submitting entry plus its transaction receipt. No
 * visited-screen history or later restore is involved. Only the selections
 * the owner's preceding frame retains survive, with exact collection order. */
export function resolvePreviousTask(args: {
	readonly doc: BlueprintDoc;
	readonly formUuid: Uuid;
	readonly submittedCaseIds: readonly string[];
	readonly platform: "android" | "web-apps";
	readonly selections: Readonly<Record<string, PreviewMenuCaseSelection>>;
	/** The choices the submitting entry walked, when it walked its own. */
	readonly entryChoices?: readonly PreviewEntryChoice[];
	readonly caseDatabase: CaseDatabaseSnapshot;
}): PreviousTask {
	const plan = projectPreviousTask(args.doc, args.formUuid);
	const selections: Record<string, PreviewMenuCaseSelection> = {};
	const entryChoices: PreviewEntryChoice[] = [];
	const rowById = new Map(
		args.caseDatabase.rows.map((row) => [row.case_id, row]),
	);
	const shared = sharedMenuChoice(args.doc, args.formUuid, plan);
	const keepsSession =
		previewPlatformRules(args.platform).poppedEntrySelections === "session";
	const priorChoices =
		keepsSession &&
		plan.destination.kind === "record-selection" &&
		args.entryChoices
			? previousTaskRecordChoices(
					args.doc,
					args.formUuid,
					args.entryChoices.map(({ selectionUuid, caseId }) => ({
						selection: selectionUuid,
						caseId,
					})),
					plan,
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
		const walked = args.entryChoices?.find((choice) =>
			retained.selectionUuids?.includes(choice.selectionUuid),
		);
		if (walked !== undefined) {
			const row = rowById.get(walked.caseId);
			// Android can keep the submitted primary before either a menu or
			// a later picker. Its ID may have come from a mixed-list link.
			// An earlier, independent Search choice has its own datum.
			const common = shared?.selection === walked.selectionUuid;
			const menu = args.doc.modules[retained.moduleUuid];
			const retainedChoice = priorChoices?.some(
				(choice) =>
					choice.selection === walked.selectionUuid &&
					choice.caseId === walked.caseId,
			);
			// Surveys may ask for a case of the menu's own type, but they
			// never submit a primary case ID.
			const primary =
				CASE_LOADING_FORM_TYPES.has(args.doc.forms[args.formUuid].type) &&
				(common ||
					(retainedChoice &&
						ownFormChoice(args.doc, args.formUuid)?.uuid ===
							walked.selectionUuid));
			const priorSearch =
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
			if (common)
				selections[retained.moduleUuid] = {
					caseType: retained.caseType,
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
		const formMenu = moduleUuidOfForm(args.doc, args.formUuid);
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
					).selectedCase;
		if (
			current === undefined ||
			current.caseType !== retained.caseType ||
			current.cases.length > retained.maximum
		)
			throw new Error("The preceding task's selected records are unavailable.");
		selections[retained.moduleUuid] = {
			...(current.firstMenuSupplier && {
				firstMenuSupplier: current.firstMenuSupplier,
			}),
			caseType: retained.caseType,
			cases: current.cases.map((choice) => {
				const row = rowById.get(choice.caseId);
				if (
					!row ||
					!menuOffersRecordType(
						args.doc.modules[current.firstMenuSupplier ?? retained.moduleUuid],
						row.case_type,
					)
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
			selections[recipient] = carriedFirstMenuSelection(
				selections[retained.moduleUuid],
				retained.moduleUuid,
			);
	}
	return {
		destination: previousTaskDestination(args.doc, args.formUuid, plan),
		...(shared && entryChoices.length > 0 && { sourceFormUuid: args.formUuid }),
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
): PreviousTaskProjection["destination"] {
	const { context, children } = previousTaskFrame(doc, formUuid);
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
