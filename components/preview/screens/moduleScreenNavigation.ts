import {
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	type ModuleLanding,
	menuFormUuidsOf,
	type Uuid,
} from "@/lib/domain";
import { previewCaseSelectionPath } from "@/lib/preview/caseSelectionNavigation";
import { previewParentCaseBeforeMenu } from "@/lib/preview/engine/parentCaseSelection";
import {
	type PreviewCaseListTarget,
	type PreviewMenuSource,
	previewCaseListFormRequest,
	previewMenuCaseContext,
	previewSearchAgainReturn,
} from "@/lib/preview/menuProjection";
import { parentCaseSelectorLocation } from "@/lib/preview/screenProjection";
import type { NavigateActions } from "@/lib/routing/navigation";
import type { Location } from "@/lib/routing/types";
import type {
	PreviewCaseTarget,
	PreviewMenuCaseSelection,
	PreviewParentCaseRequest,
} from "@/lib/session/types";
import { openModuleLanding } from "./moduleLanding";

/** A configuration URL runs its owning Form/Results surface in Preview, so
 * it is as resumable as the canonical running URL. Module and module-condition
 * locations are already menu checkpoints and need no leaf restoration. */
export function previewParentCaseResumeLocation(
	loc: Location,
	moduleUuid: Uuid,
): Location | undefined {
	if (
		loc.kind === "home" ||
		loc.kind === "app-setup" ||
		loc.kind === "project-data" ||
		loc.kind === "module" ||
		loc.kind === "module-condition" ||
		loc.moduleUuid !== moduleUuid
	) {
		return undefined;
	}
	return loc;
}

/**
 * Whether the module's screen, shown in Preview at `loc`, starts its parent
 * case selection: where Core asks for the parent case before it lists the
 * screen (`parentCaseBeforeMenu`, `parentCaseSelection.ts::
 * previewParentCaseBeforeMenu`), and wherever the screen stands in for a
 * leaf of the module a worker reached past its command (a form, a case
 * list: `previewParentCaseResumeLocation`), whose entry asks for it next.
 * At the module's own URL a screen that lists its entries first lists them,
 * as `CommCareSession.getNeededData` asks for a command there.
 */
export function previewModuleAsksParentCase(args: {
	readonly loc: Location;
	readonly moduleUuid: Uuid;
	readonly parentCaseBeforeMenu: boolean;
}): boolean {
	return (
		args.parentCaseBeforeMenu ||
		previewParentCaseResumeLocation(args.loc, args.moduleUuid) !== undefined
	);
}

/** The parent case selection a module's screen starts when it needs a
 * parent case: its selector, then this module, then whatever the request it
 * continues still returns to. A module entered as the selector of a pending
 * request continues that request, so the leaf and the cancel destination
 * stay the ones the request already carries: the selector's own URL is the
 * selection in progress, never a leaf to resume. A module entered any other
 * way resumes the leaf its URL names and cancels to the screen a device's
 * Back reaches from the parent's list: the module's own screen where it
 * lists its entries before the parent case (`listsBeforeParentCase`), as
 * `CommCareSession.stepBack` pops the command of the entry that asked and
 * stops where the session asks for a command, else its structural parent's
 * menu, or Home. */
export function previewParentCaseRequestFor(args: {
	readonly loc: Location;
	readonly moduleUuid: Uuid;
	readonly selectorModuleUuid: Uuid;
	readonly structuralParentUuid: Uuid | null | undefined;
	readonly pending: PreviewParentCaseRequest | undefined;
	readonly listsBeforeParentCase?: boolean;
}): PreviewParentCaseRequest {
	const continuing =
		args.pending?.selectingModuleUuid === args.moduleUuid
			? args.pending
			: undefined;
	const resumeLocation = continuing
		? continuing.resumeLocation
		: previewParentCaseResumeLocation(args.loc, args.moduleUuid);
	return {
		selectingModuleUuid: args.selectorModuleUuid,
		returnModuleUuids: [
			args.moduleUuid,
			...(continuing?.returnModuleUuids ?? []),
		],
		...(resumeLocation !== undefined && { resumeLocation }),
		cancelLocation:
			continuing?.cancelLocation ??
			(args.listsBeforeParentCase === true && resumeLocation !== undefined
				? { kind: "module", moduleUuid: args.moduleUuid }
				: args.structuralParentUuid
					? { kind: "module", moduleUuid: args.structuralParentUuid }
					: { kind: "home" }),
		...(continuing?.previous !== undefined && {
			previous: continuing.previous,
		}),
	};
}

