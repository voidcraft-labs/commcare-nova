import type { LookupValidationContext } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type Form,
	type MenuScreen,
	menuFormUuidsOf,
	menuScreenContributors,
	menuScreenEntries,
	menuScreenKey,
	menuScreenOf,
	menuTileScreenOf,
	menuWithInheritedCaseSettings,
	moduleHasCaseListMenuItem,
	moduleShowsFormsInMenuAbove,
	rootSelectionAlignment,
	type Uuid,
} from "@/lib/domain";
import {
	caseListSessionDatums,
	entrySessionDatums,
	type FormLinkProjectionContext,
	formLinkProjectionContext,
	moduleFrameActionsBuildable,
} from "../../formLinkProjection";
import { lookupWireNaming } from "../../lookup/naming";
import type { SessionDatum } from "../../session";
import { type ValidationError, validationError } from "../errors";

/**
 * A submenu under a menu whose case list groups its cases, where the parent
 * menu never asks for its chosen case.
 *
 * HQ aligns every entry of a submenu with its root menu's first form
 * (`suite_xml/sections/entries.py::EntriesHelper.add_parent_datums`) and
 * carries each of that form's datums the worker does not choose into the
 * submenu's entry. Where the first form opens a chosen case of a list that
 * groups its tiles, one such datum is the group's parents,
 * `<case datum>_parent_ids`, which reads the chosen case
 * (`get_extra_case_id_datums`). A submenu of another case type, or one whose
 * entry chooses nothing first, never chooses that case itself, so it reads
 * the case only where the menus on the way have already asked for it: Core
 * asks a menu's case before listing it only where every entry of the menu
 * needs that one datum first (`CommCareSession.getNeededData`,
 * `getDataNeededByAllEntries`). A form beside it that opens without a chosen
 * case (a registration, a survey), or a submenu showing its forms there
 * whose entries need the carried group first, keeps the menu forms first,
 * and computing the carried datum then throws ("... /session/data/case_id
 * which is not a valid question or value"; for a list that chooses several
 * cases, the selected cases' instance has not been loaded): Formplayer's
 * `MenuSession.computeDatum` answers the request with that error, and
 * Android's `SessionNavigator.handleCompute` shows it and returns the worker
 * home (`proof/native/core/TileGroupingRuntimeTest.java`). The worker meets
 * it as they choose the submenu, or, where the submenu shows its forms in
 * the menu above, as they choose one of those forms.
 *
 * The walk below is Core's over the entries both exports write: through each
 * menu on the way to the submenu's entry, the datums every entry of that
 * menu needs first, then the entry's own, in order, until it reaches the
 * carried group datum.
 */
