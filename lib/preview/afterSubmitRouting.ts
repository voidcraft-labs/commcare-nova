import {
	CASE_LOADING_FORM_TYPES,
	caseSelectionCanFlowBetweenModules,
	childModuleUuids,
	type FormType,
	type MenuScreen,
	type MenuScreenSource,
	menuScreenOf,
	menuTileScreenOf,
} from "@/lib/domain";
import { ownFormChoice } from "@/lib/domain/advancedEntryDatums";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import {
	menuWithInheritedCaseSettings,
	routeContainsForm,
} from "@/lib/domain/listedForms";
import {
	menuOffersRecordType,
	moduleOwnFormsReadSearch,
} from "@/lib/domain/modules";
import type {
	PreviewCaseChoice,
	PreviewEntryChoice,
} from "@/lib/session/types";
import { caseRowToFormPreload } from "./engine/caseDataBindingClient";
import { carriedFirstMenuSelection } from "./engine/frameLanding";
import type { CaseDatabaseSnapshot } from "./engine/xpathInstances";
/**
 * The form screen's after-submit routing decision, as a pure function.
 *
 * `evaluateAfterSubmit` says WHICH frames the submission pushes; this says
 * what the screen does about one of them: which screen to push, with which
 * case, or that the answer cannot be acted on, and which session path the
 * frame installs (`afterSubmitFrameLanding`), which the stack
 * (`afterSubmitStack.ts`) compares the worker's next submission against.
 * The component performs the effect. No React and no DOM, so the whole
 * routing table is checked directly.
 */

import type {
	BlueprintDoc,
	FormLinkEntry,
	PostSubmitDestination,
	ResolvedFormLinkTarget,
	Uuid,
} from "@/lib/domain";
import {
	type ModuleLanding,
	moduleLanding,
	resolveFormLinkTarget,
} from "@/lib/domain";
import { moduleParent } from "@/lib/domain/moduleHierarchy";
import {
	type AfterSubmitFrameChoice,
	type CarriedCase,
	type CarriedSubmission,
	frameChoiceEntry,
	type PostSubmissionCaseData,
	type TargetCaseSelection,
} from "@/lib/preview/engine/formLinkEvaluation";
import {
	dependentMenuSelectionUuids,
	type PreviewMenuSource,
	previewContributorGatingModules,
	previewLandingScreenOf,
	previewMenuCaseContext,
	previewModuleScreenIsBareCaseList,
	previewScreenPath,
} from "@/lib/preview/menuProjection";
import type { recordRegisteredCase } from "@/lib/session/previewSearchState";
import type { PreviewMenuCaseSelection } from "@/lib/session/types";
import {
	type AfterSubmitPathCases,
	type AfterSubmitPathStep,
	afterSubmitPath,
} from "./afterSubmitStack";
import { readPreviewScreen } from "./engine/dataRefusal";
import {
	formDisplayVisibility,
	moduleDisplayVisibility,
	type NavigationDeviceCases,
	type NavigationItemVisibility,
	navigationSelectedCase,
} from "./engine/displayConditionEvaluation";
import { previewExpressionContext } from "./engine/expressionContext";
import {
	type PreviewSearchSessionValues,
	type ResolvedPreviewIdentity,
	samePreviewIdentity,
} from "./engine/identity";
import {
	type PreviousTask,
	previousTaskShortcutPicker,
} from "./engine/previousTask";
import type { PreviewLookupStatus } from "./engine/useLookupPreviewData";
import type { PreviewPlatformRules } from "./platform";

export { type FrameLanding, screenOfFrame } from "./engine/frameLanding";

export type AfterSubmitRoute =
	| { readonly kind: "previous-task"; readonly task: PreviousTask }
	/** No link fired: the form's own post-submit destination. */
	| {
			readonly kind: "post-submit";
			readonly destination: PostSubmitDestination;
	  }
	/** A link to a module: enter it where the home screen would. */
	| {
			readonly kind: "module";
			readonly moduleUuid: Uuid;
			readonly landing: ModuleLanding;
			readonly caseSelections: readonly TargetCaseSelection[];
	  }
	/** A link to a form, with the case it opens with (if it selects one). */
	| {
			readonly kind: "form";
			readonly moduleUuid: Uuid;
			readonly formUuid: Uuid;
			readonly carried: CarriedCase;
			readonly caseSelections: readonly TargetCaseSelection[];
	  }
	/**
	 * The link fired but its target is not in the document. The gate keeps
	 * links and their targets consistent, so this is a bypass or a race the
	 * screen must report rather than route around.
	 */
	| { readonly kind: "unresolvable"; readonly reason: string }
	/** The target's visibility waits on data still loading (the device's
	 *  cases, a lookup), as the screen's other visibility reads wait. */
	| { readonly kind: "pending" };

