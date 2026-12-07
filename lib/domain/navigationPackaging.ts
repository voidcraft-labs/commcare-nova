import type { BlueprintDoc } from "./blueprint";
import type { IconRef } from "./builtinIcons";
import { caseImageMapFile } from "./caseImageFiles";
import { formMediaPackagingBundle } from "./formMediaPackaging";
import type { EffectiveAppLocalization } from "./localization";
import { dormantRegistrationMedia } from "./modules";
import {
	type Media,
	retainedFormMediaRoleSchema,
	storedFormMedia,
} from "./multimedia";
import {
	type NavigationMedia,
	ordinaryNavigationAudioAddress,
	ordinaryNavigationIconAddress,
	storedNavigationFile,
} from "./navigationMedia";

export type NavigationMediaProblem =
	| { readonly kind: "language-outside-app" }
	| { readonly kind: "needs-shared"; readonly role: "icon" | "audioLabel" }
	| {
			readonly kind: "override-needs-package";
			readonly role: "icon" | "audioLabel";
	  };

export function navigationMediaProblem(
	carrier: NavigationMedia | undefined,
	app: EffectiveAppLocalization,
	doc?: BlueprintDoc,
): NavigationMediaProblem | undefined {
	if (!carrier) return;
	const ordinaryIconHeld =
		carrier.icon !== undefined ||
		Object.values(carrier.mediaByLanguage ?? {}).some(
			(slots) => slots.ordinaryIconAddress !== undefined,
		);
	const ordinaryAudioHeld =
		carrier.audioLabel !== undefined ||
		Object.values(carrier.mediaByLanguage ?? {}).some(
			(slots) => slots.ordinaryAudioAddress !== undefined,
		);
	for (const [language, slots] of Object.entries(
		carrier.mediaByLanguage ?? {},
	)) {
		if (!app.languageOrder.includes(language))
			return { kind: "language-outside-app" };
		if (slots.audioAddressOverride !== undefined) {
			if (slots.audioLabelOverride !== undefined)
				return { kind: "override-needs-package", role: "audioLabel" };
			if (!ordinaryAudioHeld)
				return { kind: "needs-shared", role: "audioLabel" };
		}
		if (slots.iconAddressOverride !== undefined) {
			if (slots.iconOverride !== undefined)
				return { kind: "override-needs-package", role: "icon" };
			if (!ordinaryIconHeld) return { kind: "needs-shared", role: "icon" };
		}
		if (slots.iconPackagedByLogo && !slots.iconOverride)
			return { kind: "override-needs-package", role: "icon" };
		for (const role of ["icon", "audioLabel"] as const) {
			const override = slots[`${role}Override`];
			if (
				(slots[role] !== undefined && !carrier[role]) ||
				(override !== undefined &&
					!(role === "icon" ? ordinaryIconHeld : ordinaryAudioHeld))
			)
				return { kind: "needs-shared", role };
			if (
				override !== undefined &&
				doc !== undefined &&
				!(role === "icon" && slots.iconPackagedByLogo) &&
				!ordinaryAssetInInstallation(doc, app, role, override)
			)
				return { kind: "override-needs-package", role };
		}
	}
	return undefined;
}

/** Each installation that can read the locale override must carry its
 * file. An ordinary carrier may be in any of the installed languages. */
export function navigationAssetPackaged(
	doc: BlueprintDoc,
	app: EffectiveAppLocalization,
	role: "icon" | "audioLabel",
	overrideLanguage: string,
	asset: IconRef,
): boolean {
	return (
		Object.values(doc.appSettings.installationProfiles ?? {}).every(
			(profile) =>
				!profile.languages.includes(overrideLanguage) ||
				ordinaryAssetInInstallation(doc, app, role, asset, profile.languages),
		) && ordinaryAssetInInstallation(doc, app, role, asset)
	);
}

/** HQ prunes paths unused by the full build, then includes only resources
 * used by the languages of a selected profile. Case-image maps contribute
 * their first stored choice for these passes, including a saved blank. */
