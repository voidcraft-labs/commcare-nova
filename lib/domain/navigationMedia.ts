import { z } from "zod";
import type { BlueprintDoc } from "./blueprint";
import type { IconRef } from "./builtinIcons";
import {
	type EffectiveAppLocalization,
	languageTagSchema,
	languageWireCodeSchema,
} from "./localization";
import {
	type MediaAssetId,
	mediaAssetIdSchema,
	storedFormMedia,
} from "./multimedia";
import { ownRecordSchema, ownRecordValue, recordWithValue } from "./records";

/** An omitted language slot takes the shared file. A sparse menu imported from
 * a project keeps the difference between a missing entry and an empty one, as
 * they can choose different files when an installation has fewer languages. */
export function navigationMediaSchema<T extends IconRef>(
	icon: z.ZodType<T>,
	key: z.ZodType<string> = languageTagSchema,
) {
	return ownRecordSchema(key, navigationLanguageEntrySchema(icon));
}

/** Android's navigation audio controls require a local file. Plain legacy
 * text has no reference factory, and an HTTP reference returns the URL as
 * its local path. Keep the saved value that selects no audio. */
export function isSilentNavigationAudio(address: string): boolean {
	return (
		!address.includes("\u0000") &&
		!address.includes("\r") &&
		!address.includes("\n") &&
		address.trim().length > 0 &&
		!address.startsWith("./") &&
		(address.startsWith("https://") ||
			address.startsWith("http://") ||
			!address.includes("://"))
	);
}

export function navigationLanguageEntrySchema<T extends IconRef>(
	icon: z.ZodType<T>,
) {
	return z.strictObject({
		iconOverride: icon.optional(),
		iconPackagedByLogo: z.literal(true).optional(),
		audioLabelOverride: mediaAssetIdSchema.optional(),
		silentAudioOverride: z.string().refine(isSilentNavigationAudio).optional(),
		icon: z
			.union([icon, z.literal("blank")])
			.nullable()
			.optional(),
		audioLabel: z
			.union([mediaAssetIdSchema, z.literal("blank")])
			.nullable()
			.optional(),
	});
}

/** An earlier language code can still choose a visible file in the full app.
 * A build limited to named languages skips these historical candidates. */
export function formerNavigationMediaSchema<T extends IconRef>(
	icon: z.ZodType<T>,
) {
	return ownRecordSchema(
		languageWireCodeSchema,
		navigationLanguageEntrySchema(icon).omit({ silentAudioOverride: true }),
	);
}

export interface NavigationMedia<T extends IconRef = IconRef> {
	icon?: T;
	audioLabel?: MediaAssetId;
	mediaByLanguage?: Record<
		string,
		{
			icon?: T | "blank" | null;
			audioLabel?: MediaAssetId | "blank" | null;
			iconOverride?: T;
			iconPackagedByLogo?: true;
			audioLabelOverride?: MediaAssetId;
			silentAudioOverride?: string;
		}
	>;
	mediaByFormerCode?: Record<
		string,
		{ icon?: T | "blank" | null; audioLabel?: MediaAssetId | "blank" | null }
	>;
}

export function storedNavigationFile<
	T extends IconRef,
	K extends "icon" | "audioLabel",
>(carrier: NavigationMedia<T>, key: K, language: string) {
	const localized = ownRecordValue(carrier.mediaByLanguage, language)?.[key];
	return localized === undefined ? carrier[key] : localized;
}

/** A generated locale string can select a translated file independently
 * of the carrier's ordinary media map. */
export function navigationMediaOverride<
	T extends IconRef,
	K extends "icon" | "audioLabel",
>(
	carrier: NavigationMedia<T>,
	key: K,
	language: string,
): NavigationMedia<T>[K] {
	return ownRecordValue(carrier.mediaByLanguage, language)?.[
		`${key}Override`
	] as NavigationMedia<T>[K];
}

