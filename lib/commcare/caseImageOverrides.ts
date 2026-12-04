import {
	effectiveCaseSearchConfig,
	projectedModulePreorder,
} from "@/lib/domain";
import { caseImageOverride } from "@/lib/domain/caseImageFiles";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import type { EmissionPlan } from "./emissionPlan";
import type { ExpandOptions } from "./expander";
import type { CommCareLocalization } from "./localization";
import { requireAssetRef } from "./multimedia/assetWirePath";
import { placedMediaRef } from "./multimedia/placedFiles";
import { buildLongDetail } from "./suite/case-list/longDetail";
import { buildShortDetail } from "./suite/case-list/shortDetail";
import type { CaseImageLocale } from "./suite/case-list/types";
import { moduleUsesInlineSearch } from "./suite/case-search/inlineSearch";

/** Emit only saved image file overrides, using the same view identities as
 * the installed suite. The ordinary image maps remain on their columns. */
export function caseImageOverridesForHq(
	plan: EmissionPlan,
	localization: CommCareLocalization,
	options: ExpandOptions,
): ReadonlyMap<string, Readonly<Record<string, string>>> {
	const { doc } = plan;
	const byLanguage = new Map<string, Record<string, string>>();
	for (const [moduleIndex, uuid] of projectedModulePreorder(doc).entries()) {
		const mod = menuWithInheritedCaseSettings(doc, uuid);
		if (
			!mod?.caseType ||
			plan.synthetic.has(uuid) ||
			!mod.caseListConfig?.columns.some(
				(column) =>
					column.kind === "image-map" &&
					column.mapping.some((row) => row.imageOverrides !== undefined),
			)
		)
			continue;
		const imageMappingLocales = new Map<string, CaseImageLocale>();
		const args = {
			module: mod,
			moduleIndex,
			doc,
			imageMappingLocales,
			assets: options.assets,
			lookupNaming: options.lookupNaming,
			columnFieldWord: options.identity?.columnFieldWord,
		};
		buildShortDetail(args);
		buildLongDetail(args);
		if (effectiveCaseSearchConfig(mod) && !moduleUsesInlineSearch(mod)) {
			buildShortDetail({ ...args, target: "search" });
			buildLongDetail({ ...args, target: "search" });
		}
		for (const [key, image] of imageMappingLocales)
			for (const language of localization.languages) {
				const override = caseImageOverride(image.entry, image.view, language);
				if (override === undefined) continue;
				const source = localization.retainedMediaSourcePath({
					kind: "case-image",
					owner: image.columnUuid,
					row: image.rowUuid,
					view: image.view,
					language,
				});
				const path =
					typeof override !== "string"
						? override.address
						: options.assets &&
							(placedMediaRef(override, source, options.assets) ??
								requireAssetRef(
									override,
									options.assets,
									"case image translation",
								));
				if (path === undefined) continue;
				const values = byLanguage.get(language) ?? {};
				values[key] = path;
				byLanguage.set(language, values);
			}
	}
	return byLanguage;
}
