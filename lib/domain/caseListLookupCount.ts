import type { BlueprintDoc } from "./blueprint";
import { type DatumEntry, entrySelections } from "./entryDatumSupplies";
import { formRouteUuids } from "./listedForms";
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

/** Physical selections in frame order. Two visits to the same lookup
 * detail still occupy separate steps and can each return a count. */
export function companionLookupSelections(
	doc: BlueprintDoc,
	entry: DatumEntry,
): readonly Uuid[] {
	return entrySelections(doc, entry).flatMap(({ module }) =>
		doc.modules[module]?.caseListConfig?.deviceLookup === undefined
			? []
			: [module],
	);
}

/** An XForm can serve several entries, including shadow forms. Each entry
 * must offer one count from the same lookup detail. A link or an automatic
 * choice can fill an entry's datum without launching the selector. That
 * contributes no node. Core builds those filled steps anew, so they cannot
 * contribute a result retained on the source form's frame. */
function soleLookupSelection(
	doc: BlueprintDoc,
	formUuid: Uuid,
): Uuid | undefined {
	const form = doc.forms[formUuid];
	if (form === undefined) return undefined;
	const content = form.shadowOf?.form ?? formUuid;
	let supplier: Uuid | undefined;
	for (const candidate of Object.values(doc.forms)) {
		if ((candidate.shadowOf?.form ?? candidate.uuid) !== content) continue;
		const owner = moduleUuidOfForm(doc, candidate.uuid);
		if (owner === undefined) return undefined;
		for (const route of formRouteUuids(doc, owner, candidate.uuid)) {
			const found = companionLookupSelections(doc, {
				kind: "form",
				module: route,
				form: candidate.uuid,
			});
			if (
				found.length !== 1 ||
				(supplier !== undefined && supplier !== found[0])
			)
				return undefined;
			supplier = found[0];
		}
	}
	return supplier;
}