export function ordinaryAssetInInstallation(
	doc: BlueprintDoc,
	app: EffectiveAppLocalization,
	role: "icon" | "audioLabel",
	asset: IconRef,
	profileLanguages?: readonly string[],
): boolean {
	const presentInFullBuild = app.languageOrder.some((language) =>
		ordinaryNavigationAsset(doc, app, role, language, asset, true),
	);
	if (!presentInFullBuild) return false;
	return (
		profileLanguages === undefined ||
		profileLanguages.some((language) =>
			ordinaryNavigationAsset(doc, app, role, language, asset, false),
		)
	);
}

/** HQ installs only files referenced by its ordinary media surfaces. A locale
 * string alone does not cause the file to be added to the media resources. */
function ordinaryNavigationAsset(
	doc: BlueprintDoc,
	app: EffectiveAppLocalization,
	role: "icon" | "audioLabel",
	language: string,
	asset: IconRef,
	includeFormer: boolean,
): boolean {
	const codes = app.languageOrder.map((tag) => app.wireCodes[tag]);
	const imageCode = includeFormer ? undefined : app.wireCodes[language];
	const used = (carrier: NavigationMedia | undefined) =>
		carrier !== undefined &&
		((storedNavigationFile(carrier, role, language) === asset &&
			(role === "audioLabel"
				? ordinaryNavigationAudioAddress(carrier, language) === undefined
				: ordinaryNavigationIconAddress(carrier, language) === undefined)) ||
			(includeFormer &&
				Object.values(carrier.mediaByFormerCode ?? {}).some(
					(slots) =>
						slots[role] === asset &&
						(role === "audioLabel"
							? slots.ordinaryAudioAddress === undefined
							: slots.ordinaryIconAddress === undefined),
				)));
	if (
		doc.moduleOrder.some((uuid) => {
			const module = doc.modules[uuid];
			const packageFiles = dormantRegistrationMedia(
				module,
				doc.forms,
			)?.filesByCode;
			return (
				used(module) ||
				used(module?.caseListMenuItem) ||
				used(module?.caseListRegistrationForm) ||
				Object.entries(packageFiles ?? {}).some(
					([code, files]) =>
						files[role] === asset && (includeFormer || code === imageCode),
				) ||
				(role === "icon" &&
					(module?.caseListConfig?.deviceLookup?.icon === asset ||
						module?.caseListConfig?.columns.some(
							(column) =>
								column.kind === "image-map" &&
								column.mapping.some(
									(entry) =>
										caseImageMapFile(entry, imageCode, codes) === asset,
								),
						))) ||
				doc.formOrder[uuid]?.some((form) => used(doc.forms[form]))
			);
		})
	)
		return true;
	const kind = role === "icon" ? "image" : "audio";
	const suppliesFile = (media: Media | undefined) =>
		storedFormMedia(media, language, app.defaultLanguage)?.[kind] === asset;
	for (const field of Object.values(doc.fields)) {
		if (
			retainedFormMediaRoleSchema.options.some((slot) =>
				suppliesFile(formMediaPackagingBundle(doc, field, slot)),
			)
		)
			return true;
		if (
			(field.kind === "single_select" || field.kind === "multi_select") &&
			field.optionsSource.kind === "inline" &&
			field.optionsSource.options.some((option) => suppliesFile(option.media))
		)
			return true;
	}
	return false;
}

/** The author-facing sentence for a menu file problem. */
export function navigationMediaProblemText(
	problem: NavigationMediaProblem,
): string {
	if (problem.kind === "language-outside-app")
		return "This menu file names a language outside the app. Choose a language the app includes.";
	if (problem.kind === "override-needs-package")
		return "This translated file needs a question or menu that includes it in the installation. Choose another file or attach this one where the installation can find it.";
	return problem.role === "icon"
		? "Choose a shared icon before adding an icon in another language, or clear the translated icon."
		: "Choose a shared spoken label before adding audio in another language, or clear its translated audio.";
}

/** The details a validator finding carries for a menu file problem. */
export function menuMediaProblemDetails(
	problem: NavigationMediaProblem,
): Record<string, string> {
	return problem.kind === "needs-shared"
		? { mediaProblem: problem.kind, mediaRole: problem.role }
		: { mediaProblem: problem.kind };
}