/**
 * Where `app_home`, HQ's default after-submit destination, lands: the app's
 * first screen in Web Apps, which has no home inside an app, and the
 * phone's home screen on Android (`postSubmitAppHome`; Formplayer
 * `FormSubmissionHelper.java::doEndOfFormNav`, Android
 * `AndroidSessionWrapper::terminateSession`). The running form and App Tests
 * both land by it.
 */
export function appHomeLanding(
	rules: Pick<PreviewPlatformRules, "postSubmitAppHome">,
): "module-list" | "device-home" {
	return rules.postSubmitAppHome === "device-home"
		? "device-home"
		: "module-list";
}

/** Where a form link's target stands on the worker's menu after submit:
 *  shown; hidden, with the screen Formplayer's frame walk stops on; or
 *  waiting on data. `form-hidden` is a form whose own condition is false or
 *  that is off the menu; `form-in-hidden-module` a form whose menu, a menu
 *  whose condition its rows carry, or a menu on the way to its screen is
 *  hidden; `module-hidden` a module whose tile, or a tile on the way to it,
 *  is hidden. `shownModuleUuid` names the screen the walk stops on: that
 *  module's own, or the app's first menu where it is `null`. */
export type AfterSubmitTargetVisibility =
	| "shown"
	| {
			readonly kind: "form-hidden" | "form-in-hidden-module" | "module-hidden";
			readonly shownModuleUuid: Uuid | null;
	  }
	| "pending";

function screenModuleUuid(screen: MenuScreen | undefined): Uuid | null {
	return screen?.kind === "menu" ? screen.moduleUuid : null;
}

/**
 * Read a link target's place on the worker's menu over the submitted entry's
 * session, as Formplayer's frame walk reads it from the top
 * (`MenuSessionFactory.rebuildSessionFromFrame`): each menu whose tile the
 * worker chooses on the way to the screen that lists the target
 * (`previewScreenPath`), through `moduleDisplayVisibility` (off the menu
 * counts as hidden); then, for a form, the menus whose condition its row
 * carries (`menuScreens.ts::conditionModulesOf`) and the form's own condition
 * through `formDisplayVisibility`, reading the case the frame selects in the
 * target's module. Where one is hidden the walk stops on the screen that
 * would have listed it.
 */
export function afterSubmitTargetVisibility(args: {
	readonly doc: BlueprintDoc;
	readonly target: ResolvedFormLinkTarget;
	readonly session: PreviewSearchSessionValues;
	readonly lookup: PreviewLookupStatus;
	readonly deviceCases: NavigationDeviceCases;
	readonly caseSelections: readonly TargetCaseSelection[];
}): AfterSubmitTargetVisibility {
	const { doc, target } = args;
	const lookupData = args.lookup.kind === "data" ? args.lookup.data : undefined;
	const ownVisibility = (moduleUuid: Uuid): NavigationItemVisibility => {
		const mod = doc.modules[moduleUuid];
		if (mod === undefined) return "shown";
		return refusedAsHidden(() =>
			moduleDisplayVisibility({
				condition: mod.displayCondition,
				hiddenFromMenu: mod.hiddenFromMenu === true,
				session: args.session,
				types: previewExpressionContext(
					doc,
					{
						entity: "module",
						uuid: moduleUuid,
						slot: "module_display_condition",
					},
					lookupData,
				),
				lookup: args.lookup,
				deviceCases: args.deviceCases,
			}),
		);
	};
	/* The screens from the top: the first menu module the walk finds hidden
	 * stops it on the screen that lists that module's tile, so a module still
	 * loading above it leaves where it stops unknown. */
	const listingScreen =
		target.type === "form"
			? menuScreenOf(doc, target.moduleUuid)
			: previewLandingScreenOf(doc, target.moduleUuid);
	for (const moduleUuid of previewScreenPath(doc, listingScreen)) {
		const visibility = ownVisibility(moduleUuid);
		if (visibility === "pending") return "pending";
		if (visibility === "hidden")
			return {
				kind:
					target.type === "form" ? "form-in-hidden-module" : "module-hidden",
				shownModuleUuid: screenModuleUuid(menuTileScreenOf(doc, moduleUuid)),
			};
	}
	if (target.type !== "form") return "shown";
	const landing = screenModuleUuid(listingScreen);
	const onPath = new Set(previewScreenPath(doc, listingScreen));
	for (const moduleUuid of previewContributorGatingModules(
		doc,
		target.moduleUuid,
	)) {
		if (onPath.has(moduleUuid)) continue;
		const visibility = ownVisibility(moduleUuid);
		if (visibility === "pending") return "pending";
		if (visibility === "hidden")
			return { kind: "form-in-hidden-module", shownModuleUuid: landing };
	}
	const form = doc.forms[target.formUuid];
	if (form === undefined) return "shown";
	const chosen = args.caseSelections.filter(
		(selection) =>
			(selection.moduleUuid === target.moduleUuid ||
				selection.destinationConsumers?.includes(target.moduleUuid)) &&
			selection.caseId !== "",
	);
	const selectedCase =
		chosen.length === 1
			? navigationSelectedCase(
					doc,
					target.moduleUuid,
					target.formUuid,
					chosen[0].caseId,
				)
			: undefined;
	const visibility = refusedAsHidden(() =>
		formDisplayVisibility({
			condition: form.displayCondition,
			hiddenFromMenu: form.hiddenFromMenu === true,
			session: args.session,
			types: previewExpressionContext(
				doc,
				{
					entity: "form",
					uuid: target.formUuid,
					slot: "form_display_condition",
				},
				lookupData,
			),
			selectedCase,
			lookup: args.lookup,
			deviceCases: args.deviceCases,
		}),
	);
	if (visibility === "pending") return "pending";
	return visibility === "hidden"
		? { kind: "form-hidden", shownModuleUuid: landing }
		: "shown";
}