export function groupedRootCaseNeverChosen(
	doc: BlueprintDoc,
	lookupContext: LookupValidationContext,
): ValidationError[] {
	if (
		!doc.moduleOrder.some(
			(uuid) => doc.modules[uuid]?.caseListConfig?.tile?.grouping !== undefined,
		)
	)
		return [];
	const context = formLinkProjectionContext(doc, {
		lookupNaming:
			lookupContext.kind === "available"
				? lookupWireNaming(lookupContext.definitions)
				: undefined,
	});
	const held = new Map<string, ReadonlySet<string>>();
	const findings: ValidationError[] = [];
	for (const moduleUuid of doc.moduleOrder) {
		const module = doc.modules[moduleUuid];
		if (!module?.parentModuleUuid) continue;
		// The walk reads the entry datums of every entry of every screen on
		// the way, each contributor's forms included; a menu among them whose
		// topology or case types the projection cannot read is another rule's
		// finding. Entry datums read no more than that, so a form whose own
		// case operations are still unsettled (a reading in progress) is
		// walked.
		const screens = screensOnTheWay(doc, moduleUuid);
		const contributors = screens.flatMap((screen) =>
			menuScreenContributors(doc, screen),
		);
		if (!moduleFrameActionsBuildable(doc, [moduleUuid, ...contributors], true))
			continue;
		const unread = firstUnreadGroupEntry(doc, context, held, moduleUuid);
		if (unread === undefined) continue;
		const parent = rootSelectionAlignment(doc, {
			kind: "browse",
			module: moduleUuid,
		}).parentEntry;
		const rootUuid = parent?.module ?? module.parentModuleUuid;
		const root = doc.modules[rootUuid];
		const rootForm =
			parent?.kind === "form" ? doc.forms[parent.form] : undefined;
		if (root === undefined || rootForm === undefined) continue;
		const caseType = root.caseType ?? "";
		const rootScreen = menuScreenOf(doc, rootUuid);
		const disagreeing = screens.some(
			(screen) => menuScreenKey(screen) === menuScreenKey(rootScreen),
		)
			? entriesAskingForAnotherDatumFirst(
					doc,
					context,
					held,
					rootUuid,
					unread.group,
				)
			: { forms: [], menus: [] };
		const several =
			unread.group.tileGroupSelection?.maxSelectValue !== undefined;
		const shownAbove = moduleShowsFormsInMenuAbove(module);
		const opens = several
			? `opens chosen "${caseType}" cases`
			: `opens a chosen "${caseType}" case`;
		const forms = listOf(disagreeing.forms.map((form) => `"${form.name}"`));
		const menus = listOf(
			disagreeing.menus.map((uuid) => `"${doc.modules[uuid]?.name ?? ""}"`),
		);
		const oneMenu = disagreeing.menus.length === 1;
		const because = [
			...(forms === ""
				? []
				: [
						`${forms} ${disagreeing.forms.length === 1 ? "opens" : "open"} without one`,
					]),
			...(menus === ""
				? []
				: [
						`${menus} ${oneMenu ? "shows its" : "show their"} forms there, which need that group first`,
					]),
		].join(", and ");
		const ownScreen =
			menus === ""
				? ""
				: `give ${menus} ${oneMenu ? "its own screen" : "their own screens"}`;
		const clear = [
			...(forms === "" ? [] : [`move ${forms} to another menu`]),
			...(ownScreen === "" ? [] : [ownScreen]),
		].join(" and ");
		const remedies = [
			...(clear === "" ? [] : [clear]),
			`start "${root.name}" with a form that opens without a chosen case`,
			`stop grouping the cases of "${root.name}"`,
			`move "${module.name}" out from under "${root.name}"`,
		];
		findings.push(
			validationError(
				"NESTED_MENU_GROUPED_ROOT_CASE_NOT_CHOSEN",
				"module",
				`"${module.name}" is under "${root.name}", whose case list groups its cases and whose first form "${rootForm.name}" ${opens}. CommCare HQ's build has every form of "${module.name}" read ${several ? "those cases' group" : "that case's group"}, but ${because === "" ? `no menu on the way to "${module.name}" asks for ${several ? "them" : "it"} first` : `"${root.name}" shows its forms before any case is chosen, because ${because}`}. So ${shownAbove ? `the forms of "${module.name}"` : `"${module.name}"`} can't open on Web Apps or Android: CommCare stops as the worker chooses ${shownAbove ? `one of its forms in "${root.name}"` : `"${module.name}"`}. You can ${listOf(remedies, "disjunction")}.`,
				{
					moduleUuid,
					moduleName: module.name,
					...(unread.formUuid !== undefined && {
						formUuid: unread.formUuid,
						formName: doc.forms[unread.formUuid]?.name ?? "",
					}),
				},
				{
					caseType,
					rootModuleUuid: rootUuid,
					rootModuleName: root.name,
					rootFormUuid: rootForm.uuid,
					rootFormName: rootForm.name,
					several: String(several),
					shownAbove: String(shownAbove),
					...(because !== "" && { because }),
					...(clear !== "" && { clear }),
				},
			),
		);
	}
	return findings;
}

/** `"a"`, `"a" and "b"`, `"a", "b", and "c"`. */
function listOf(
	items: readonly string[],
	type: "conjunction" | "disjunction" = "conjunction",
): string {
	return new Intl.ListFormat("en", { type }).format(items);
}

/** The screens whose entries the walk reads on the way to the module's own
 *  entries: the one that lists them, then each screen that lists the menu
 *  holding the one before, up to the first menu. */
function screensOnTheWay(doc: BlueprintDoc, moduleUuid: Uuid): MenuScreen[] {
	const screens: MenuScreen[] = [];
	const seen = new Set<string>();
	let screen: MenuScreen | undefined = menuScreenOf(doc, moduleUuid);
	while (screen !== undefined && screen.kind === "menu") {
		const key = menuScreenKey(screen);
		if (seen.has(key)) break;
		seen.add(key);
		screens.push(screen);
		screen = menuTileScreenOf(doc, screen.moduleUuid);
	}
	return screens;
}

/**
 * The entries of the root's screen that ask first for a datum other than the
 * case the group reads, which is what keeps Core from asking for that case
 * there: the root's own forms that open without it, and the menus showing
 * their forms there whose entries read the group first.
 */