export function navigationSilentAudio(
	carrier: NavigationMedia,
	language: string,
): string | undefined {
	return ownRecordValue(carrier.mediaByLanguage, language)?.silentAudioOverride;
}

/** Choose the files a worker sees for one installation. An explicitly empty
 * entry can be first in the ordered fallback candidates and contribute no file.
 * The first language with a usable loose reading supplies the default table. */
export function navigationFilesInLanguage<T extends IconRef>(
	carrier: NavigationMedia<T>,
	language: string,
	app: EffectiveAppLocalization,
	profileLanguages?: readonly string[],
): Pick<NavigationMedia<T>, "icon" | "audioLabel"> & { silentAudio?: string } {
	if (!carrier.mediaByLanguage && !carrier.mediaByFormerCode)
		return { icon: carrier.icon, audioLabel: carrier.audioLabel };
	const installed = profileLanguages ?? app.languageOrder;
	let silentAudio: string | undefined;
	function shown<K extends "icon" | "audioLabel">(
		key: K,
	): NavigationMedia<T>[K] {
		const read = (tag: string) => storedNavigationFile(carrier, key, tag);
		const file = (raw: ReturnType<typeof read>) =>
			raw == null || raw === "blank" ? undefined : raw;
		if (!installed.some((tag) => file(read(tag)))) return undefined;
		if (key === "audioLabel") {
			silentAudio = navigationSilentAudio(carrier, language);
			if (silentAudio !== undefined) return undefined;
		}
		const direct =
			navigationMediaOverride(carrier, key, language) ?? file(read(language));
		if (direct) return direct as NavigationMedia<T>[K];
		const choices = new Map<string, ReturnType<typeof read>>();
		if (!profileLanguages)
			for (const [code, slots] of Object.entries(
				carrier.mediaByFormerCode ?? {},
			)) {
				const raw = slots[key];
				if (raw != null) choices.set(code, raw);
			}
		for (const tag of installed) {
			const raw = read(tag),
				code = app.wireCodes[tag] ?? tag;
			if (raw != null) choices.set(code, raw);
			else choices.delete(code);
		}
		const firstCode = [...choices.keys()].sort()[0];
		const loose =
			firstCode === undefined ? undefined : file(choices.get(firstCode));
		for (const tag of installed) {
			if (key === "audioLabel") {
				silentAudio = navigationSilentAudio(carrier, tag);
				if (silentAudio !== undefined) return undefined;
			}
			const value =
				navigationMediaOverride(carrier, key, tag) ?? file(read(tag)) ?? loose;
			if (value) return value as NavigationMedia<T>[K];
		}
		return undefined;
	}
	const icon = shown("icon");
	const audioLabel = shown("audioLabel");
	return {
		icon,
		audioLabel,
		...(silentAudio !== undefined && { silentAudio }),
	};
}

/** Apply a scoped edit to the current carrier so concurrent edits to other
 * languages survive. A clear in a translation restores the shared file. */