/**
 * A condition the walk reads, with Core's refusal of data the device lacks
 * (a place key of a worker assigned nowhere) read as hidden: Formplayer's
 * walk fails on the screen that reads it, and the walk stops on the screen
 * that lists the item, which reads the same condition and shows the refusal
 * in its place (`HomeScreen`, `ModuleScreen`, `engine/dataRefusal.ts`).
 */
function refusedAsHidden(
	read: () => NavigationItemVisibility,
): NavigationItemVisibility {
	const result = readPreviewScreen(read);
	return result.kind === "refused" ? "hidden" : result.value;
}

/** One exact ordered multi-case selection carried by an automatic compatible
 * form link. Scalar target datums still travel through `TargetCaseSelection`;
 * this collection is the selected-entities session value that cannot be
 * represented by choosing a first case. */
export interface PreviewTargetCaseCollection {
	readonly moduleUuid: Uuid;
	readonly caseType: string;
	readonly cases: PreviewMenuCaseSelection["cases"];
}

/** A frame Preview's stack holds: its route, and the several-case selection
 *  an automatic link carries beside it (`automaticLinkedCaseCollection`),
 *  both fixed when the frame is pushed, as Core fixes a frame's datums
 *  (`StackFrameStep.defineStep`). */
export interface PreviewRegistrationReturnFrame {
	readonly kind: "registration";
	readonly screen: MenuScreen;
	readonly selections: Readonly<Record<string, PreviewMenuCaseSelection>>;
	readonly firstMenuCases?: import("./engine/frameLanding").FrameLanding["firstMenuCases"];
	readonly searches: readonly (readonly [
		Uuid,
		ReturnType<typeof recordRegisteredCase>,
	])[];
}

export interface PreviewAfterSubmitFrame {
	readonly route: AfterSubmitRoute | PreviewRegistrationReturnFrame;
	readonly entryKey?: string;
	readonly collection?: PreviewTargetCaseCollection;
}

/** A frame's route once the screen has waited for its target's data: the
 *  route to push, `stale` when the attempt or its worker changed meanwhile,
 *  or `lookup-unavailable` when the lookup data it waits on failed to load. */
export type SettledAfterSubmitRoute =
	| {
			readonly kind: "route";
			readonly route: Exclude<AfterSubmitRoute, { readonly kind: "pending" }>;
	  }
	| { readonly kind: "stale" }
	| { readonly kind: "lookup-unavailable" };

/**
 * Route one after-submit frame, waiting while its target's visibility waits
 * on lookup data (`afterSubmitTargetVisibility`'s `pending`). The route reads
 * the session of the entry it routes (`entryIdentity`), never the running
 * worker's; with that worker and the device's cases in hand a pending target
 * waits only on lookup data, so a failed load brings no later change to wake
 * on. Each wake reads the route again, unless the attempt is no longer
 * current or the running worker is no longer the entry's: a route for one
 * worker is never pushed onto another's session.
 */
