import {
	formCaseSelections,
	formSelectionShowsConfirm,
	menuEmittedAdvanced,
} from "./advancedEntryDatums";
import { documentAnswer } from "./answers";
import type { BlueprintDoc } from "./blueprint";
import { resolveCaseFormContext } from "./caseFormContext";
import { shortColumnDisplay } from "./caseListOrder";
import { menuFormUuidsOf } from "./listedForms";
import {
	type Column,
	type Module,
	moduleFormsReadSearch,
	moduleHasCaseListMenuItem,
} from "./modules";
import { readsSearchInstance } from "./searchResultDetail";
import type { Uuid } from "./uuid";

/**
 * Basic entries run the display menu's inline Search before each choice.
 * Advanced entries choose from restored cases, even when they reuse a
 * Basic menu's list. A later choice can suppress confirmation of the
 * earlier one, and an expanding tile replaces the confirmation detail.
 */
const restoredScreens = documentAnswer(
	"Lists and Details opened by Advanced case choices",
	(doc) => {
		const lists = new Set<Uuid>();
		const details = new Set<Uuid>();
		function choose(uuid: Uuid, confirms: () => boolean) {
			const menu = doc.modules[uuid];
			if (!menu) return;
			lists.add(uuid);
			const context = resolveCaseFormContext(doc.modules, uuid);
			if (context?.kind === "tile") lists.add(context.sourceModuleUuid);
			if (context?.inlineModuleUuid) details.add(context.inlineModuleUuid);
			else if (moduleFormsReadSearch(menu) && !details.has(uuid) && confirms())
				details.add(uuid);
		}
		for (const uuid of doc.moduleOrder) {
			const menu = doc.modules[uuid];
			if (!menu || !menuEmittedAdvanced(doc, uuid)) continue;
			if (menu.caseType && moduleHasCaseListMenuItem(menu))
				choose(uuid, () => true);
			// A mirror uses the same physical Advanced loads as its source.
			if (menu.formsFromMenu) continue;
			for (const form of menuFormUuidsOf(doc, uuid)) {
				for (const [index, row] of formCaseSelections(doc, form).entries()) {
					if (row.source.kind === "choose")
						choose(row.source.module, () =>
							formSelectionShowsConfirm(doc, form, index),
						);
				}
			}
		}
		return { lists, details };
	},
	{ heldWhileDeriving: true },
);

type Screen = "short" | "long";

/** A named tile retains its slots and fields carrying sort keys. The
 * caller resolves the actual fields once from the saved or printed
 * layout. A rule can sort by a different field than its author's. */
function opensOnRestore(
	screens: ReturnType<typeof restoredScreens>,
	module: Module,
	column: Column,
	named: ReadonlySet<Uuid> | undefined,
	screen?: Screen,
): boolean {
	if (
		screen !== "short" &&
		column.visibleInDetail !== false &&
		screens.details.has(module.uuid)
	)
		return true;
	const config = module.caseListConfig;
	if (screen === "long" || !config || !screens.lists.has(module.uuid))
		return false;
	return (
		shortColumnDisplay(config, column) !== "absent" &&
		(!config.tile?.namedSlots || named?.has(column.uuid) === true)
	);
}

/** Ask for the current placement when opening the expression editor. */
export function opensWithoutInlineSearch(
	doc: BlueprintDoc,
	module: Module,
	column: Column,
	named: ReadonlySet<Uuid> | undefined,
): boolean {
	return (
		moduleFormsReadSearch(module) &&
		opensOnRestore(restoredScreens(doc), module, column, named)
	);
}

/** The reader settles fields on successive documents with the same route
 * graph. Keep one lazy lookup even while that document is still mutable.
 * Ask for one screen when accounting its source, both for a saved column. */
export function searchResultPlacementCheck(doc: BlueprintDoc) {
	let screens: ReturnType<typeof restoredScreens> | undefined;
	return (
		module: Module,
		column: Column,
		named: ReadonlySet<Uuid> | undefined,
		screen?: Screen,
	): boolean => {
		if (column.kind !== "calculated" || !moduleFormsReadSearch(module))
			return true;
		screens ??= restoredScreens(doc);
		if (!opensOnRestore(screens, module, column, named, screen)) return true;
		// The qualified own-property spelling also reads the Results instance.
		if (column.inlineResultProperty) return false;
		// Inline lists print the Results arm even for a search-only formula.
		// On a local row Core counts the root, so the guard takes that arm
		// too. Ordinary formulas can name the very same answer instance.
		return !readsSearchInstance(
			column.searchResultCalculation?.expression ?? column.expression,
		);
	};
}