export function editNavigationInLanguage<T extends IconRef>(
	carrier: NavigationMedia<T>,
	files: { icon: T | null; audioLabel: MediaAssetId | null },
	language: string,
	app: EffectiveAppLocalization,
): void {
	const sourceLanguage = app.sourceLanguage;
	const previous = navigationFilesInLanguage(carrier, language, app);
	const translated = { ...ownRecordValue(carrier.mediaByLanguage, language) };
	for (const role of ["icon", "audioLabel"] as const) {
		const file = files[role];
		if (
			(file !== null && file === previous[role]) ||
			(role === "audioLabel" &&
				file === null &&
				previous.silentAudio !== undefined)
		)
			continue;
		delete translated[`${role}Override`];
		if (role === "icon") delete translated.iconPackagedByLogo;
		else delete translated.silentAudioOverride;
		if (language === sourceLanguage) {
			if (file === null) delete carrier[role];
			else if (role === "icon") carrier.icon = files.icon ?? undefined;
			else carrier.audioLabel = files.audioLabel ?? undefined;
			delete translated[role];
		} else if (file === null || file === carrier[role]) delete translated[role];
		else if (role === "icon") translated.icon = files.icon;
		else translated.audioLabel = files.audioLabel;
	}
	if (Object.keys(translated).length)
		carrier.mediaByLanguage = recordWithValue(
			carrier.mediaByLanguage,
			language,
			translated,
		);
	else if (carrier.mediaByLanguage) {
		delete carrier.mediaByLanguage[language];
		if (!Object.keys(carrier.mediaByLanguage).length)
			delete carrier.mediaByLanguage;
	}
}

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
	for (const [language, slots] of Object.entries(
		carrier.mediaByLanguage ?? {},
	)) {
		if (!app.languageOrder.includes(language))
			return { kind: "language-outside-app" };
		if (slots.silentAudioOverride !== undefined) {
			if (slots.audioLabelOverride !== undefined)
				return { kind: "override-needs-package", role: "audioLabel" };
			if (!carrier.audioLabel)
				return { kind: "needs-shared", role: "audioLabel" };
		}
		if (slots.iconPackagedByLogo && !slots.iconOverride)
			return { kind: "override-needs-package", role: "icon" };
		for (const role of ["icon", "audioLabel"] as const) {
			const override = slots[`${role}Override`];
			if (
				(slots[role] !== undefined || override !== undefined) &&
				!carrier[role]
			)
				return { kind: "needs-shared", role };
			if (
				override !== undefined &&
				doc !== undefined &&
				!(role === "icon" && slots.iconPackagedByLogo) &&
				!navigationAssetPackaged(doc, app, role, language, override)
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
	const carried = (languages: readonly string[], includeFormer = false) =>
		languages.some((language) =>
			ordinaryNavigationAsset(doc, app, role, language, asset, includeFormer),
		);
	return (
		carried(app.languageOrder, true) &&
		Object.values(doc.appSettings.installationProfiles ?? {}).every(
			(profile) =>
				!profile.languages.includes(overrideLanguage) ||
				carried(profile.languages),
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
	const used = (carrier: NavigationMedia | undefined) =>
		carrier !== undefined &&
		(storedNavigationFile(carrier, role, language) === asset ||
			(includeFormer &&
				Object.values(carrier.mediaByFormerCode ?? {}).some(
					(slots) => slots[role] === asset,
				)));
	if (
		doc.moduleOrder.some((uuid) => {
			const module = doc.modules[uuid];
			return (
				used(module) ||
				used(module?.caseListMenuItem) ||
				(module?.caseListRegistrationForm?.kind === "always" &&
					used(module.caseListRegistrationForm)) ||
				(role === "icon" &&
					(module?.caseListConfig?.deviceLookup?.icon === asset ||
						module?.caseListConfig?.columns.some(
							(column) =>
								column.kind === "image-map" &&
								column.mapping.some((entry) => entry.assetId === asset),
						))) ||
				doc.formOrder[uuid]?.some((form) => used(doc.forms[form]))
			);
		})
	)
		return true;
	const kind = role === "icon" ? "image" : "audio";
	for (const field of Object.values(doc.fields)) {
		if (
			"label_media" in field &&
			storedFormMedia(field.label_media, language, app.defaultLanguage)?.[
				kind
			] === asset
		)
			return true;
		if (
			"help_media" in field &&
			storedFormMedia(field.help_media, language, app.defaultLanguage)?.[
				kind
			] === asset
		)
			return true;
		if (
			(field.kind === "single_select" || field.kind === "multi_select") &&
			field.optionsSource.kind === "inline" &&
			field.optionsSource.options.some(
				(option) =>
					storedFormMedia(option.media, language, app.defaultLanguage)?.[
						kind
					] === asset,
			)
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
		return "CommCare needs an ordinary media field to include this translated file in every installation that shows it.";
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
