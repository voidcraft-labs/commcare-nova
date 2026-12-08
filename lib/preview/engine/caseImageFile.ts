import { readLocaleValueAsCore } from "@/lib/commcare/localeFile";
import type {
	BlueprintDoc,
	ImageMapEntry,
	LanguageTag,
	Uuid,
} from "@/lib/domain";
import {
	type CaseImageView,
	caseImageSelection,
} from "@/lib/domain/caseImageFiles";
import { caseMappingRowUuid } from "@/lib/domain/caseMappingRows";
import { installationLanguages } from "@/lib/domain/installationProfiles";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import {
	activeRetainedMediaPlacements,
	installedMediaAtPath,
	mediaSiteKey,
	retainedMediaAvailability,
} from "@/lib/domain/mediaPlacement";
import {
	androidNavigationMediaPath,
	isNavigationIconAddress,
	isRelativeNavigationIconAddress,
} from "@/lib/domain/navigationMedia";
import { ordinaryAssetInInstallation } from "@/lib/domain/navigationPackaging";
import { declaredPlatforms, type Platform } from "@/lib/domain/platforms";

import { effectivePreviewPlatform, previewPlatformRules } from "../platform";

/** Resolve the locale string, then the installation's ability to render it.
 * The list filter still reads the underlying locale string when a file is missing.
 * With no platform named, it reads as the platform Preview plays by default. */
export function workerCaseImageFile(
	doc: BlueprintDoc,
	language: LanguageTag,
	profileUuid?: Uuid,
	platform: Platform = effectivePreviewPlatform(
		declaredPlatforms(doc),
		undefined,
	),
) {
	const rules = previewPlatformRules(platform);
	const mediaMount = rules.addressedMedia === "media-mount";
	const app = effectiveAppLocalization(doc.localization);
	const allCodes = app.languageOrder.map((tag) => app.wireCodes[tag]);
	const installed = installationLanguages(doc, profileUuid);
	const installedCodes = installed.map((tag) => app.wireCodes[tag]);
	const placements = activeRetainedMediaPlacements(doc);
	const profileCodes =
		profileUuid === undefined ? undefined : new Set(installedCodes);
	const isRetainedFileInstalled = retainedMediaAvailability(
		doc,
		placements.values(),
		profileCodes,
	);
	const resolveMedia = installedMediaAtPath(
		placements.values(),
		isRetainedFileInstalled,
	);
	const packageFiles = new Map<string, boolean>();
	return (entry: ImageMapEntry, view: CaseImageView, column?: Uuid) => {
		const read = (code: string, codes: readonly string[]) =>
			caseImageSelection(entry, view, code, codes);
		const shown = read(app.wireCodes[language], allCodes);
		const selected =
			shown === undefined || shown.file === "blank"
				? installedCodes
						.map((code) => read(code, installedCodes))
						.find((value) => value !== undefined && value.file !== "blank")
				: shown;
		const file = selected?.file;
		if (file === undefined || file === "blank") return {};
		if (typeof file !== "string") {
			const localeAddress = readLocaleValueAsCore("image", file.address);
			// Web Apps' case list and Details views trim before looking up the
			// exact key. Its navigation views pass the locale string unchanged.
			const address = mediaMount ? localeAddress : localeAddress?.trim();
			const installed = mediaMount
				? resolveMedia(address && androidNavigationMediaPath(address))
				: resolveMedia(address?.startsWith("http://") ? undefined : address);
			if (installed)
				return {
					reference: file,
					visible: installed.asset,
					sourcePath: installed.path,
				};
			const visible =
				address !== undefined &&
				isNavigationIconAddress(address) &&
				(rules.caseImageAddress === "http-and-https" ||
					address.startsWith("http://"));
			return {
				reference: file,
				visible: visible ? { address } : undefined,
				...(mediaMount &&
					(address !== undefined && isRelativeNavigationIconAddress(address)
						? { androidRelativePath: true as const }
						: visible
							? { androidNetworkAddress: true as const }
							: { androidMissingFile: true as const })),
			};
		}
		const physical =
			column &&
			placements.get(
				mediaSiteKey({
					kind: "case-image",
					owner: column,
					row: caseMappingRowUuid(column, entry),
					language: selected?.language,
					view: selected?.view,
				}),
			);
		if (physical) {
			const visible = isRetainedFileInstalled(file, physical.sourcePath);
			return {
				reference: file,
				visible: visible ? file : undefined,
				sourcePath: physical.sourcePath,
				...(mediaMount && !visible && { androidMissingFile: true as const }),
			};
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
		return {
			reference: file,
			visible: carried ? file : undefined,
			...(mediaMount && !carried && { androidMissingFile: true as const }),
		};
	};
}