export async function settleAfterSubmitRoute(args: {
	readonly route: () => AfterSubmitRoute;
	/** The lookup status the target reads now. */
	readonly lookup: () => PreviewLookupStatus;
	/** Resolves on the next change of the lookup status or the running
	 *  worker, or when the screen lets go of the route. */
	readonly nextInputs: () => Promise<void>;
	readonly isCurrent: () => boolean;
	/** The worker running Preview now. */
	readonly runningIdentity: () => ResolvedPreviewIdentity | null;
	/** The worker whose entry was submitted. */
	readonly entryIdentity: ResolvedPreviewIdentity;
}): Promise<SettledAfterSubmitRoute> {
	let route = args.route();
	while (route.kind === "pending") {
		if (args.lookup().kind === "error") return { kind: "lookup-unavailable" };
		await args.nextInputs();
		if (
			!args.isCurrent() ||
			!samePreviewIdentity(args.runningIdentity(), args.entryIdentity)
		)
			return { kind: "stale" };
		route = args.route();
	}
	return { kind: "route", route };
}

export function afterSubmitRoute(args: {
	readonly sourceModuleUuid?: Uuid;
	readonly previousTask?: () => PreviousTask;
	readonly choice: AfterSubmitFrameChoice;
	/** The submitted form, which `this-form` names. */
	readonly sourceFormUuid: Uuid;
	readonly doc: MenuScreenSource;
	/** Modules whose own screen chooses a case first
	 *  (`menuProjection.ts::previewCaseFirstModuleUuids`). */
	readonly caseFirstModules: ReadonlySet<Uuid>;
	/** Whether the target has a usable case after applying this frame's
	 * projected selections to the running menu session. This admits same-type
	 * structural inheritance and distinguishes an installed blank datum from
	 * an absent datum, matching the device session stack. */
	readonly hasSelectedCase?: (
		moduleUuid: Uuid,
		caseSelections: readonly TargetCaseSelection[],
	) => boolean;
	/** Every case selection the matched target frame installs, already mapped
	 * to the Preview menu-session module that owns it. */
	readonly caseSelections: (
		entry: FormLinkEntry,
	) => readonly TargetCaseSelection[];
	/** Resolves the case a FORM target opens with; called only for a target
	 *  the document holds. */
	readonly carriedCase: (entry: FormLinkEntry) => CarriedCase;
	/** The platform Preview plays: whether a target the worker's menu hides
	 *  opens (Android) or lands where Web Apps' menu walk lands it. */
	readonly rules: Pick<PreviewPlatformRules, "afterSubmitHiddenTarget">;
	/** Whether the link's target is on the worker's menu
	 *  (`afterSubmitTargetVisibility`), read only on Web Apps. */
	readonly targetVisibility: (
		target: ResolvedFormLinkTarget,
	) => AfterSubmitTargetVisibility;
}): AfterSubmitRoute {
	const { choice, doc } = args;
	/* A built-in otherwise is HQ's static fallback frame, the same frame the
	 * form's after-submit destination builds
	 * (`workflow.py::_get_fallback_frame` → `_get_static_stack_frame`). */
	const builtIn =
		choice.kind === "post-submit" || choice.kind === "otherwise"
			? choice.destination
			: undefined;
	if (builtIn !== undefined) {
		if (builtIn === "previous")
			return args.previousTask
				? { kind: "previous-task", task: args.previousTask() }
				: {
						kind: "unresolvable",
						reason:
							"The preceding task was not resolved from the submitted entry.",
					};
		return { kind: "post-submit", destination: builtIn };
	}
	const entry = frameChoiceEntry(choice);
	if (entry === undefined)
		return {
			kind: "unresolvable",
			reason: "The destination names no link.",
		};
	const { link } = entry;
	const target = resolveFormLinkTarget(
		doc,
		args.sourceFormUuid,
		link.target,
		args.sourceModuleUuid,
	);
	if (target === undefined)
		return {
			kind: "unresolvable",
			reason: `form link ${link.uuid} starts its form again, but the form is in no menu`,
		};
	const mod = doc.modules[target.moduleUuid];
	if (mod === undefined) {
		return {
			kind: "unresolvable",
			reason: `form link ${link.uuid} targets module ${target.moduleUuid}, which is not in the document`,
		};
	}
	/** Enter a module's screen where the home screen would, carrying the
	 *  frame's selections. A module with no screen of its own lands on the
	 *  screen that lists its forms, the first menu among them. */
	const moduleRoute = (requested: Uuid): AfterSubmitRoute => {
		const screen = previewLandingScreenOf(doc, requested);
		if (screen.kind === "first-menu")
			return { kind: "post-submit", destination: "firstMenu" };
		const { moduleUuid } = screen;
		const caseSelections = args.caseSelections(entry);
		return {
			kind: "module",
			moduleUuid,
			caseSelections,
			landing: moduleLanding({
				isCaseFirst: args.caseFirstModules.has(moduleUuid),
				isBareCaseList: previewModuleScreenIsBareCaseList(doc, moduleUuid),
				hasSelectedCase:
					args.hasSelectedCase?.(moduleUuid, caseSelections) ?? false,
				hasChildren: childModuleUuids(doc, moduleUuid).length > 0,
			}),
		};
	};
	/* Web Apps rebuilds the session by walking the frame through the menus
	 * it would show (Formplayer `MenuSessionFactory.rebuildSessionFromFrame`,
	 * which matches steps only against `MenuScreen.getMenuDisplayables()`):
	 * a target the menu hides stops the walk on the screen that would have
	 * listed it, the app's first screen at the top. Android reads the frame's
	 * commands as they stand and opens the target. */
	if (args.rules.afterSubmitHiddenTarget === "landing") {
		const visibility = args.targetVisibility(target);
		if (visibility === "pending") return { kind: "pending" };
		if (typeof visibility === "object")
			return visibility.shownModuleUuid === null
				? { kind: "post-submit", destination: "firstMenu" }
				: moduleRoute(visibility.shownModuleUuid);
	}
	if (target.type === "module") return moduleRoute(target.moduleUuid);
	if (
		doc.forms[target.formUuid] === undefined ||
		!routeContainsForm(doc, target.moduleUuid, target.formUuid)
	) {
		return {
			kind: "unresolvable",
			reason: `form link ${link.uuid} targets form ${target.formUuid}, which is not in module ${target.moduleUuid}`,
		};
	}
	return {
		kind: "form",
		moduleUuid: target.moduleUuid,
		formUuid: target.formUuid,
		carried: args.carriedCase(entry),
		caseSelections: args.caseSelections(entry),
	};
}

