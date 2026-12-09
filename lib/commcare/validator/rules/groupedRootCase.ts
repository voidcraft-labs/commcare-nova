import type { LookupValidationContext } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type MenuScreen,
	menuFormUuidsOf,
	menuScreenEntries,
	menuScreenKey,
	menuScreenOf,
	menuTileScreenOf,
	menuWithInheritedCaseSettings,
	moduleHasCaseListMenuItem,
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
 * case (a registration, a survey) keeps the menu forms first, and computing
 * the carried datum then throws ("... /session/data/case_id which is not a
 * valid question or value"): Formplayer's `MenuSession.computeDatum` answers
 * the request with that error, and Android's `SessionNavigator.handleCompute`
 * shows it and returns the worker home
 * (`proof/native/core/TileGroupingRuntimeTest.java`).
 *
 * The walk below is Core's over the entries both exports write: through each
 * menu on the way to the submenu's entry, the datums every entry of that
 * menu needs first, then the entry's own, in order, until it reaches the
 * carried group datum. A list that chooses several cases reads them through
 * its own instance, which this rule does not cover.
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
		if (
			!module?.parentModuleUuid ||
			!moduleFrameActionsBuildable(doc, [moduleUuid])
		)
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
		const opener = formOpeningWithoutCase(doc, context, rootUuid);
		findings.push(
			validationError(
				"NESTED_MENU_GROUPED_ROOT_CASE_NOT_CHOSEN",
				"module",
				`"${module.name}" is under "${root.name}", whose case list groups its cases and whose first form "${rootForm.name}" opens a chosen "${caseType}" case. CommCare HQ's build has every form of "${module.name}" read that case's group, but "${root.name}" shows its forms before any case is chosen${opener === undefined ? "" : `, because "${opener.name}" opens without one`}. So "${module.name}" can't open on Web Apps or Android: CommCare stops as the worker chooses it. You can ${opener === undefined ? `put a form that opens without a chosen case first in "${root.name}"` : `move "${opener.name}" to another menu or first in "${root.name}"`}, stop grouping the cases of "${root.name}", or move "${module.name}" out from under "${root.name}".`,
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
					...(opener !== undefined && {
						openerFormUuid: opener.uuid,
						openerFormName: opener.name,
					}),
				},
			),
		);
	}
	return findings;
}

/** The group datum a child entry carries from its root's first form, reading
 *  one chosen case: the copy `add_parent_datums` makes of the root's
 *  `<case datum>_parent_ids`. */
function carriedGroupDatum(
	context: FormLinkProjectionContext,
	datums: readonly SessionDatum[],
): SessionDatum | undefined {
	return datums.find(
		(datum) =>
			context.fromParentModuleDatums.has(datum) &&
			datum.tileGroupSelection !== undefined &&
			datum.tileGroupSelection.maxSelectValue === undefined,
	);
}

/** The first entry of the module (a form, else its case list entry) whose
 *  carried group datum reads a case no step before it chooses. */
function firstUnreadGroupEntry(
	doc: BlueprintDoc,
	context: FormLinkProjectionContext,
	held: Map<string, ReadonlySet<string>>,
	moduleUuid: Uuid,
): { readonly formUuid?: Uuid } | undefined {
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
				if (read !== undefined && !collected.has(read)) return entry;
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

/** The first form of the menu's own screen whose entry asks for no case
 *  first, for the finding's copy. */
function formOpeningWithoutCase(
	doc: BlueprintDoc,
	context: FormLinkProjectionContext,
	rootUuid: Uuid,
) {
	const screen = menuScreenOf(doc, rootUuid);
	for (const entry of menuScreenEntries(doc, screen)) {
		if (entry.kind !== "form") continue;
		const datums = entrySessionDatums(
			doc,
			context,
			entry.moduleUuid,
			entry.formUuid,
		);
		if (!datums.some((datum) => datum.nodeset !== undefined))
			return doc.forms[entry.formUuid];
	}
	return undefined;
}
