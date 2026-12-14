/**
 * Preview-mode breadcrumb trail — the running-app wayfinding derivation.
 *
 * In preview the trail follows the RUNNING APP, not the editor: a case-list
 * URL is the case-selection step for a case-loading form, so its trailing
 * crumb names that FORM (never "Search" / "Results" / "Details") and
 * the picked case appends after it; a form URL names the form and, when the
 * session's case target binds THIS form, the bound case: after the form where
 * the worker chose the form before the case, and before it, after the menu
 * that chose it, where the form was chosen from the menu the case opened, in
 * the order of the session's steps, as Web Apps' trail reads.
 *
 * This derivation shares the case-binding predicate with PreviewShell. Its
 * state tests cover naming and destinations; browser journeys check the
 * rendered trail and running screen together.
 */

import type { Uuid } from "@/lib/doc/types";
import { CASE_LOADING_FORM_TYPES, type FormType } from "@/lib/domain";
import type { LanguageTag } from "@/lib/domain/localization";
import type { PreviewScreen } from "@/lib/preview/engine/types";
import {
	type PreviewHeldCaseListMenu,
	type PreviewHeldCaseSelection,
	type PreviewSessionSource,
	previewCaseListFormRequest,
	previewMenuHeldSelections,
	previewMenuSelectionsLetGo,
	previewSelectionsBefore,
} from "@/lib/preview/menuProjection";
import { runtimeMessage } from "@/lib/preview/runtimeMessages";
import type { Location } from "@/lib/routing/types";
import type {
	PreviewCaseTarget,
	PreviewMenuCaseSelection,
	PreviewSelectedCase,
} from "@/lib/session/types";
import type { BreadcrumbItem } from "./breadcrumbs";

/** The slice of a form the trail needs: uuid (identity), name (label), and
 *  type (case-loading vs register — decides the case crumb and reselect). */
export interface PreviewTrailForm {
	uuid: Uuid;
	name: string;
	type: FormType;
}

/**
 * A preview breadcrumb — the URL-driven `BreadcrumbItem` plus the one
 * preview-only behavior the running app needs.
 */
export interface PreviewBreadcrumbItem extends BreadcrumbItem {
	/**
	 * Present on a case-loading form's crumb. A case-loading form is reached
	 * THROUGH its case list (pick a case → optional detail → form), so clicking
	 * its crumb re-enters that selection step — re-open the case list with this
	 * form as the continue target — rather than re-navigating to the form the
	 * user is already on. Carries the form uuid the strip seeds as the target.
	 * Absent on a register form's crumb, which has no case step (it stays a
	 * plain terminal location).
	 */
	reselectCaseFor?: Uuid;
	/**
	 * Present on the crumb of a case the worker chose before choosing the
	 * form from the menu it opened: the module whose screen holds that case.
	 * Web Apps' trail names the case before the form, and its crumb cuts the
	 * session's selections back to the case (`spliceSelections`), so the
	 * screen it reaches is the menu with the case held, where a step back off
	 * the form lands too.
	 */
	holdsCaseOn?: Uuid;
	/**
	 * Present beside `holdsCaseOn` where the menu that holds the case is a
	 * case list's own form menu, on the crumb of the case of a form chosen
	 * there: the cases that menu holds, which the crumb reaches again on the
	 * menu's own history entry (`lib/routing/previewHeldMenu.ts`). Absent on
	 * a menu screen's case crumb, which reaches the menu screen.
	 */
	holdsCaseListMenu?: PreviewHeldCaseListMenu;
	/**
	 * Present on the crumb of every case the session holds: the menus whose
	 * cases the session chose up to and including this one, in the order
	 * they were chosen; and on every other crumb after one, those of the last
	 * case crumb before it. Web Apps' crumb keeps the selections before its
	 * own (`spliceSelections`), so these stay chosen wherever their lists
	 * are, a parent case a list off the trail chose included, and a menu's
	 * or a form's crumb lets go only the cases named after it
	 * (`previewBreadcrumbLetGo`).
	 */
	keepsCasesOf?: readonly Uuid[];
	/**
	 * Present on the crumb of a parent case a list off the trail chose (a
	 * module's `parentCaseModuleUuid` naming a menu elsewhere): the menu the
	 * screen it reaches belongs to. Web Apps' trail grows one crumb per
	 * selection, this case's among them, and the crumb cuts the session back
	 * to the screen after it: the list that asks for the next case, or the
	 * menu where it was the last one chosen. Every case chosen after it goes.
	 */
	parentCaseOn?: Uuid;
}

