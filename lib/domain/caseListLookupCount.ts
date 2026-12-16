import type { BlueprintDoc } from "./blueprint";
import { type DatumEntry, entrySelections } from "./entryDatumSupplies";
import { formRouteUuids } from "./listedForms";
import { moduleUuidOfForm } from "./postSubmit";
import { documentValue, isDeeplySettled } from "./settled";
import type { Uuid } from "./uuid";

const sources = new WeakMap<BlueprintDoc, Map<Uuid, Uuid | undefined>>();

/** Identify the physical selection behind a scalar lookup count. Core puts
 * the counts next to one another without tagging their suppliers. A
 * selection chain can identify a supplier only if one choice can use lookup. */
export function caseListLookupCountSource(
	given: BlueprintDoc,
	formUuid: Uuid,
): Uuid | undefined {
	const doc = documentValue(given);
	if (!isDeeplySettled(doc)) return soleLookupSelection(doc, formUuid);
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
	/** Whether every entry `candidate` serves offers the one supplier so far. */
	const agrees = (candidate: Uuid): boolean => {
		const owner = moduleUuidOfForm(doc, candidate);
		if (owner === undefined) return false;
		for (const route of formRouteUuids(doc, owner, candidate)) {
			const found = companionLookupSelections(doc, {
				kind: "form",
				module: route,
				form: candidate,
			});
			if (
				found.length !== 1 ||
				(supplier !== undefined && supplier !== found[0])
			)
				return false;
			supplier = found[0];
		}
		return true;
	};
	// Every serving entry must agree, so the order they are asked in decides
	// nothing. The content form is asked first: in a form whose own entries
	// offer no single supplier, no other form is visited.
	const own = doc.forms[content];
	const ownServes =
		own !== undefined && (own.shadowOf?.form ?? own.uuid) === content;
	if (ownServes && !agrees(own.uuid)) return undefined;
	for (const candidate of Object.values(doc.forms)) {
		if (ownServes && candidate === own) continue;
		if ((candidate.shadowOf?.form ?? candidate.uuid) !== content) continue;
		if (!agrees(candidate.uuid)) return undefined;
	}
	return supplier;
}
