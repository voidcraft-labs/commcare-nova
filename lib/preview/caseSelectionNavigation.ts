import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { menuEmittedAdvanced } from "@/lib/domain/advancedEntryDatums";
import { advancedMenuChainIndex } from "@/lib/domain/advancedModule";
import {
	basicMenuSelectionPath,
	menuWithInheritedCaseSettings,
} from "@/lib/domain/listedForms";
import type { PreviewMenuCaseSelection } from "@/lib/session/types";
import type { ParentCaseSelection } from "./engine/caseDataBindingTypes";
import type { EntrySessionData } from "./engine/entrySessionData";

type FormEntrySelection = NonNullable<EntrySessionData["nextSelection"]>;
type EntryChoiceBehavior = Pick<
	FormEntrySelection,
	"confirms" | "autoSelectSingle"
>;

/** Standalone Search has its own confirmation screen and waits for a
 * choice even when the form's local list would open a sole match. */
export function entryChoiceBehavior(
	step: EntryChoiceBehavior,
	standaloneSearch: boolean,
	searchHasDetails: boolean,
): EntryChoiceBehavior {
	return standaloneSearch
		? { confirms: searchHasDetails, autoSelectSingle: false }
		: step;
}

/** A form step's "under" link belongs to its local list. A standalone
 * Search offers its own results before Web Apps rebuilds that list. */
export function formEntryParentCase(
	under: FormEntrySelection["under"],
	standaloneSearch: boolean,
): ParentCaseSelection | undefined {
	return under && !standaloneSearch
		? {
				caseType: under.caseType,
				caseIds: [under.caseId],
				index: under.identifier,
			}
		: undefined;
}

/** A Basic shared entry reads the source's ancestry but can use a different
 * screen for its immediate parent. Advanced entries keep their own named
 * chain. Both are returned in worker selection order. */
export function previewCaseSelectionPath(doc: BlueprintDoc, moduleUuid: Uuid) {
	if (!menuEmittedAdvanced(doc, moduleUuid))
		return basicMenuSelectionPath(doc, moduleUuid);
	const path: ReturnType<typeof basicMenuSelectionPath> = [];
	const seen = new Set<Uuid>();
	let current: Uuid | undefined = moduleUuid;
	while (current && !seen.has(current)) {
		path.unshift({ source: current, detail: current });
		seen.add(current);
		current = doc.modules[current]?.parentCaseModuleUuid;
	}
	return path;
}

/** The running Results row action, shared by the browser and app tests. */
export function caseSelectionRowAction(args: {
	readonly hasDetails: boolean;
	readonly multiple: boolean;
	readonly canContinue: boolean;
}): "detail" | "form" | "none" {
	return args.hasDetails
		? "detail"
		: args.multiple
			? "none"
			: args.canContinue
				? "form"
				: "none";
}

/**
 * What a case named in a list's address (`/cases/{caseId}`) does, by the
 * rule its row follows: on a parent's list another menu asked for, whose
 * datum names no details screen (the row goes on, `"form"`), it goes on with
 * the case as the row does, since a session holding that selection asks for
 * no confirmation (`EntityScreen.getLongDetail` over the needed datum);
 * anywhere else it opens the case's details.
 */
export function caseSelectionRouteCaseAction(args: {
	readonly rowAction: "detail" | "form" | "none";
	readonly selectsForParentRequest: boolean;
}): "detail" | "continue" {
	return args.selectsForParentRequest && args.rowAction === "form"
		? "continue"
		: "detail";
}

/**
 * The index name `moduleUuid`'s list follows from the case chosen in its
 * parent selection, where the menu is emitted advanced: the held index
 * of the source selection, or the one identifier all child links use
 * (`advancedMenuChainIndex`), which the chained load's nodeset reads as
 * `index/<identifier>` (`suite_xml/sections/entries.py::EntriesHelper.
 * get_parent_filter_by_ref_id`). `undefined` for a menu emitted basic, whose
 * list reads every non-extension index (`get_parent_filter`), and for a menu
 * with no parent selection.
 */
export function parentCaseIndex(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): string | undefined {
	const module = menuWithInheritedCaseSettings(doc, moduleUuid);
	const parentUuid = module?.parentCaseModuleUuid;
	const childType = module?.caseType;
	const parentType =
		parentUuid === undefined
			? undefined
			: menuWithInheritedCaseSettings(doc, parentUuid)?.caseType;
	if (!childType || !parentType) return undefined;
	if (!menuEmittedAdvanced(doc, moduleUuid)) return undefined;
	const index = advancedMenuChainIndex(doc, moduleUuid, childType, parentType);
	// A chain no one name follows blocks the advanced kind, so an advanced
	// menu always has one.
	return index.kind === "one" ? index.identifier : undefined;
}

/**
 * The selected-parent constraint a read of `moduleUuid`'s list carries: the
 * parent menu's ordered choice, and the index name the child follows where
 * the menu is emitted advanced (`parentCaseIndex`). One answer for the
 * browser's screens and App Tests, so both list what the device lists.
 */
export function parentCaseConstraint(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	parentCase: PreviewMenuCaseSelection | undefined,
): ParentCaseSelection | undefined {
	if (parentCase === undefined) return undefined;
	const index = parentCaseIndex(doc, moduleUuid);
	const parentUuid = previewCaseSelectionPath(doc, moduleUuid).at(-2)?.source;
	const additionalCaseTypes =
		index === undefined && parentUuid
			? menuWithInheritedCaseSettings(doc, parentUuid)?.caseListConfig
					?.additionalCaseTypes
			: undefined;
	return {
		caseType: parentCase.caseType,
		...(additionalCaseTypes?.length && { additionalCaseTypes }),
		caseIds: parentCase.cases.map((choice) => choice.caseId),
		...(index !== undefined && { index }),
	};
}