/**
 * Whether the ephemeral preview case target binds the form the user is
 * currently on.
 *
 * THE shared predicate: both the preview engine (`PreviewShell`, which grafts
 * the bound `caseId` onto the form screen) and the breadcrumb (which names the
 * bound case) gate on it, so the loaded case and the displayed case can never
 * disagree. A target left over from a different form — e.g. a follow-up form's
 * case still in session when the user opens a register form — does NOT bind,
 * so the register form both shows and loads no case.
 */
export function previewCaseTargetBindsLocation(
	loc: Location,
	target: PreviewCaseTarget | undefined,
): boolean {
	return loc.kind === "form" && target?.formUuid === loc.formUuid;
}

/** Inputs to `previewBreadcrumbTrail` — all plain data, no hooks, so the
 *  derivation is pure and directly testable. */
export interface PreviewTrailInput {
	language?: LanguageTag;
	loc: Location;
	/** The URL-derived trail (home + module + …) from `useBreadcrumbs`. Only
	 *  its home and module crumbs are reused; the rest is rebuilt to follow the
	 *  running app. */
	baseBreadcrumbs: BreadcrumbItem[];
	/** The current module's uuid, or `undefined` off a module screen. */
	moduleUuid: Uuid | undefined;
	/** The current module's forms, in order. */
	moduleForms: readonly PreviewTrailForm[];
	/** The case-loading form the case list feeds + the case picked for it. */
	previewCaseTarget: PreviewCaseTarget | undefined;
	/** The case open in the running-app case list's detail/confirm. */
	previewSelectedCase: PreviewSelectedCase | undefined;
	/** The screen the preview projection actually admitted. When a condition,
	 * hidden child, or direct case-dependent leaf falls back to another screen,
	 * the trail must follow that rendered screen instead of the requested URL. */
	renderedScreen?: PreviewScreen;
	/** Where the platform Preview plays opens the app
	 *  (`lib/preview/platform.ts`, `appHome`). Android opens on the phone's
	 *  home screen, so the module list sits one step below it. */
	appHome?: "root-menu" | "device-home";
	/** Preview on Android is showing the phone's home screen. */
	atDeviceHome?: boolean;
	/** The app's name, the module list's crumb under Android's home. */
	appName?: string;
	/** Menus that show their forms in the menu above and so have no screen
	 *  of their own: the trail names the screen that lists their forms, never
	 *  the menu. */
	screenlessModuleUuids?: ReadonlySet<string>;
	/** The cases the rendered menu screen's session holds, in the order they
	 *  were chosen (`menuProjection.ts::previewMenuHeldSelections`). */
	menuHeldCases?: readonly PreviewHeldCaseSelection[];
	/** On a list or a form, the cases the session chose before the screen's
	 *  own: the parent cases its menu goes on with, in the order they were
	 *  chosen (`menuProjection.ts::previewSelectionsBefore` of the list's
	 *  menu, or of the menu whose list chose the form's case). */
	heldBefore?: readonly PreviewHeldCaseSelection[];
}

/**
 * The cases the session holds that the trail names on the screen on show,
 * in the order they were chosen, as Web Apps' trail grows one crumb per
 * selection whatever screen follows (`MenuSession.handleInput`). On a menu
 * screen, every case its menu holds (`menuHeldCases`); on a list, the cases
 * chosen before the list's own (its menu's parent cases); on a form, those
 * chosen before the case the form's own list chose: the list that chose it
 * where the form was chosen from the menu after its case, else the form's.
 */
export function previewTrailHeldCases(args: {
	readonly source: PreviewSessionSource;
	readonly selections: Readonly<Record<string, PreviewMenuCaseSelection>>;
	readonly loc: Location;
	readonly moduleUuid: Uuid | undefined;
	readonly renderedScreen: PreviewScreen;
	readonly previewCaseTarget: PreviewCaseTarget | undefined;
}): {
	readonly menuHeldCases: PreviewHeldCaseSelection[];
	readonly heldBefore: PreviewHeldCaseSelection[];
} {
	const { source, selections, loc, moduleUuid, renderedScreen } = args;
	if (renderedScreen.type === "module")
		return {
			menuHeldCases: previewMenuHeldSelections(
				source,
				renderedScreen.moduleUuid,
				selections,
			),
			heldBefore: [],
		};
	if (moduleUuid === undefined) return { menuHeldCases: [], heldBefore: [] };
	const choosingModuleUuid =
		loc.kind === "form" &&
		previewCaseTargetBindsLocation(loc, args.previewCaseTarget)
			? (args.previewCaseTarget?.formChosenAfterCase?.caseListModuleUuid ??
				moduleUuid)
			: moduleUuid;
	return {
		menuHeldCases: [],
		heldBefore: previewSelectionsBefore(source, choosingModuleUuid, selections),
	};
}