/** The cases a menu selection map holds for each menu of `moduleUuid`'s
 *  chain, the selections a static frame keeps. */
function chainSelectionCases(
	doc: Pick<BlueprintDoc, "modules" | "moduleOrder">,
	moduleUuid: Uuid,
	selections: Readonly<Record<string, PreviewMenuCaseSelection>>,
): AfterSubmitPathCases[] {
	const cases: AfterSubmitPathCases[] = [];
	for (
		let current: Uuid | null | undefined = moduleUuid;
		current;
		current = moduleParent(doc, current)
	) {
		const selection = selections[current];
		if (selection !== undefined)
			cases.unshift({
				moduleUuid: current,
				caseIds: selection.cases.map((choice) => choice.caseId),
			});
	}
	return cases;
}

/** One step per selected datum. A collection replaces its scalar projection. */
function routeSelectionCases(
	caseSelections: readonly TargetCaseSelection[],
	collection: PreviewTargetCaseCollection | undefined,
): AfterSubmitPathCases[] {
	const cases: AfterSubmitPathCases[] = caseSelections
		.filter(
			(row) => row.selectionUuid || row.moduleUuid !== collection?.moduleUuid,
		)
		.map(({ moduleUuid, selectionUuid, caseId }) => ({
			moduleUuid,
			...(selectionUuid && { selectionUuid }),
			caseIds: caseId === "" ? [] : [caseId],
		}));
	if (collection !== undefined)
		cases.unshift({
			moduleUuid: collection.moduleUuid,
			caseIds: collection.cases.map((choice) => choice.caseId),
		});
	return cases;
}

/**
 * The steps a frame installs (`afterSubmitStack.ts`, rule 5): a form route
 * its module chain's menus, a case step per selection it carries, and the
 * form; a module route its chain's menus and the selections it carries; a
 * previous-task route the steps of the task it returns to; `firstMenu` and
 * `app_home` none (HQ's empty `root` frame); `module` and `parentMenu` that
 * menu's chain and the selections its static frame keeps.
 */