/**
 * The request once a case is chosen on its selector's list: the next
 * selector of its chain, which remembers this request as the one before it
 * (`previous`), so Back from the next list returns here; `undefined` where
 * the chain ends at the module that asked, which the selection goes on to.
 */
export function previewParentCaseRequestAfterChoice(
	request: PreviewParentCaseRequest,
): PreviewParentCaseRequest | undefined {
	const [next, ...remaining] = request.returnModuleUuids;
	if (next === undefined || remaining.length === 0) return undefined;
	return {
		selectingModuleUuid: next,
		returnModuleUuids: remaining,
		...(request.resumeLocation !== undefined && {
			resumeLocation: request.resumeLocation,
		}),
		...(request.cancelLocation !== undefined && {
			cancelLocation: request.cancelLocation,
		}),
		previous: request,
	};
}

/**
 * Where a selector list's own Back goes. After a case chosen on an earlier
 * selector of the same request, it returns to that selector's list with its
 * case let go (`letGo`), its request standing again, as
 * `CommCareSession.stepBack` pops the last datum the session collected and
 * stops where the session asks for that datum again (Android's Back, and Web
 * Apps' address less its last selection); otherwise it cancels the request
 * to the screen it was asked from (`cancelLocation`).
 */
export function previewParentCaseStepBack(request: PreviewParentCaseRequest):
	| {
			readonly kind: "earlier-selector";
			readonly request: PreviewParentCaseRequest;
			readonly letGo: Uuid;
			readonly location: Location;
	  }
	| { readonly kind: "cancel"; readonly location: Location } {
	const previous = request.previous;
	return previous === undefined
		? { kind: "cancel", location: request.cancelLocation ?? { kind: "home" } }
		: {
				kind: "earlier-selector",
				request: previous,
				letGo: previous.selectingModuleUuid,
				location: parentCaseSelectorLocation(previous.selectingModuleUuid),
			};
}

/** What choosing a menu's tile reads and writes. */
export interface PreviewMenuTileActions {
	readonly setPreviewCaseTarget: (
		target: PreviewCaseTarget | undefined,
	) => void;
	readonly setPreviewParentCaseRequest: (
		request: PreviewParentCaseRequest | undefined,
	) => void;
	readonly navigate: Pick<
		NavigateActions,
		"push" | "openCaseList" | "openModule"
	>;
}

/**
 * Choose a menu's tile, on the first menu or on a menu's screen. The tile is
 * a menu's command, which names no form, so a case target an earlier screen
 * left (a form held for a list) is let go first, on every route. Where the
 * menu asks for its parent case before it lists its screen
 * (`parentCaseSelection.ts::previewParentCaseBeforeMenu`) the parent's list
 * opens, asking for it, and Back from it cancels to `cancelLocation`, the
 * screen the tile was on; otherwise the menu opens where its landing says,
 * its forms listed first even where one of them asks for a parent case after
 * its command.
 */
export function choosePreviewMenuTile(
	actions: PreviewMenuTileActions,
	args: {
		readonly source: PreviewMenuSource & { readonly doc: BlueprintDoc };
		readonly moduleUuid: Uuid;
		readonly selections: Readonly<Record<string, PreviewMenuCaseSelection>>;
		readonly cancelLocation: Location;
		readonly landing: ModuleLanding;
	},
): void {
	actions.setPreviewCaseTarget(undefined);
	const required = previewMenuCaseContext(
		args.source,
		args.moduleUuid,
		args.selections,
	).requiredParentCase;
	if (
		required !== undefined &&
		previewParentCaseBeforeMenu(args.source.doc, args.moduleUuid)
	) {
		actions.setPreviewParentCaseRequest({
			selectingModuleUuid: required.moduleUuid,
			returnModuleUuids: [args.moduleUuid],
			cancelLocation: args.cancelLocation,
		});
		actions.navigate.push(parentCaseSelectorLocation(required.moduleUuid));
		return;
	}
	openModuleLanding(actions.navigate, args.moduleUuid, args.landing);
}

/** The locations Preview runs a module's case list at. */
function isListLocation(
	loc: Location,
): loc is Extract<
	Location,
	{ kind: "cases" | "search-config" | "detail-config" | "data-review" }