/** The label of a crumb naming the cases a step chose. */
function caseCrumbLabel(
	cases: readonly { readonly caseName?: string }[],
	language: LanguageTag | undefined,
	count = cases.length,
): string {
	return count === 1
		? cases[0]?.caseName ||
				runtimeMessage(language, "caseCountOne", { count: 1 })
		: runtimeMessage(language, "caseCountMany", { count });
}

/** Where the crumbs of parent cases go that no later case on the trail
 *  follows: after the crumb `afterKey` names (the end of the trail where it
 *  names none, or none present), reaching `location`, a screen of the menu
 *  `screenModuleUuid`; `reselectCaseFor` where that screen is a list
 *  holding the form chosen before its cases. */
interface HeldCaseTail {
	readonly afterKey?: string;
	readonly location: Location;
	readonly screenModuleUuid: Uuid;
	readonly reselectCaseFor?: Uuid;
}

/**
 * A trail with a crumb for each case the session holds, in the order they
 * were chosen, as Web Apps' trail adds one crumb per selection
 * (`MenuSession.handleInput` adds each step's breadcrumb as the session
 * steps past it) and Android's form title names each step of the frame, a
 * case by its name (`CommCareActivity.getTitle`). A case chosen on a menu of
 * the trail follows that menu's crumb and reaches the menu that holds it
 * (`holdsCaseOn`). A parent case a list off the trail chose was asked for by
 * the next menu's command, so it follows that menu's crumb, before the
 * menu's own case, and reaches that menu's list (`parentCaseOn`); with no
 * later case on the trail it goes where `tail` says. `own` replaces the
 * crumb of one menu's case (a form's case, whose crumb names its form menu).
 */
function withHeldCaseCrumbs(
	trail: readonly PreviewBreadcrumbItem[],
	held: readonly PreviewHeldCaseSelection[],
	language: LanguageTag | undefined,
	tail: HeldCaseTail,
	own?: { readonly moduleUuid: Uuid; readonly crumb: PreviewBreadcrumbItem },
): PreviewBreadcrumbItem[] {
	const items = [...trail];
	const keeps: Uuid[] = [];
	let pending: { selection: PreviewHeldCaseSelection; keeps: Uuid[] }[] = [];
	const parentCrumb = (
		entry: (typeof pending)[number],
		location: Location,
		screenModuleUuid: Uuid,
		reselectCaseFor?: Uuid,
	): PreviewBreadcrumbItem => ({
		key: heldCrumbKey(entry.selection),
		label: caseCrumbLabel(entry.selection.cases, language),
		location,
		parentCaseOn: screenModuleUuid,
		keepsCasesOf: entry.keeps,
		...(reselectCaseFor !== undefined && { reselectCaseFor }),
	});
	for (const selection of held) {
		if (selection.cases.length === 0) continue;
		keeps.push(selection.moduleUuid);
		const isOwn = own?.moduleUuid === selection.moduleUuid;
		const at = items.findIndex(
			(crumb) => crumb.key === `m:${selection.moduleUuid}`,
		);
		if ((at < 0 || selection.askedForBy !== undefined) && !isOwn) {
			pending.push({ selection, keeps: [...keeps] });
			continue;
		}
		const parents = pending.map((entry) =>
			parentCrumb(
				entry,
				{ kind: "cases", moduleUuid: selection.moduleUuid },
				selection.moduleUuid,
			),
		);
		pending = [];
		const crumb: PreviewBreadcrumbItem =
			isOwn && own !== undefined
				? { ...own.crumb, keepsCasesOf: [...keeps] }
				: {
						key: heldCrumbKey(selection),
						label: caseCrumbLabel(selection.cases, language),
						location: { kind: "module", moduleUuid: selection.moduleUuid },
						holdsCaseOn: selection.moduleUuid,
						keepsCasesOf: [...keeps],
					};
		items.splice(at < 0 ? items.length : at + 1, 0, ...parents, crumb);
	}
	if (pending.length > 0) {
		const at =
			tail.afterKey === undefined
				? -1
				: items.findIndex((crumb) => crumb.key === tail.afterKey);
		items.splice(
			at < 0 ? items.length : at + 1,
			0,
			...pending.map((entry) =>
				parentCrumb(
					entry,
					tail.location,
					tail.screenModuleUuid,
					tail.reselectCaseFor,
				),
			),
		);
	}
	return withCasesKeptBefore(items);
}

