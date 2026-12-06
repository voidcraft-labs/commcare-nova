import type { BlueprintDoc } from "@/lib/domain";
import { formSubmitWordingId } from "@/lib/domain/generatedWording";
import { menuFormUuidsOf } from "@/lib/domain/listedForms";
import {
	effectiveAppLocalization,
	languageEntries,
} from "@/lib/domain/localization";
import { ownRecordValue } from "@/lib/domain/records";
import { isJsonObject } from "../reader/jsonCursor";
import { formSubmitLabelLocaleId } from "../suite/formStrings";
import type { WireIdentity } from "../wireIdentity";
import type { HqAppSource } from "./appSource";

export const LISTED_SUBMIT_WORDING_LOSS =
	"Publishing would remove saved Submit wording from a menu that lists another menu’s forms.";

type PublishedDocument = {
	readonly doc: BlueprintDoc;
	readonly identity: WireIdentity;
};

/** The old reader treated an override on a listed route as an unused app string.
 * Match the live command to the already-adopted menu and source form. An override
 * the last deployed revision held can be removed by the current Nova author. */
export function unheldListedSubmitWording(
	{ doc, identity }: PublishedDocument,
	source: HqAppSource,
	reference?: PublishedDocument,
): readonly string[] {
	if (!Array.isArray(source.raw.modules)) return [];
	const rawModules = source.raw.modules.filter(isJsonObject);
	if (rawModules.length !== source.modules.length) return [];
	const candidates: string[] = [];
	for (const [route, raw] of rawModules.entries()) {
		if (source.modules[route].docType !== "ShadowModule") continue;
		const ownerPosition = source.modules.findIndex(
			(candidate) => candidate.uniqueId === raw.source_module_id,
		);
		if (ownerPosition < 0) continue;
		const raws = rawModules[ownerPosition].forms;
		if (!Array.isArray(raws)) continue;
		const excluded = new Set(
			Array.isArray(raw.excluded_form_ids) ? raw.excluded_form_ids : [],
		);
		for (const [position, form] of raws.entries()) {
			if (!isJsonObject(form) || excluded.has(form.unique_id)) continue;
			const key = formSubmitLabelLocaleId(route, position);
			for (const code of source.langs)
				if (ownRecordValue(ownRecordValue(source.translations, code), key))
					candidates.push(`${code}/${key}`);
		}
	}
	if (!candidates.length) return [];
	const heldBy = ({ doc, identity }: PublishedDocument) => {
		const localization = effectiveAppLocalization(doc.localization);
		const held = new Set<string>();
		for (const [index, module] of source.modules.entries()) {
			if (module.docType !== "ShadowModule" || !module.uniqueId) continue;
			const route = doc.moduleOrder.find(
				(uuid) => identity.moduleUniqueId(uuid) === module.uniqueId,
			);
			const sourceMenu = route && doc.modules[route]?.formsFromMenu?.menuUuid;
			if (!route || !sourceMenu) continue;
			const sourceIndex = source.modules.findIndex(
				(candidate) =>
					candidate.uniqueId === identity.moduleUniqueId(sourceMenu),
			);
			if (sourceIndex < 0) continue;
			const forms = doc.formOrder[sourceMenu] ?? [];
			for (const form of menuFormUuidsOf(doc, route)) {
				const nativeForms = source.modules[sourceIndex].forms;
				const model = doc.forms[form];
				const position = model.shadowOf
					? forms.indexOf(form)
					: nativeForms.findIndex(
							(candidate) => candidate.xmlns === identity.formXmlns(model),
						);
				if (position < 0) continue;
				const key = formSubmitLabelLocaleId(index, position);
				const unit = formSubmitWordingId(form, route);
				for (const tag of localization.languageOrder)
					if (ownRecordValue(languageEntries(localization, tag), unit))
						held.add(`${localization.wireCodes[tag]}/${key}`);
			}
		}
		return held;
	};
	const now = heldBy({ doc, identity });
	const previous = reference && heldBy(reference);
	return candidates.filter(
		(address) => !now.has(address) && !previous?.has(address),
	);
}