function entriesAskingForAnotherDatumFirst(
	doc: BlueprintDoc,
	context: FormLinkProjectionContext,
	held: Map<string, ReadonlySet<string>>,
	rootUuid: Uuid,
	group: SessionDatum,
): { readonly forms: readonly Form[]; readonly menus: readonly Uuid[] } {
	const read = group.tileGroupSelection?.id;
	const screen = menuScreenOf(doc, rootUuid);
	const before = heldOn(
		doc,
		context,
		held,
		(screen.kind === "menu"
			? menuTileScreenOf(doc, screen.moduleUuid)
			: undefined) ?? { kind: "first-menu" },
	);
	const forms: Form[] = [];
	const menus: Uuid[] = [];
	for (const entry of menuScreenEntries(doc, screen)) {
		if (entry.kind === "menu") continue;
		const datums =
			entry.kind === "form"
				? entrySessionDatums(doc, context, entry.moduleUuid, entry.formUuid)
				: caseListSessionDatums(doc, context, entry.moduleUuid);
		const first = datums.find((datum) => !before.has(datum.id));
		if (first !== undefined && first.id === read) continue;
		if (entry.moduleUuid !== rootUuid) {
			if (!menus.includes(entry.moduleUuid)) menus.push(entry.moduleUuid);
			continue;
		}
		const form = entry.kind === "form" ? doc.forms[entry.formUuid] : undefined;
		if (form !== undefined) forms.push(form);
	}
	return { forms, menus };
}

/** The group datum a child entry carries from its root's first form, reading
 *  the root's chosen case or cases: the copy `add_parent_datums` makes of the
 *  root's `<case datum>_parent_ids`. */
function carriedGroupDatum(
	context: FormLinkProjectionContext,
	datums: readonly SessionDatum[],
): SessionDatum | undefined {
	return datums.find(
		(datum) =>
			context.fromParentModuleDatums.has(datum) &&
			datum.tileGroupSelection !== undefined,
	);
}

/** The first entry of the module (a form, else its case list entry) whose
 *  carried group datum reads a case no step before it chooses. */
function firstUnreadGroupEntry(
	doc: BlueprintDoc,
	context: FormLinkProjectionContext,
	held: Map<string, ReadonlySet<string>>,
	moduleUuid: Uuid,
): { readonly formUuid?: Uuid; readonly group: SessionDatum } | undefined {
	const entries: { readonly formUuid?: Uuid }[] = menuFormUuidsOf(
		doc,
		moduleUuid,
	).map((formUuid) => ({ formUuid }));
	const mod = menuWithInheritedCaseSettings(doc, moduleUuid);
	if (mod !== undefined && moduleHasCaseListMenuItem(mod)) entries.push({});
	for (const entry of entries) {
		const datums =
			entry.formUuid === undefined
				? caseListSessionDatums(doc, context, moduleUuid)
				: entrySessionDatums(doc, context, moduleUuid, entry.formUuid);
		const group = carriedGroupDatum(context, datums);
		if (group === undefined) continue;
		const collected = new Set(
			heldOn(doc, context, held, menuScreenOf(doc, moduleUuid)),
		);
		for (const datum of datums) {
			if (collected.has(datum.id)) continue;
			if (datum === group) {
				const read = group.tileGroupSelection?.id;
				if (read !== undefined && !collected.has(read))
					return { ...entry, group };
				break;
			}
			collected.add(datum.id);
		}
	}
	return undefined;
}

/**
 * The datum ids the session holds once a screen lists its items: those held
 * on the screen that lists its menu, then each datum every entry of the
 * screen needs first while they agree (`CommCareSession.getNeededData`,
 * `getDataNeededByAllEntries` over `getFirstMissingDatum`). The first menu
 * asks for a command before any datum. A carried group datum whose case is
 * not held stops the walk where Core would stop computing it.
 */
function heldOn(
	doc: BlueprintDoc,
	context: FormLinkProjectionContext,
	held: Map<string, ReadonlySet<string>>,
	screen: MenuScreen,
): ReadonlySet<string> {
	if (screen.kind === "first-menu") return new Set();
	const key = menuScreenKey(screen);
	const known = held.get(key);
	if (known !== undefined) return known;
	// A cycle never stands in a valid tree; the placeholder answers it empty.
	held.set(key, new Set());
	const collected = new Set(
		heldOn(
			doc,
			context,
			held,
			menuTileScreenOf(doc, screen.moduleUuid) ?? { kind: "first-menu" },
		),
	);
	const lists = menuScreenEntries(doc, screen).flatMap((entry) =>
		entry.kind === "form"
			? [entrySessionDatums(doc, context, entry.moduleUuid, entry.formUuid)]
			: entry.kind === "case-list"
				? [caseListSessionDatums(doc, context, entry.moduleUuid)]
				: [],
	);
	while (lists.length > 0) {
		let next: SessionDatum | undefined;
		let agreed = true;
		for (const datums of lists) {
			const first = datums.find((datum) => !collected.has(datum.id));
			if (first === undefined || (next !== undefined && first.id !== next.id)) {
				agreed = false;
				break;
			}
			next ??= first;
		}
		if (!agreed || next === undefined) break;
		const read = next.tileGroupSelection?.id;
		if (read !== undefined && !collected.has(read)) break;
		collected.add(next.id);
	}
	held.set(key, collected);
	return collected;
}