/** Whether a crumb names a case the session holds on a menu or a parent
 *  case a list off the trail chose. */
function isHeldCaseCrumb(crumb: PreviewBreadcrumbItem): boolean {
	return crumb.holdsCaseOn !== undefined || crumb.parentCaseOn !== undefined;
}

/** Every crumb after a held case's crumb carries the menus whose cases come
 *  before it (`keepsCasesOf`, the last such crumb's), so its cut keeps them,
 *  as Web Apps' crumb keeps every selection before it. */
function withCasesKeptBefore(
	items: readonly PreviewBreadcrumbItem[],
): PreviewBreadcrumbItem[] {
	let kept: readonly Uuid[] = [];
	return items.map((crumb) => {
		if (isHeldCaseCrumb(crumb)) {
			kept = crumb.keepsCasesOf ?? kept;
			return crumb;
		}
		return kept.length > 0 ? { ...crumb, keepsCasesOf: kept } : crumb;
	});
}

/**
 * The menu selections a crumb's cut lets go in Preview, as Web Apps'
 * breadcrumb cuts the session's selections back to the step it names and
 * keeps every one before it (`router.js::breadcrumbSelect`,
 * `utils.js::CloudcareUrl.spliceSelections`). Each crumb keeps the menus
 * above the screen it reaches and the cases named before it
 * (`keepsCasesOf`): a parent case a list off the trail chose keeps itself
 * and lets go every later case; a held case's crumb keeps its own menu's
 * case; a form's crumb, and the crumb of the form a list holds (`pf:`),
 * lets go the form's menu's own case and every case named after the form,
 * a parent case asked for after the form's command included; Home and a
 * menu's crumb let go every case named after them. Any other crumb (the
 * screen on show, a case being viewed) lets nothing go.
 */
export function previewBreadcrumbLetGo(
	doc: PreviewSessionSource,
	selections: Readonly<Record<string, PreviewMenuCaseSelection>>,
	crumb: PreviewBreadcrumbItem,
): Uuid[] {
	const keeps = crumb.keepsCasesOf ?? [];
	if (crumb.parentCaseOn !== undefined)
		return previewMenuSelectionsLetGo(doc, selections, {
			moduleUuid: crumb.parentCaseOn,
			keeps,
		});
	if (crumb.holdsCaseOn !== undefined)
		return previewMenuSelectionsLetGo(doc, selections, {
			moduleUuid: crumb.holdsCaseOn,
			through: true,
			keeps,
		});
	if (crumb.reselectCaseFor !== undefined || crumb.key.startsWith("pf:")) {
		const location = crumb.location;
		return location.kind === "form" || location.kind === "cases"
			? previewMenuSelectionsLetGo(doc, selections, {
					moduleUuid: location.moduleUuid,
					keeps,
				})
			: [];
	}
	if (crumb.key === "home" || crumb.key.startsWith("m:"))
		return previewMenuSelectionsLetGo(doc, selections, {
			moduleUuid: crumb.key.startsWith("m:")
				? (crumb.key.slice(2) as Uuid)
				: undefined,
			keeps,
		});
	return [];
}

function heldCrumbKey(selection: PreviewHeldCaseSelection): string {
	return `held:${selection.moduleUuid}:${selection.cases.map((choice) => choice.caseId).join(",")}`;
}

/** The crumb of the phone's home screen above Android's module list; its
 *  handler returns to the home screen. */
export const DEVICE_HOME_CRUMB_KEY = "device-home";

/**
 * Build the preview-mode breadcrumb trail. Returns `baseBreadcrumbs`
 * unchanged when there's no module context (home) — there's nothing
 * running-app-specific to rewrite. Callers invoke this only while previewing;
 * edit mode renders `baseBreadcrumbs` directly.
 */