export function afterSubmitFrameLanding(args: {
	readonly entryKey?: string;
	readonly doc: Pick<BlueprintDoc, "modules" | "moduleOrder">;
	readonly route: AfterSubmitRoute;
	readonly collection?: PreviewTargetCaseCollection;
	/** The submitted form's menu, which `module` and `parentMenu` name. */
	readonly sourceModuleUuid: Uuid | undefined;
	/** The menu selections the static frame keeps, after the submission. */
	readonly selections: Readonly<Record<string, PreviewMenuCaseSelection>>;
}): readonly AfterSubmitPathStep[] {
	const { doc, route } = args;
	switch (route.kind) {
		case "form":
			return afterSubmitPath(
				doc,
				{
					moduleUuid: route.moduleUuid,
					formUuid: route.formUuid,
					entryKey: args.entryKey,
				},
				routeSelectionCases(route.caseSelections, args.collection),
			);
		case "module":
			return afterSubmitPath(
				doc,
				{ moduleUuid: route.moduleUuid },
				routeSelectionCases(route.caseSelections, args.collection),
			);
		case "previous-task": {
			const destination = route.task.destination;
			return destination.kind === "home"
				? []
				: afterSubmitPath(
						doc,
						{ moduleUuid: destination.moduleUuid },
						chainSelectionCases(
							doc,
							destination.moduleUuid,
							route.task.selections,
						),
					);
		}
		case "post-submit": {
			const moduleUuid =
				route.destination === "module"
					? args.sourceModuleUuid
					: route.destination === "parentMenu" &&
							args.sourceModuleUuid !== undefined
						? (doc.modules[args.sourceModuleUuid]?.parentModuleUuid ??
							undefined)
						: undefined;
			return moduleUuid === undefined
				? []
				: afterSubmitPath(
						doc,
						{ moduleUuid },
						chainSelectionCases(doc, moduleUuid, args.selections),
					);
		}
		case "unresolvable":
		case "pending":
			return [];
	}
}

/** A survey has no primary. Another form can also pass a different
 * choice. Only a copy from the exact picker proves where its ID came from. */
export function carriesNamedChoice(
	target: Extract<AfterSubmitRoute, { kind: "form" }>,
	listModuleUuid = target.moduleUuid,
): boolean {
	if (target.carried.kind !== "carried" || !target.carried.caseId) return false;
	const { caseId } = target.carried;
	return target.caseSelections.some(
		(row) =>
			row.moduleUuid === listModuleUuid &&
			row.caseId === caseId &&
			row.sourceSelectionUuid !== undefined,
	);
}

/** Web Apps checks a bound ID against its destination list when a link
 * carries a case the form selected or created. Named destination choices,
 * a parent's list and a case supplied by the first menu have their own paths.
 * A browser opening has to prove the match again from the signed receipt. */
export function linkedCaseReplay(
	doc: BlueprintDoc,
	target: Extract<AfterSubmitRoute, { kind: "form" }>,
	verifiedIds: readonly string[],
	rules: Pick<PreviewPlatformRules, "automaticChoiceRewind">,
): { entryChoices: readonly PreviewEntryChoice[] } | undefined {
	if (
		rules.automaticChoiceRewind !== "recheck-list" ||
		target.carried.kind !== "carried" ||
		target.carried.caseId === "" ||
		entrySelectionSettings(doc.forms[target.formUuid]) !== undefined ||
		target.caseSelections.some((row) => row.firstMenuConsumers)
	)
		return;
	const own = ownFormChoice(doc, target.formUuid);
	if (
		own?.source.kind !== "choose" ||
		own.source.under ||
		(own.source.module !== target.moduleUuid &&
			own.source.module !==
				doc.modules[target.moduleUuid]?.formsFromMenu?.menuUuid)
	)
		return;
	const picker = previousTaskShortcutPicker(
		doc,
		target.moduleUuid,
		target.formUuid,
	);
	const list = picker?.moduleUuid ?? target.moduleUuid;
	const { caseId } = target.carried;
	if (
		!(verifiedIds.length === 1 && verifiedIds[0] === caseId) &&
		!carriesNamedChoice(target, list)
	)
		return;
	// HQ's WorkflowQueryMeta.to_stack_datum supplies an inline Search
	// with this case ID. Only a local list needs a browse check. An
	// Advanced menu can retain the inline setting without using it.
	if (moduleOwnFormsReadSearch(doc.modules[list])) return;
	// A Basic link binds a case to the shortcut's own list. An Advanced
	// link walks the owner's physical picker. Keep the case on the target
	// for the breadcrumb and Clear form. Only the request omits the binding.
	return picker
		? {
				entryChoices: [{ selectionUuid: picker.selectionUuid, caseId }],
			}
		: { entryChoices: [] };
}

