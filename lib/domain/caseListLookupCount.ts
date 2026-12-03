import { menuEmittedAdvanced } from "./advancedEntryDatums";
import type { BlueprintDoc } from "./blueprint";
import { entrySelections } from "./entryDatumSupplies";
import { formLinkEntries } from "./forms";
import { formRouteUuids } from "./listedForms";
import { firstMenuOpensOneCase } from "./menuScreens";
import { caseSelectionCardinality, effectiveCaseSearchConfig } from "./modules";
import { moduleUuidOfForm } from "./postSubmit";
import { isSettled } from "./settled";
import type { Uuid } from "./uuid";

const sources = new WeakMap<BlueprintDoc, Map<Uuid, Uuid | undefined>>();

/** Identify the physical selection behind a scalar lookup count. Core puts
 * the counts next to one another without tagging their suppliers. A
 * selection chain can identify a supplier only if one choice can use lookup. */
export function caseListLookupCountSource(
	doc: BlueprintDoc,
	formUuid: Uuid,
): Uuid | undefined {
	if (!isSettled(doc)) return soleLookupSelection(doc, formUuid);
	let byForm = sources.get(doc);
	if (byForm === undefined) {
		byForm = new Map();
		sources.set(doc, byForm);
	}
	if (!byForm.has(formUuid))
		byForm.set(formUuid, soleLookupSelection(doc, formUuid));
	return byForm.get(formUuid);
}

function soleLookupSelection(
	doc: BlueprintDoc,
	formUuid: Uuid,
): Uuid | undefined {
	const moduleUuid = moduleUuidOfForm(doc, formUuid);
	if (moduleUuid === undefined) return undefined;
	const module = doc.modules[moduleUuid];
	const form = doc.forms[formUuid];
	if (
		module === undefined ||
		module.parentModuleUuid !== undefined ||
		module.formsFromMenu !== undefined ||
		module.formsInMenuAbove ||
		module.hiddenFromMenu ||
		module.autoSelectSingle ||
		module.entryPoint !== undefined ||
		module.caseListEntryPoint !== undefined ||
		caseSelectionCardinality(module) !== "single" ||
		effectiveCaseSearchConfig(module) !== undefined ||
		form === undefined ||
		form.type !== "followup" ||
		form.shadowOf !== undefined ||
		form.entryPoint !== undefined ||
		form.caseSelections !== undefined ||
		firstMenuOpensOneCase(doc) ||
		menuEmittedAdvanced(doc, moduleUuid) ||
		formRouteUuids(doc, moduleUuid, formUuid).length !== 1
	)
		return undefined;
	// A child can enter the list again with the frame it brought out of its own form.
	// The direct-entry witness does not prove which session steps that return preserves.
	if (
		Object.values(doc.modules).some(
			(other) =>
				other.parentModuleUuid === moduleUuid ||
				other.parentCaseModuleUuid === moduleUuid,
		)
	)
		return undefined;
	const selections = entrySelections(doc, {
		kind: "form",
		module: moduleUuid,
		form: formUuid,
	});
	const suppliers = selections.filter(
		(selection) =>
			selection.scalar &&
			doc.modules[selection.module]?.caseListConfig?.deviceLookup !== undefined,
	);
	if (suppliers.length !== 1) return undefined;
	for (const source of Object.values(doc.forms)) {
		if (source.shadowOf?.form === formUuid) return undefined;
		for (const { link } of formLinkEntries(source)) {
			const target = link.target;
			if (
				(target.type === "this-form" && source.uuid === formUuid) ||
				(target.type === "form" && target.formUuid === formUuid) ||
				(target.type === "module" && target.moduleUuid === moduleUuid)
			)
				return undefined;
		}
	}
	return suppliers[0].module;
}