> {
	return (
		loc.kind === "cases" ||
		loc.kind === "search-config" ||
		loc.kind === "detail-config" ||
		loc.kind === "data-review"
	);
}

/** The case target a parent case selection keeps: the form the list it
 * resumes holds, chosen before its cases, so that list asks for its case
 * and opens that form once the parent case is chosen, as Formplayer asks for
 * a form's parent case and then its case after the form's command (a crumb
 * at that form cuts the session back to the command,
 * `utils.js::CloudcareUrl.spliceSelections`). Any other target is let go:
 * a case already chosen belongs to the parent case being chosen again. */
export function previewTargetKeptForParentCase(
	source: PreviewMenuSource,
	target: PreviewCaseTarget | undefined,
	request: PreviewParentCaseRequest,
): PreviewCaseTarget | undefined {
	const resume = request.resumeLocation;
	if (target === undefined || resume === undefined || !isListLocation(resume))
		return undefined;
	/* The forms that list's menu offers, as its screen reads them
	 * (`useOrderedMenuForms`): a menu listing another menu's forms owns none
	 * of its own. */
	const caseLoading = menuFormUuidsOf(source, resume.moduleUuid).filter(
		(formUuid) => {
			const form = source.forms[formUuid];
			return form !== undefined && CASE_LOADING_FORM_TYPES.has(form.type);
		},
	);
	const held = previewCaseListFormRequest(target, caseLoading);
	return held === undefined ? undefined : { formUuid: held };
}

/** The lists a worker chooses on after `list` on the way to a form `asking`
 * opens (`caseSelectionNavigation.ts::previewCaseSelectionPath`), the last of
 * which is `asking` itself; `undefined` where `list` is `asking`'s own list
 * or no list on that way. On a menu listing another menu's forms, the parent
 * list is the listing menu's parent screen (`listedForms.ts::
 * basicMenuSelectionPath`), as HQ's suite shows the source's parent datum
 * with the listing menu's parent selection detail
 * (`entries.py::EntriesHelper.get_datum_meta_module`). */
export function previewListsChosenAfter(
	doc: BlueprintDoc,
	asking: Uuid,
	list: Uuid,
): readonly Uuid[] | undefined {
	const lists = previewCaseSelectionPath(doc, asking).map(
		({ detail }) => detail,
	);
	const at = lists.indexOf(list);
	return at === -1 || at === lists.length - 1 ? undefined : lists.slice(at + 1);
}

/**
 * Where a form goes back to an earlier list on its way, `list`, whose choice
 * no longer serves it (Web Apps refused the case chosen there, or the Search
 * run there no longer stands): that list, asking for its case again as the
 * menu that opens the form (`laterLists`' last) asked for it, then each list
 * chosen after it (`laterLists`). The list reads its cases for that menu
 * (`workerModule.ts::searchSelectionSource` over the request's last return),
 * so on a menu listing another menu's forms it shows the source's parent
 * cases the worker chose from, and choosing one goes on toward the form, as
 * a device's session asks for the datums after the one it stepped back to.
 * A form that opens on a case chosen on that menu's list resumes there,
 * holding the form as `previewCaseListReturn` holds it; any other form
 * resumes itself. Back from the list cancels to the form's menu.
 */
export function previewEarlierListAgain(args: {
	readonly target: PreviewCaseListTarget | undefined;
	readonly form: { readonly moduleUuid: Uuid; readonly formUuid: Uuid };
	readonly list: Uuid;
	readonly laterLists: readonly Uuid[];
	readonly opensOnChosenCase: boolean;
}): {
	readonly target: { readonly formUuid: Uuid } | undefined;
	readonly request: PreviewParentCaseRequest;
	readonly location: Location;
} {
	const asking = args.laterLists.at(-1) ?? args.form.moduleUuid;
	return {
		target: args.opensOnChosenCase
			? previewSearchAgainReturn(args.target, args.form, asking).target
			: undefined,
		request: {
			selectingModuleUuid: args.list,
			returnModuleUuids:
				args.laterLists.length > 0 ? args.laterLists : [asking],
			resumeLocation: args.opensOnChosenCase
				? { kind: "cases", moduleUuid: asking }
				: { kind: "form", ...args.form },
			cancelLocation: { kind: "module", moduleUuid: args.form.moduleUuid },
		},
		location: parentCaseSelectorLocation(args.list),
	};
}