/** Keep the destination form's supplied choices in physical datum order, even
 * when several independent questions draw from the same record list. */
export function carriedFormChoices(
	selections: readonly TargetCaseSelection[],
): { entryChoices?: readonly PreviewEntryChoice[] } {
	const entryChoices = selections.flatMap((row) =>
		row.selectionUuid
			? [
					{
						selectionUuid: row.selectionUuid,
						caseId: row.caseId,
						...(row.caseName !== undefined && { caseName: row.caseName }),
					},
				]
			: [],
	);
	return entryChoices.length ? { entryChoices } : {};
}

/** Apply a matched target frame to the running menu session without mutating
 * the current snapshot. Root-to-leaf target order is significant: changing a
 * parent first invalidates stale structural/case descendants, and a later
 * matched child selection then installs the exact replacement. A blank datum
 * remains installed: Core considers a defined blank datum satisfied and does
 * not prompt for it, while the empty id still prevents case-backed work. */
export function previewMenuSelectionsAfterTargetCases(
	menuSource: PreviewMenuSource,
	current: Readonly<Record<string, PreviewMenuCaseSelection>>,
	projected: readonly TargetCaseSelection[],
	caseData?: PostSubmissionCaseData,
	collections: readonly PreviewTargetCaseCollection[] = [],
): Readonly<Record<string, PreviewMenuCaseSelection>> {
	const next: Record<string, PreviewMenuCaseSelection> = { ...current };
	for (const selected of projected) {
		const staleModuleUuids = dependentMenuSelectionUuids(
			menuSource,
			selected.moduleUuid,
		);
		for (const staleModuleUuid of staleModuleUuids) {
			delete next[staleModuleUuid];
		}
		const retained = next[selected.moduleUuid];
		const retainedChoice =
			retained?.cases.length === 1 ? retained.cases[0] : undefined;
		const retainedMatches =
			retained?.caseType === selected.caseType &&
			((selected.caseId === "" && retained.cases.length === 0) ||
				retainedChoice?.caseId === selected.caseId);
		const readBackProperties = caseData?.get(selected.caseType);
		const hydratedProperties =
			selected.caseId !== "" &&
			readBackProperties?.get("case_id") === selected.caseId
				? Object.fromEntries(readBackProperties)
				: undefined;
		next[selected.moduleUuid] = {
			caseType: selected.caseType,
			cases:
				selected.caseId === ""
					? []
					: [
							{
								caseId: selected.caseId,
								caseName:
									selected.caseName ??
									hydratedProperties?.case_name ??
									(retainedMatches ? retainedChoice?.caseName : undefined) ??
									"Case",
								...(hydratedProperties !== undefined
									? { caseProperties: hydratedProperties }
									: retainedMatches &&
											retainedChoice?.caseProperties !== undefined
										? { caseProperties: retainedChoice.caseProperties }
										: {}),
							},
						],
		};
		for (const recipient of selected.destinationConsumers ?? [])
			next[recipient] = carriedFirstMenuSelection(
				next[selected.moduleUuid],
				selected.moduleUuid,
			);
	}
	for (const collection of collections) {
		const staleModuleUuids = dependentMenuSelectionUuids(
			menuSource,
			collection.moduleUuid,
		);
		for (const staleModuleUuid of staleModuleUuids) {
			delete next[staleModuleUuid];
		}
		next[collection.moduleUuid] = {
			caseType: collection.caseType,
			cases: collection.cases,
		};
	}
	return next;
}

/** Whether a target module has a usable own/inherited case after its matched
 * frame selections are applied. */
export function previewTargetHasSelectedCase(args: {
	readonly menuSource: PreviewMenuSource;
	readonly current: Readonly<Record<string, PreviewMenuCaseSelection>>;
	readonly targetModuleUuid: Uuid;
	readonly projected: readonly TargetCaseSelection[];
	readonly collections?: readonly PreviewTargetCaseCollection[];
}): boolean {
	const selected = previewMenuCaseContext(
		args.menuSource,
		args.targetModuleUuid,
		previewMenuSelectionsAfterTargetCases(
			args.menuSource,
			args.current,
			args.projected,
			undefined,
			args.collections,
		),
	).selectedCase;
	return selected !== undefined;
}

/** The cases a submission changed, other than the cases it was opened for or
 * registered, read from the transaction-captured patch: every case its
 * operations created or changed, with the type and name it was saved with.
 * A case datum the entry minted reads its name from here once the case
 * exists. A historical receipt with no patch contributes none. */