export function previewBreadcrumbTrail(
	input: PreviewTrailInput,
): PreviewBreadcrumbItem[] {
	const {
		loc,
		baseBreadcrumbs: sourceBreadcrumbs,
		language,
		moduleUuid,
		moduleForms,
		previewCaseTarget,
		previewSelectedCase,
		renderedScreen,
	} = input;
	/* The running app's trail names only screens a worker passes through: a
	 * menu that shows its forms in the menu above has no screen, so its
	 * crumb leaves every trail, a submenu's that keeps its screen included. */
	const baseBreadcrumbs = sourceBreadcrumbs
		.filter(
			(crumb) =>
				!crumb.key.startsWith("m:") ||
				input.screenlessModuleUuids?.has(crumb.key.slice(2)) !== true,
		)
		.map((crumb) =>
			crumb.key === "home"
				? { ...crumb, label: runtimeMessage(language, "home") }
				: crumb,
		);

	if (renderedScreen?.type === "home") {
		const home = baseBreadcrumbs.filter(
			(crumb) => crumb.location.kind === "home",
		);
		/* Android: the phone's home screen is one crumb; the module list is
		 * that crumb and the app's root below it. */
		if (input.appHome === "device-home" && input.atDeviceHome !== true) {
			return [
				{
					key: DEVICE_HOME_CRUMB_KEY,
					label: runtimeMessage(language, "home"),
					location: { kind: "home" },
				},
				{
					key: "home",
					label: input.appName ?? runtimeMessage(language, "home"),
					location: { kind: "home" },
				},
			];
		}
		return home;
	}
	if (renderedScreen?.type === "module") {
		const targetKey = `m:${renderedScreen.moduleUuid}`;
		const targetIndex = baseBreadcrumbs.findIndex(
			(crumb) => crumb.key === targetKey,
		);
		if (targetIndex >= 0)
			return withHeldCaseCrumbs(
				baseBreadcrumbs.slice(0, targetIndex + 1),
				input.menuHeldCases ?? [],
				language,
				{
					location: { kind: "module", moduleUuid: renderedScreen.moduleUuid },
					screenModuleUuid: renderedScreen.moduleUuid,
				},
			);
	}

	if (!moduleUuid) return baseBreadcrumbs;

	const homeAndModule = baseBreadcrumbs.filter(
		(b) => b.location.kind === "home" || b.key.startsWith("m:"),
	);

	/* Preview runs the surface a configuration URL's condition governs, so
	 * the trail is that surface's. A root module's condition is decided on
	 * Home; a child's is decided on its parent menu; a form's condition reads
	 * as the form. The "When it appears" crumb belongs to authoring only. */
	if (loc.kind === "module-condition") {
		return homeAndModule.filter((b) => b.key !== `m:${loc.moduleUuid}`);
	}
	if (
		loc.kind === "form-condition" ||
		loc.kind === "form-operations" ||
		loc.kind === "form-links"
	) {
		return previewBreadcrumbTrail({
			...input,
			loc: { kind: "form", moduleUuid, formUuid: loc.formUuid },
		});
	}

	if (loc.kind === "form") {
		const form = moduleForms.find((f) => f.uuid === loc.formUuid);
		const isCaseLoading =
			form !== undefined && CASE_LOADING_FORM_TYPES.has(form.type);
		/* Name the bound selection ONLY when the session target binds THIS form —
		 * the same predicate PreviewShell grafts the cases on, so the crumb
		 * and the loaded case never disagree. A target carried over from
		 * another form (e.g. a follow-up's case when a register form opens) is
		 * not this form's, so no case crumb appears. */
		const bound = previewCaseTargetBindsLocation(loc, previewCaseTarget)
			? previewCaseTarget
			: undefined;
		// Web Apps can stop a link before the menu's form command. Its
		// signed picker uses the form URL, but the worker is still on
		// the menu's list and can choose any of its forms after the case.
		if (
			bound?.menuChoiceOnRewind !== undefined &&
			bound.opening?.next?.selectionUuid === bound.menuChoiceOnRewind
		)
			return previewBreadcrumbTrail({
				...input,
				loc: { kind: "cases", moduleUuid },
				previewCaseTarget: undefined,
			});
		const boundCases = bound?.cases ?? [];
		const collection = bound?.recordSelection;
		const formLocation: Location = {
			kind: "form",
			moduleUuid,
			formUuid: loc.formUuid,
		};
		const caseCrumb =
			boundCases.length === 0 && !collection
				? undefined
				: {
						key: `cases:${collection?.id ?? boundCases.map((choice) => choice.caseId).join(",")}`,
						label: caseCrumbLabel(
							boundCases,
							language,
							bound?.recordSelectionCount,
						),
					};
		const chosenAfter = bound?.formChosenAfterCase;
		/* A form chosen from a menu after its case sits above the case, as
		 * Web Apps' trail reads: the case after the menu that chose it, then
		 * the form. The case's crumb reaches that menu with the case held. */
		if (chosenAfter !== undefined && caseCrumb !== undefined) {
			const holder = chosenAfter.caseListModuleUuid;
			const held: PreviewBreadcrumbItem =
				chosenAfter.fromCaseListMenu === true
					? {
							...caseCrumb,
							location: { kind: "cases", moduleUuid: holder },
							holdsCaseOn: holder,
							holdsCaseListMenu: {
								moduleUuid: holder,
								cases: boundCases,
								...(collection && {
									recordSelection: collection,
									recordSelectionCount: bound?.recordSelectionCount,
								}),
							},
						}
					: {
							...caseCrumb,
							location: { kind: "module", moduleUuid: holder },
							holdsCaseOn: holder,
						};
			const formCrumb: PreviewBreadcrumbItem = {
				key: `f:${loc.formUuid}`,
				label: form?.name ?? "Form",
				location: formLocation,
			};
			/* The parent cases the holder goes on with come before its case,
			 * each where the session chose it. */
			return [
				...withHeldCaseCrumbs(
					homeAndModule,
					[
						...(input.heldBefore ?? []),
						{ moduleUuid: holder, cases: boundCases },
					],
					language,
					{
						location: { kind: "cases", moduleUuid: holder },
						screenModuleUuid: holder,
					},
					{ moduleUuid: holder, crumb: held },
				),
				formCrumb,
			];
		}
		/* A form chosen before its case: the form, then its parent cases and
		 * its case, and the form's crumb re-enters the case selection that
		 * holds the form. A parent case chosen on a menu of the trail follows
		 * that menu; one a list off the trail chose was asked for by the
		 * form's command, so it follows the form, and its crumb re-enters the
		 * selection after it, holding the form. */
		const formCrumbKey = `f:${loc.formUuid}`;
		return withHeldCaseCrumbs(
			[
				...homeAndModule,
				{
					key: formCrumbKey,
					label: form?.name ?? "Form",
					location: formLocation,
					...(isCaseLoading ? { reselectCaseFor: loc.formUuid } : {}),
				},
				...(caseCrumb === undefined
					? []
					: [{ ...caseCrumb, location: formLocation }]),
			],
			input.heldBefore ?? [],
			language,
			{
				afterKey: formCrumbKey,
				location: formLocation,
				screenModuleUuid: moduleUuid,
				...(isCaseLoading ? { reselectCaseFor: loc.formUuid } : {}),
			},
		);
	}

	if (
		loc.kind === "cases" ||
		loc.kind === "search-config" ||
		loc.kind === "detail-config" ||
		// Preview shows the running case list for the data review screen's
		// URL (like the config kinds), so its trail follows the same
		// running-app rewrite.
		loc.kind === "data-review"
	) {
		/* The parent cases the list's menu goes on with, each where the
		 * session chose it; one a list off the trail chose follows the form
		 * held before it, or the list's menu, and reaches this list. */
		const items: PreviewBreadcrumbItem[] = [...homeAndModule];
		/* Name the case-loading form this list opens once a case is chosen:
		 * the form the worker chose before the case, which the list holds
		 * (`previewCaseListFormRequest`). With none held the list goes on to
		 * the menu, however many forms it lists, so no form is named. */
		const caseLoading = moduleForms.filter((f) =>
			CASE_LOADING_FORM_TYPES.has(f.type),
		);
		const heldFormUuid = previewCaseListFormRequest(
			previewCaseTarget,
			caseLoading.map((form) => form.uuid),
		);
		const targetForm = caseLoading.find((f) => f.uuid === heldFormUuid);
		if (targetForm) {
			items.push({
				key: `pf:${targetForm.uuid}`,
				label: targetForm.name,
				location: { kind: "cases", moduleUuid },
			});
		}
		const withParents = withHeldCaseCrumbs(
			items,
			input.heldBefore ?? [],
			language,
			{
				afterKey: targetForm ? `pf:${targetForm.uuid}` : `m:${moduleUuid}`,
				location: { kind: "cases", moduleUuid },
				screenModuleUuid: moduleUuid,
			},
		);
		items.splice(0, items.length, ...withParents);
		if (previewSelectedCase) {
			items.push({
				key: `case:${previewSelectedCase.caseId}`,
				label:
					previewSelectedCase.caseName ||
					runtimeMessage(language, "caseCountOne", { count: 1 }),
				location: { kind: "cases", moduleUuid },
			});
		}
		return items;
	}

	return baseBreadcrumbs;
}
