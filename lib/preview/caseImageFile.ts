import type {
	BlueprintDoc,
	ImageMapEntry,
	LanguageTag,
	Uuid,
} from "@/lib/domain";
import {
	type CaseImageView,
	caseImageMapFile,
	caseImageOverride,
} from "@/lib/domain/caseImageFiles";
import { installationLanguages } from "@/lib/domain/installationProfiles";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import {
	isNavigationIconAddress,
	ordinaryAssetInInstallation,
} from "@/lib/domain/navigationMedia";
import type { Platform } from "@/lib/domain/platforms";

import { previewPlatformRules } from "./platform";

/** Resolve the locale string, then the installation's ability to render it.
 * The list filter still reads the underlying locale string when a file is missing. */
export function workerCaseImageFile(
	doc: BlueprintDoc,
	language: LanguageTag,
	profileUuid?: Uuid,
	platform: Platform = "web-apps",
) {
	const app = effectiveAppLocalization(doc.localization);
	const allCodes = app.languageOrder.map((tag) => app.wireCodes[tag]);
	const installed = installationLanguages(doc, profileUuid);
	const installedCodes = installed.map((tag) => app.wireCodes[tag]);
	const packageFiles = new Map<string, boolean>();
	return (entry: ImageMapEntry, view: CaseImageView) => {
		const read = (code: string, codes: readonly string[]) =>
			caseImageOverride(entry, view, code) ??
			caseImageMapFile(entry, code, codes);
		const shown = read(app.wireCodes[language], allCodes);
		const file =
			shown === undefined || shown === "blank"
				? installedCodes
						.map((code) => read(code, installedCodes))
						.find((value) => value !== undefined && value !== "blank")
				: shown;
		if (file === undefined || file === "blank") return {};
		if (typeof file !== "string") {
			const address = file.address.trim();
			const visible =
				isNavigationIconAddress(address) &&
				(previewPlatformRules(platform).caseImageAddress === "http-and-https" ||
					address.startsWith("http://"));
			return { reference: file, visible: visible ? { address } : undefined };
		}
		let carried = packageFiles.get(file);
		if (carried === undefined) {
			carried = ordinaryAssetInInstallation(
				doc,
				app,
				"icon",
				file,
				profileUuid !== undefined ? installed : undefined,
			);
			packageFiles.set(file, carried);
		}
		return { reference: file, visible: carried ? file : undefined };
	};
}