export function carriedCasesFromPatch(args: {
	readonly caseDatabasePatch:
		| {
				readonly rows: readonly CaseDatabaseSnapshot["rows"][number][];
				readonly unchangedCaseIds?: readonly string[] | "all";
		  }
		| undefined;
	readonly primaryCaseIds: readonly string[];
}): CarriedSubmission["childCases"] {
	const primary = new Set(args.primaryCaseIds);
	if (args.caseDatabasePatch?.unchangedCaseIds === "all") return [];
	const unchanged = new Set(args.caseDatabasePatch?.unchangedCaseIds);
	return (args.caseDatabasePatch?.rows ?? []).flatMap((row) =>
		primary.has(row.case_id) || unchanged.has(row.case_id)
			? []
			: [
					{
						caseType: row.case_type,
						caseId: row.case_id,
						...(row.case_name === "" ? {} : { caseName: row.case_name }),
					},
				],
	);
}

/** Preserve the selected-entities collection across an automatic compatible
 * several-case link. The ordinary frame projector is scalar by design; using
 * its first value here would lose order and every case after the first. The
 * exact post-submit device snapshot supplies even a case the submission just
 * closed and a fresh restore would omit. */
export function automaticLinkedCaseCollection(args: {
	readonly choice: AfterSubmitFrameChoice;
	readonly doc: BlueprintDoc;
	readonly sourceModuleUuid: Uuid | undefined;
	readonly sourceFormType: FormType | undefined;
	readonly submittedCases: readonly PreviewCaseChoice[] | undefined;
	readonly resultCaseIds: readonly string[];
	readonly fromEndpointArguments?: boolean;
	readonly caseDatabase: CaseDatabaseSnapshot;
	/** The submitted form, which `this-form` names. */
	readonly sourceFormUuid: Uuid;
}): PreviewTargetCaseCollection | undefined {
	const entry = frameChoiceEntry(args.choice);
	const target =
		entry === undefined
			? undefined
			: resolveFormLinkTarget(
					args.doc,
					args.sourceFormUuid,
					entry.link.target,
					args.sourceModuleUuid,
				);
	if (
		entry === undefined ||
		/* HQ's flat module frame contains only the module command. It does not
		 * carry a case-selection datum, so entering that module must begin its
		 * ordinary Results journey instead of inheriting Preview's collection. */
		target?.type !== "form" ||
		entry.link.datums !== undefined ||
		args.sourceModuleUuid === undefined ||
		args.sourceFormType === undefined ||
		!CASE_LOADING_FORM_TYPES.has(args.sourceFormType)
	) {
		return undefined;
	}
	const sourceModule = menuWithInheritedCaseSettings(
		args.doc,
		args.sourceModuleUuid,
	);
	const targetModule = menuWithInheritedCaseSettings(
		args.doc,
		target.moduleUuid,
	);
	if (
		sourceModule?.caseListConfig?.selection?.kind !== "multiple" ||
		targetModule?.caseListConfig?.selection?.kind !== "multiple" ||
		sourceModule.caseType === undefined ||
		!caseSelectionCanFlowBetweenModules(sourceModule, targetModule)
	) {
		return undefined;
	}
	if (
		!CASE_LOADING_FORM_TYPES.has(
			args.doc.forms[target.formUuid]?.type ?? "survey",
		)
	) {
		return undefined;
	}
	if (
		args.resultCaseIds.length === 0 ||
		(!args.fromEndpointArguments &&
			args.resultCaseIds.length > targetModule.caseListConfig.selection.maximum)
	) {
		throw new Error(
			"A compatible several-case link received a selection outside its target limit.",
		);
	}
	const submittedById = new Map(
		(args.submittedCases ?? []).map(
			(choice) => [choice.caseId, choice] as const,
		),
	);
	const rowById = new Map(
		args.caseDatabase.rows.map((row) => [row.case_id, row] as const),
	);
	const cases = args.resultCaseIds.map((caseId) => {
		const row = rowById.get(caseId);
		if (
			row === undefined ||
			!menuOffersRecordType(targetModule, row.case_type)
		) {
			throw new Error(
				"A selected case was missing from the carried post-submit device snapshot.",
			);
		}
		const previous = submittedById.get(caseId);
		return {
			caseId,
			caseType: row.case_type,
			caseName: row.case_name || previous?.caseName || "Case",
			caseProperties: Object.fromEntries(caseRowToFormPreload(row)),
		};
	});
	return {
		moduleUuid: target.moduleUuid,
		caseType: sourceModule.caseType,
		cases,
	};
}
